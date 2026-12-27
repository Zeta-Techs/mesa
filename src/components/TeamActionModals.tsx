import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { IS_WINDOWS } from "../hotkeys";
import { samePath } from "../path-utils";
import { openProjectMain } from "../quick-chat-launch";
import { navigateToProjectDestination } from "../project-route";
import { MAX_MATERIALS } from "../consult";
import { readReviewEntryProject } from "../review-entry-project";
import { REVIEW_STAGE_LABEL, SEQUENTIAL_REVIEW_LABEL } from "../review-entry-routing";
import { useAppStore } from "../store";
import { requestMainChatPrefill } from "../main-chat-prefill";
import {
  buildIndependentReviewSeed,
  publishIndependentReviewSeed,
} from "../independent-review-seed";
import type { ExpertDto } from "../experts";
import { MAX_PROJECT_EXPERTS } from "../experts";
import type { ExpertTeamViewModel } from "../expert-teams";
import {
  buildFlowTemplateComparison,
  buildSelectableTeamRoleSeats,
  executeSaveRolesToProject,
  planTemporaryTeamUse,
  recordRecentExpertTeamId,
  type RoleSaveSeatReceipt,
  type TeamIndependentActionKind,
} from "../expert-team-actions";
import { executeConfirmedFlowTemplateChange } from "../team-apply";
import { planFlowAppend } from "../template-flow";
import type { SubmissionMode } from "../pipeline-presets";
import type { ProjectConfigReadDto, ProjectDto } from "../types";
import { Modal } from "./Modal";
import {
  compactPrimaryActionClass,
  fieldClass,
  ghostActionClass,
  InlineNotice,
  NoticeBar,
  secondaryActionClass,
} from "./PageFrame";
import Select from "./Select";

export interface TeamActionModalProps {
  action: TeamIndependentActionKind;
  team: ExpertTeamViewModel;
  preferredProjectPath?: string | null;
  submissionMode: SubmissionMode;
  submissionRound: number;
  onClose: () => void;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
  onRecentRecorded?: (nextRecentIds: string[]) => void;
}

export function TeamIndependentActionModal(props: TeamActionModalProps) {
  if (props.action === "temporary_use") {
    return <TemporaryTeamUseModal {...props} />;
  }
  if (props.action === "save_roles_to_project") {
    return <SaveRolesToProjectModal {...props} />;
  }
  return <FlowTemplateCompareModal {...props} />;
}

function useRegisteredProjects(preferredProjectPath?: string | null) {
  const [projects, setProjects] = useState<ProjectDto[]>([]);
  const [selectedPath, setSelectedPath] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let stale = false;
    setLoading(true);
    invoke<ProjectDto[]>("list_projects")
      .then((raw) => {
        if (stale) return;
        const list = Array.isArray(raw) ? raw : [];
        setProjects(list);
        const preferred = preferredProjectPath
          ? list.find((p) => samePath(p.path, preferredProjectPath, IS_WINDOWS))
          : undefined;
        setSelectedPath(preferred?.path ?? list[0]?.path ?? "");
      })
      .catch((err) => {
        if (!stale) setLoadError(String(err));
      })
      .finally(() => {
        if (!stale) setLoading(false);
      });
    return () => {
      stale = true;
    };
  }, [preferredProjectPath]);

  const targetProject = useMemo(
    () => projects.find((p) => p.path === selectedPath) ?? projects[0] ?? null,
    [projects, selectedPath],
  );

  return { projects, selectedPath, setSelectedPath, targetProject, loading, loadError };
}

function TemporaryTeamUseModal({
  team,
  preferredProjectPath,
  onClose,
  onNotice,
  onError,
  onRecentRecorded,
}: TeamActionModalProps) {
  const { projects, selectedPath, setSelectedPath, targetProject, loading, loadError } =
    useRegisteredProjects(preferredProjectPath);
  const seats = useMemo(() => buildSelectableTeamRoleSeats(team), [team]);
  const [pickedKeys, setPickedKeys] = useState<string[]>(() =>
    seats.slice(0, Math.min(2, seats.length)).map((s) => s.seatKey),
  );
  const [focusNote, setFocusNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [declinedSession, setDeclinedSession] = useState(false);
  const [inventory, setInventory] = useState<{
    root: string;
    data: Awaited<ReturnType<typeof readReviewEntryProject>>;
  } | null>(null);
  const [inventoryError, setInventoryError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const confirming = useRef(false);
  const plan = inventory && inventory.root === targetProject?.path ? planTemporaryTeamUse({
    team, projects, targetProjectPath: targetProject?.path, selectedSeatKeys: pickedKeys, focusNote,
    inventory: inventory.data, declinedIndependentSession: declinedSession,
  }) : null;
  const entry = plan?.entry;

  useEffect(() => {
    setPickedKeys(seats.slice(0, Math.min(2, seats.length)).map((s) => s.seatKey));
  }, [seats]);

  useEffect(() => {
    let stale = false;
    setInventoryError(null);
    if (!targetProject) return;
    const root = targetProject.path;
    void readReviewEntryProject(root, IS_WINDOWS).then((data) => {
      if (!stale) setInventory({ root, data });
    }).catch((reason) => {
      if (!stale) setInventoryError(String(reason));
    });
    return () => { stale = true; };
  }, [targetProject, reload]);

  function toggleSeat(key: string) {
    setPickedKeys((cur) =>
      cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key],
    );
  }

  async function confirmTemporaryUse(resume: boolean) {
    if (confirming.current || !targetProject || !entry || !plan?.ok) return;
    confirming.current = true;
    setBusy(true);
    try {
      const root = targetProject.path;
      const latest = await readReviewEntryProject(root, IS_WINDOWS);
      const refreshed = planTemporaryTeamUse({
        team, projects, targetProjectPath: root, selectedSeatKeys: pickedKeys, focusNote,
        inventory: latest, declinedIndependentSession: declinedSession,
      });
      const current = refreshed.entry;
      if (!current || current.existingTask?.id !== entry.existingTask?.id ||
          current.stage !== entry.stage || current.materialScope.join("\n") !== entry.materialScope.join("\n")) {
        setInventory({ root, data: latest });
        setInventoryError("项目材料或任务有变化，请按更新后的范围重新选择。");
        return;
      }
      if (resume && current.existingTask) {
        const task = current.existingTask;
        if (declinedSession) {
          if (!(await openProjectMain(targetProject))) throw new Error("未能打开目标项目主对话。");
          requestMainChatPrefill(root, `${refreshed.reviewQuestionDraft}\n请接续已有任务「${task.name}」，保留其已确认范围和进度。`, IS_WINDOWS);
          if (task.stepName) {
            await navigateToProjectDestination({ projectRoot: root, focus: "step", stepName: task.stepName });
          }
        } else if (task.stepName) {
          await navigateToProjectDestination({
            projectRoot: root, focus: "step", stepName: task.stepName,
          });
        } else {
          useAppStore.getState().setTaskReviewReq({ projectRoot: root, taskId: task.id });
          await navigateToProjectDestination({ projectRoot: root, focus: "manage" });
        }
      } else {
        if (!(await openProjectMain(targetProject))) throw new Error("未能打开目标项目主对话。");
        if (current.independent) {
          publishIndependentReviewSeed(buildIndependentReviewSeed({
            projectRoot: root,
            projects,
            question: refreshed.reviewQuestionDraft,
            materials: current.materialScope.map((path) => ({ path, range: "" })),
            isWindows: IS_WINDOWS,
          }));
        } else {
          requestMainChatPrefill(root, refreshed.reviewQuestionDraft, IS_WINDOWS);
        }
        onNotice(refreshed.message);
      }
      onRecentRecorded?.(recordRecentExpertTeamId(team.id));
      onClose();
    } catch (reason) {
      onError(String(reason));
    } finally {
      confirming.current = false;
      setBusy(false);
    }
  }

  return (
    <Modal open title={`临时使用「${team.name}」职责`} onClose={onClose} size="lg">
      <div data-testid="temporary-team-use-modal" className="space-y-3 text-xs">
        <div className="rounded-lg border border-hairline bg-inset/50 px-3 py-2 text-micro leading-4 text-l2">
          本次仅借用所选职责生成主对话一次性核查/会审确认草稿（需你在主对话确认后才发起请求），
          <strong className="font-medium text-l1">
            不会修改项目的持久化岗位、研究流程、定时计划或项目类型
          </strong>
          。
        </div>
        {loadError && <NoticeBar tone="err">{loadError}</NoticeBar>}
        {loading ? (
          <p className="py-4 text-center text-l4">正在读取项目…</p>
        ) : projects.length === 0 ? (
          <NoticeBar data-testid="temp-use-empty-projects">
            当前还没有已登记项目。请先新建或打开一个项目文件夹，取消不会产生任何变更。
          </NoticeBar>
        ) : (
          <>
            <label className="block space-y-1">
              <span className="text-micro font-medium text-l3">用于哪个已有项目</span>
              <Select
                data-testid="temp-use-project-select"
                aria-label="选择临时使用的目标项目"
                value={selectedPath}
                disabled={busy}
                onChange={(e) => setSelectedPath(e.target.value)}
                className={fieldClass}
              >
                {projects.map((p) => (
                  <option key={p.path} value={p.path}>
                    {p.name}（{p.path}）
                  </option>
                ))}
              </Select>
            </label>

            {inventoryError && <InlineNotice tone="warn">{inventoryError}</InlineNotice>}
            {!entry && (inventoryError
              ? <button type="button" aria-label="重读项目材料与任务" onClick={() => setReload((v) => v + 1)} className={secondaryActionClass}>重读项目材料与任务</button>
              : <p role="status" className="text-l3">正在核对项目材料和任务…</p>)}
            {entry && (
              <div className="space-y-2 rounded-lg border border-hairline bg-strip p-3">
                <p className="font-medium text-l1">建议从{REVIEW_STAGE_LABEL[entry.stage]}接续</p>
                {entry.existingTask && (
                  <InlineNotice tone="warn">
                    已有任务「{entry.existingTask.name}」。请选择续接该任务或另存为一次性核查。
                  </InlineNotice>
                )}
                {entry.materialScope.length > 0 && <details>
                  <summary className="cursor-pointer text-l3">本次材料范围</summary>
                  <ul className="mt-1 max-h-32 space-y-0.5 overflow-auto text-l2">
                    {entry.materialScope.slice(0, MAX_MATERIALS).map((file) => <li key={file}>{file}</li>)}
                  </ul>
                </details>}
                <label className="flex items-center gap-2 text-l2">
                  <input
                    type="checkbox"
                    aria-label="在当前主对话顺序完成"
                    disabled={busy}
                    checked={declinedSession}
                    onChange={(event) => setDeclinedSession(event.target.checked)}
                  />
                  在当前主对话顺序完成
                </label>
                {declinedSession && <p className="font-medium text-l1">{SEQUENTIAL_REVIEW_LABEL}</p>}
              </div>
            )}

            <div className="space-y-1.5">
              <div className="flex items-baseline justify-between">
                <span className="text-micro font-medium text-l3">
                  勾选本次临时借用的职责（已选 {pickedKeys.length} 项）
                </span>
                <span className="text-micro text-l4">默认按只读核查进入主对话确认</span>
              </div>
              <ul className="max-h-56 space-y-1.5 overflow-auto pr-0.5">
                {seats.map((seat) => {
                  const checked = pickedKeys.includes(seat.seatKey);
                  return (
                    <li
                      key={seat.seatKey}
                      className="rounded-lg border border-hairline bg-canvas/70 px-3 py-2"
                    >
                      <label className="flex cursor-pointer items-start gap-2">
                        <input
                          type="checkbox"
                          data-testid={`temp-use-seat-${seat.seatKey}`}
                          checked={checked}
                          onChange={() => toggleSeat(seat.seatKey)}
                          className="mt-0.5"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center justify-between gap-2">
                            <span className="font-medium text-l1">{seat.name}</span>
                            <span className="rounded bg-inset px-1.5 py-0.5 text-micro text-l3">
                              本次只读核查
                            </span>
                          </span>
                          <span className="mt-0.5 block text-micro text-l3">{seat.summary}</span>
                          {seat.deliverables.length > 0 && (
                            <span className="mt-0.5 block text-micro text-l4">
                              输出：{seat.deliverables.slice(0, 2).join("、")}
                            </span>
                          )}
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            </div>

            <label className="block space-y-1">
              <span className="text-micro font-medium text-l3">本次重点核查问题（选填）</span>
              <input
                type="text"
                data-testid="temp-use-focus-input"
                value={focusNote}
                onChange={(e) => setFocusNote(e.target.value)}
                placeholder="如：核对表 2 指标口径与第 3 节论断是否超出原文证据"
                className={fieldClass}
              />
            </label>
          </>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} className={ghostActionClass}>
            取消
          </button>
          {entry?.existingTask && (
            <button type="button" disabled={busy || !plan?.ok} onClick={() => void confirmTemporaryUse(true)} className={secondaryActionClass} aria-label="续接已有任务">
              续接已有任务
            </button>
          )}
          <button
            type="button"
            data-testid="confirm-temporary-team-use"
            aria-label={entry?.existingTask ? "另存为一次性核查" : "去项目主对话确认"}
            disabled={busy || !plan?.ok}
            onClick={() => void confirmTemporaryUse(false)}
            className={`${compactPrimaryActionClass} disabled:opacity-50`}
          >
            {busy ? "准备中…" : entry?.existingTask ? "另存为一次性核查" : "去项目主对话确认"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function SaveRolesToProjectModal({
  team,
  preferredProjectPath,
  onClose,
  onNotice,
  onError,
  onRecentRecorded,
}: TeamActionModalProps) {
  const { projects, selectedPath, setSelectedPath, targetProject, loading, loadError } =
    useRegisteredProjects(preferredProjectPath);
  const seats = useMemo(() => buildSelectableTeamRoleSeats(team), [team]);
  const [pickedKeys, setPickedKeys] = useState<string[]>(() => seats.map((s) => s.seatKey));
  const [existingExperts, setExistingExperts] = useState<ExpertDto[]>([]);
  const [receipts, setReceipts] = useState<RoleSaveSeatReceipt[] | null>(null);
  const [failedKeys, setFailedKeys] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setPickedKeys(seats.map((s) => s.seatKey));
    setReceipts(null);
    setFailedKeys([]);
  }, [seats]);

  useEffect(() => {
    if (!targetProject?.path) {
      setExistingExperts([]);
      return;
    }
    let stale = false;
    setReceipts(null);
    setFailedKeys([]);
    invoke<ExpertDto[]>("experts_list", { projectRoot: targetProject.path })
      .then((list) => {
        if (!stale) setExistingExperts(Array.isArray(list) ? list : []);
      })
      .catch(() => {
        if (!stale) setExistingExperts([]);
      });
    return () => {
      stale = true;
    };
  }, [targetProject?.path]);

  function toggleSeat(key: string) {
    setPickedKeys((cur) =>
      cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key],
    );
  }

  async function runSave(keysToSave: readonly string[]) {
    if (busy || !targetProject) return;
    setBusy(true);
    try {
      const latestExisting = await invoke<ExpertDto[]>("experts_list", {
        projectRoot: targetProject.path,
      }).catch(() => existingExperts);
      const safeExisting = Array.isArray(latestExisting) ? latestExisting : [];
      const summary = await executeSaveRolesToProject({
        team,
        projects,
        targetProjectPath: targetProject.path,
        selectedSeatKeys: keysToSave,
        existingExperts: safeExisting,
        saveOne: async (draft) => {
          await invoke("experts_save", {
            projectRoot: targetProject.path,
            draft,
            replace: false,
          });
        },
      });
      const refreshed = await invoke<ExpertDto[]>("experts_list", {
        projectRoot: targetProject.path,
      }).catch(() => safeExisting);
      if (Array.isArray(refreshed)) setExistingExperts(refreshed);
      setReceipts(summary.receipts);
      setFailedKeys(summary.failedSeatKeys);
      onRecentRecorded?.(recordRecentExpertTeamId(team.id));

      if (summary.failedSeatKeys.length > 0) {
        setPickedKeys(summary.failedSeatKeys);
        onError(
          `已保存 ${summary.savedCount} 位，另有 ${summary.failedSeatKeys.length} 位未完成（可调整后仅重试未完成项）。`,
        );
      } else {
        onNotice(
          `已保存 ${summary.savedCount} 位岗位职责到「${targetProject.name}」${
            summary.skippedCount > 0 ? `（保留已有同名岗位 ${summary.skippedCount} 位）` : ""
          }，未改研究流程、未启动任何对话。`,
        );
      }
    } catch (reason) {
      onError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  const existingIdSet = new Set(existingExperts.map((e) => e.id.trim().toLowerCase()));
  const existingNameSet = new Set(existingExperts.map((e) => e.name.trim()));

  return (
    <Modal open title={`保存「${team.name}」岗位到项目`} onClose={onClose} size="lg">
      <div data-testid="save-roles-to-project-modal" className="space-y-3 text-xs">
        <div className="rounded-lg border border-hairline bg-inset/50 px-3 py-2 text-micro leading-4 text-l2">
          仅把勾选的岗位职责写入目标项目的专家名册（已有同名自定义修改原样保留），
          <strong className="font-medium text-l1">
            不替换研究流程步骤、不改变项目类型、不自动启动对话
          </strong>
          。
        </div>
        {loadError && <NoticeBar tone="err">{loadError}</NoticeBar>}
        {loading ? (
          <p className="py-4 text-center text-l4">正在读取项目…</p>
        ) : projects.length === 0 ? (
          <NoticeBar data-testid="save-roles-empty-projects">
            当前还没有已登记项目，不会写入任何岗位文件。
          </NoticeBar>
        ) : (
          <>
            <div className="flex flex-wrap items-end justify-between gap-2">
              <label className="min-w-0 flex-1 space-y-1">
                <span className="text-micro font-medium text-l3">保存到哪个项目</span>
                <Select
                  data-testid="save-roles-project-select"
                  aria-label="选择保存岗位的目标项目"
                  value={selectedPath}
                  onChange={(e) => setSelectedPath(e.target.value)}
                  className={fieldClass}
                >
                  {projects.map((p) => (
                    <option key={p.path} value={p.path}>
                      {p.name}
                    </option>
                  ))}
                </Select>
              </label>
              <span className="pb-1.5 text-micro text-l3">
                当前项目席位：{existingExperts.length} / {MAX_PROJECT_EXPERTS}
              </span>
            </div>

            <ul className="max-h-52 space-y-1.5 overflow-auto pr-0.5">
              {seats.map((seat) => {
                const checked = pickedKeys.includes(seat.seatKey);
                const already =
                  existingIdSet.has(seat.expertDraft.id.toLowerCase()) ||
                  existingNameSet.has(seat.expertDraft.name);
                return (
                  <li
                    key={seat.seatKey}
                    className="rounded-lg border border-hairline bg-canvas/70 px-3 py-2"
                  >
                    <label className="flex cursor-pointer items-start gap-2">
                      <input
                        type="checkbox"
                        data-testid={`save-role-seat-${seat.seatKey}`}
                        checked={checked}
                        onChange={() => toggleSeat(seat.seatKey)}
                        className="mt-0.5"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center justify-between gap-2">
                          <span className="font-medium text-l1">{seat.name}</span>
                          <span className="flex items-center gap-1.5 text-micro text-l3">
                            {already && (
                              <span className="rounded bg-inset px-1.5 py-0.5 text-l3">
                                已存在（保留本地修改）
                              </span>
                            )}
                            <span className="rounded bg-inset px-1.5 py-0.5">
                              {seat.scopeLabel}
                            </span>
                          </span>
                        </span>
                        <span className="mt-0.5 block text-micro text-l3">{seat.summary}</span>
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>

            {receipts && (
              <ul
                data-testid="save-roles-receipt-list"
                className="space-y-1 rounded-lg border border-hairline bg-inset/40 p-2.5 text-micro"
              >
                {receipts.map((r) => (
                  <li key={r.seatKey} className="flex items-baseline justify-between gap-2">
                    <span className="font-medium text-l1">{r.name}</span>
                    <span
                      className={
                        r.status === "failed" || r.status === "blocked_cap"
                          ? "text-warn-text"
                          : "text-l3"
                      }
                    >
                      {r.detail}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} className={ghostActionClass}>
            {receipts && failedKeys.length === 0 ? "完成" : "取消"}
          </button>
          {failedKeys.length > 0 ? (
            <button
              type="button"
              data-testid="retry-failed-roles"
              disabled={busy}
              onClick={() => void runSave(failedKeys)}
              className={secondaryActionClass}
            >
              {busy ? "重试中…" : `仅重试未完成项（${failedKeys.length}）`}
            </button>
          ) : (
            <button
              type="button"
              data-testid="confirm-save-roles"
              disabled={busy || loading || projects.length === 0 || pickedKeys.length === 0}
              onClick={() => void runSave(pickedKeys)}
              className={`${compactPrimaryActionClass} disabled:opacity-50`}
            >
              {busy ? "保存中…" : "保存岗位到项目"}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}

function FlowTemplateCompareModal({
  team,
  preferredProjectPath,
  submissionMode,
  submissionRound,
  onClose,
  onNotice,
  onError,
  onRecentRecorded,
}: TeamActionModalProps) {
  const { projects, selectedPath, setSelectedPath, targetProject, loading, loadError } =
    useRegisteredProjects(preferredProjectPath);
  const [configRead, setConfigRead] = useState<ProjectConfigReadDto | null>(null);
  const [configLoading, setConfigLoading] = useState(false);
  const [scriptsChecked, setScriptsChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [replace, setReplace] = useState(false);

  useEffect(() => {
    setScriptsChecked(false);
    setReplace(false);
    if (!targetProject?.path) {
      setConfigRead(null);
      return;
    }
    let stale = false;
    setConfigLoading(true);
    invoke<ProjectConfigReadDto>("read_project_config", { path: targetProject.path })
      .then((res) => {
        if (!stale) setConfigRead(res ?? null);
      })
      .catch(() => {
        if (!stale) setConfigRead(null);
      })
      .finally(() => {
        if (!stale) setConfigLoading(false);
      });
    return () => {
      stale = true;
    };
  }, [targetProject?.path]);

  const comparison = useMemo(
    () =>
      buildFlowTemplateComparison({
        team,
        projects,
        targetProject,
        currentConfig: configRead?.config ?? null,
      }),
    [team, projects, targetProject, configRead],
  );

  // 已有流程的项目默认接在后面，做好的步骤不动；替换是次选
  const config = configRead?.config ?? null;
  const hasFlow = (config?.steps.length ?? 0) > 0;
  const plan = useMemo(
    () =>
      config && hasFlow
        ? planFlowAppend(
            config.steps,
            { id: team.builtin?.id ?? null, name: team.name, steps: team.steps, renamable: team.source !== "pack" },
            { mode: submissionMode, round: submissionRound },
          )
        : null,
    [config, hasFlow, team, submissionMode, submissionRound],
  );
  const append = plan && !replace ? plan : null;
  const addCount = append ? append.steps.length - append.skippedNames.length : comparison.incomingSteps.length;
  const incoming = append
    ? append.steps.map((s) => ({ name: s.name, artifacts: s.expectedArtifacts ?? [] }))
    : comparison.incomingSteps;

  async function confirmFlowChange() {
    if (busy || !comparison.supported || !targetProject) return;
    setBusy(true);
    try {
      const done = await executeConfirmedFlowTemplateChange({
        team,
        targetProject,
        comparison,
        submissionMode,
        submissionRound,
        scriptsReviewed: scriptsChecked || !comparison.scriptsReviewNotice,
        quiet: true,
        append: append && config ? { plan: append, config } : null,
      });
      if (done) {
        onRecentRecorded?.(recordRecentExpertTeamId(team.id));
        onNotice(
          append
            ? `「${team.name}」已接在「${targetProject.name}」的流程后面。`
            : `「${targetProject.name}」的研究流程已换成「${team.name}」。`,
        );
        onClose();
        await openProjectMain(targetProject);
      }
    } catch (reason) {
      onError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  const needScriptsCheck = Boolean(comparison.scriptsReviewNotice);

  return (
    <Modal open title={`加到研究流程 · ${team.name}`} onClose={onClose} size="lg">
      <div data-testid="flow-template-compare-modal" className="space-y-3 text-xs">
        {loadError && <NoticeBar tone="err">{loadError}</NoticeBar>}
        {loading || configLoading ? (
          <p className="py-4 text-center text-l4">正在读取项目现有流程并生成对比…</p>
        ) : (
          <>
            {projects.length > 0 && (
              <label className="block space-y-1">
                <span className="text-micro font-medium text-l3">目标项目</span>
                <Select
                  data-testid="change-flow-project-select"
                  aria-label="选择要加进哪个项目"
                  value={selectedPath}
                  onChange={(e) => setSelectedPath(e.target.value)}
                  className={fieldClass}
                >
                  {projects.map((p) => (
                    <option key={p.path} value={p.path}>
                      {p.name}
                    </option>
                  ))}
                </Select>
              </label>
            )}

            {!comparison.supported ? (
              <div
                data-testid="flow-compare-unsupported"
                className="rounded-lg border border-warn-text/30 bg-inset/50 px-3 py-2.5 text-micro leading-5 text-l2"
              >
                {comparison.unsupportedMessage}
              </div>
            ) : (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-hairline bg-inset/50 px-3 py-2 text-micro">
                  <span className="text-l2">
                    项目类型：
                    <strong className="ml-1 font-medium text-l1">
                      {comparison.workModeChanged
                        ? "普通项目 → 升级为科研流程项目"
                        : "保持科研流程项目"}
                    </strong>
                  </span>
                  {hasFlow && (
                    <div role="radiogroup" aria-label="怎么加" className="flex gap-0.5 rounded-md bg-inset p-0.5">
                      {[
                        { value: false, label: "接在后面", hint: "现有步骤一步不动，从新加的第一步接着做" },
                        { value: true, label: "整套替换", hint: "步骤表换成这一套；工作区和已经做好的文件都留着" },
                      ].map((way) => (
                        <button
                          key={way.label}
                          type="button"
                          role="radio"
                          aria-checked={replace === way.value}
                          data-flow-way={way.value ? "replace" : "append"}
                          title={way.hint}
                          onClick={() => setReplace(way.value)}
                          className={`rounded px-2 py-0.5 transition-colors ${replace === way.value ? "bg-seg-sel font-medium text-l1" : "text-l3 hover:text-l1"}`}
                        >
                          {way.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                {append && addCount === 0 && (
                  <p data-testid="flow-append-nothing" className="px-1 text-micro text-l2">
                    这一套已经都在流程里了，不用再加。
                  </p>
                )}

                <div
                  data-testid="flow-compare-grid"
                  className="grid grid-cols-1 gap-2.5 sm:grid-cols-2"
                >
                  <div className="rounded-lg border border-hairline bg-canvas/70 p-2.5">
                    <p className="mb-1.5 text-micro font-medium text-l2">
                      当前流程（{comparison.currentSteps.length} 步）
                    </p>
                    {comparison.currentSteps.length === 0 ? (
                      <p className="text-micro text-l4">当前尚无研究步骤</p>
                    ) : (
                      <ol className="max-h-40 space-y-1 overflow-auto text-micro">
                        {comparison.currentSteps.map((s, idx) => {
                          const removed = !append && comparison.removedStepNames.includes(s.name);
                          return (
                            <li key={`${idx}:${s.name}`} className="flex items-baseline justify-between gap-1">
                              <span className="truncate text-l2">
                                {idx + 1}. {s.name}
                              </span>
                              <span className={removed ? "shrink-0 text-warn-text" : "shrink-0 text-l4"}>
                                {removed ? "将被替换" : append ? "不动" : "保留同名"}
                              </span>
                            </li>
                          );
                        })}
                      </ol>
                    )}
                  </div>

                  <div className="rounded-lg border border-hairline bg-canvas/70 p-2.5">
                    <p className="mb-1.5 text-micro font-medium text-l2">
                      {append ? `接上「${team.name}」（${addCount} 步）` : `新模板「${team.name}」（${incoming.length} 步）`}
                    </p>
                    <ol className="max-h-40 space-y-1 overflow-auto text-micro">
                      {incoming.map((s, idx) => {
                        const added = append ? !append.skippedNames.includes(s.name) : comparison.addedStepNames.includes(s.name);
                        return (
                          <li key={`${idx}:${s.name}`} className="space-y-0.5">
                            <div className="flex items-baseline justify-between gap-1">
                              <span className="truncate font-medium text-l1">
                                {idx + 1}. {s.name}
                              </span>
                              <span className={added ? "shrink-0 text-ok-text" : "shrink-0 text-l4"}>
                                {added ? "新增步骤" : append ? "已有，跳过" : "同名衔接"}
                              </span>
                            </div>
                            {s.artifacts.length > 0 && (
                              <p className="truncate text-l4">
                                交付：{s.artifacts.slice(0, 2).join("、")}
                              </p>
                            )}
                          </li>
                        );
                      })}
                    </ol>
                  </div>
                </div>

                {comparison.addedSettingQuestions.length > 0 && (
                  <p className="text-micro text-l3">
                    新增全程设定项：{comparison.addedSettingQuestions.join("、")}
                  </p>
                )}

                <ul className="space-y-0.5 rounded-lg border border-hairline bg-inset/40 px-3 py-2 text-micro text-l3">
                  {comparison.preservedItemsSummary.map((line) => (
                    <li key={line}>· {line}</li>
                  ))}
                </ul>

                {comparison.scriptsReviewNotice && (
                  <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-warn-text/30 px-3 py-2 text-micro text-l2">
                    <input
                      type="checkbox"
                      data-testid="flow-compare-scripts-check"
                      checked={scriptsChecked}
                      onChange={(e) => setScriptsChecked(e.target.checked)}
                      className="mt-0.5"
                    />
                    <span className="whitespace-pre-line">{comparison.scriptsReviewNotice}</span>
                  </label>
                )}
              </div>
            )}
          </>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            data-testid="cancel-change-research-flow"
            onClick={onClose}
            className={ghostActionClass}
          >
            取消
          </button>
          <button
            type="button"
            data-testid="confirm-change-research-flow"
            disabled={
              busy ||
              loading ||
              configLoading ||
              !comparison.supported ||
              addCount === 0 ||
              (needScriptsCheck && !scriptsChecked)
            }
            onClick={() => void confirmFlowChange()}
            className={`${compactPrimaryActionClass} disabled:opacity-50`}
          >
            {busy ? "正在加…" : append ? "接在后面" : hasFlow ? "替换流程" : "加到流程"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
