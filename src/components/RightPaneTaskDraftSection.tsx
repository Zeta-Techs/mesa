import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { FileText, MessageCircle, Pencil, Play, RefreshCw } from "lucide-react";
import { discussOpeningPrompt } from "../discuss-prompt";
import { IS_WINDOWS } from "../hotkeys";
import { pathKey, pathWithin, samePath } from "../path-utils";
import { isSettingPlaceholder } from "../project-context";
import { resolveSearchStepWorkspace } from "../research-checklist";
import { toast } from "../toast";
import { deriveStepAdoptionDisplay } from "../research-signoff";
import type { RunOverviewInput } from "../run-overview";
import { isTaskMdStub } from "../step-decisions";
import { useAppStore } from "../store";
import {
  computeRecentSnapshotChanges,
  fallbackDraftRelPath,
  findActiveExecutingWorkspace,
  notifyTaskDraftChanged,
  pickFocusTaskDraftStep,
  previewTaskDraft,
  seedTaskDraftIfEmpty,
  subscribeTaskDraftChanged,
  summarizeTaskDraftForRead,
  type ResolveTaskProposalResultDto,
  type TaskDraftHistoryDto,
  type TaskProposalDto,
  type UndoTaskDraftResultDto,
} from "../task-draft-ops";
import type { ProjectConfigDto, TaskDraftDto, WorkspaceDto } from "../types";
import { useTaskDraftEditor } from "../use-task-draft-editor";
import { useStepKickoff } from "../use-step-kickoff";
import ChatMarkdown from "./ChatMarkdown";
import { confirmDialog } from "./ConfirmDialog";
import KickoffHost from "./KickoffHost";
import { primaryActionClass, secondaryActionClass } from "./PageFrame";
import TaskDraftConflictCompare from "./TaskDraftConflictCompare";
import {
  TaskDraftProposalsHistoryPanel,
  TaskDraftRecentDiffStrip,
} from "./TaskDraftProposalsHistory";

interface ReadSnapshot {
  stepName: string;
  relPath: string;
  rawText: string;
  fullText: string | null;
  revision: string | null;
  hasBody: boolean;
}

interface EditSnapshot {
  stepName: string;
  initialText: string;
  text: string;
  revision: string | null;
  fromTemplate: boolean;
  previewMode: boolean;
}

type TaskbookViewTab = "executing" | "draft";

function formatInvokeError(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  return String(reason ?? "操作失败");
}

function collectBusyProjectRunTokens(
  inputs: readonly RunOverviewInput[],
  projectRoot: string,
): Set<string> {
  const tokens = new Set<string>();
  const pKey = pathKey(projectRoot, IS_WINDOWS);
  const mainPrefix = `project-main:${pKey}`;
  for (const r of inputs) {
    if (!r.running || r.shell) continue;
    const belongs =
      Boolean(r.reuseKey && r.reuseKey.startsWith(mainPrefix)) ||
      Boolean(r.cwd && pathWithin(r.cwd, projectRoot, IS_WINDOWS));
    if (!belongs) continue;
    tokens.add(`proc:${r.tabId}`);
    if (r.attention === "working") {
      tokens.add(`turn:${r.tabId}`);
    }
  }
  return tokens;
}

/**
 * 主对话右栏「任务与清单」内页的「任务书」阅读、编辑、模型提议裁决、改动历史与双版本标签区块（T08a / T08b，验收 A18、A19）：
 * - 焦点步骤有未合入活跃工作区且工作区根下存在 `TASK.md` 时，展示「执行中的版本」（只读）与「下轮草稿」（可编辑，绝不改工作区 `TASK.md`）双标签；
 * - 模型推断与额外边界经 `.ccode/local/task-proposals/<工作区名>.json` 展示为「提议修改」（原文与建议左右对照），支持逐条采用、忽略、撤回；
 * - 每次写入与外部模型直接改写均记录历史快照，支持连续 CAS 撤销，并在阅读版按快照差异轻微高亮最近一次变化。
 */
export default function RightPaneTaskDraftSection({
  projectRoot,
  cfg,
  workspaces,
  active,
  onPrefillPrompt,
}: {
  projectRoot: string;
  cfg: ProjectConfigDto | null;
  workspaces: readonly WorkspaceDto[];
  active: boolean;
  onPrefillPrompt?: (text: string) => void;
}) {
  const steps = cfg?.steps ?? [];
  const defaultFocusStep = useMemo(
    () => pickFocusTaskDraftStep(steps, workspaces, projectRoot, IS_WINDOWS),
    [steps, workspaces, projectRoot],
  );
  const [manualStepName, setManualStepName] = useState<string | null>(null);
  const focusStep = useMemo(() => {
    if (manualStepName) {
      const picked = steps.find((s) => s.name === manualStepName);
      if (picked) return picked;
    }
    return defaultFocusStep;
  }, [steps, manualStepName, defaultFocusStep]);

  const activeWorkspace = useMemo(
    () =>
      focusStep
        ? findActiveExecutingWorkspace(focusStep, workspaces, projectRoot, IS_WINDOWS)
        : null,
    [focusStep, workspaces, projectRoot],
  );

  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [readSnap, setReadSnap] = useState<ReadSnapshot | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [loadingFull, setLoadingFull] = useState(false);
  const [discussBusy, setDiscussBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [executingTaskMd, setExecutingTaskMd] = useState<string | null>(null);
  const [executingExpanded, setExecutingExpanded] = useState(false);
  const [viewTab, setViewTab] = useState<TaskbookViewTab>("draft");

  const [proposals, setProposals] = useState<TaskProposalDto[]>([]);
  const [proposalsError, setProposalsError] = useState<string | null>(null);
  const [proposalBusyId, setProposalBusyId] = useState<string | null>(null);

  const [historySnap, setHistorySnap] = useState<TaskDraftHistoryDto | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [undoBusy, setUndoBusy] = useState(false);

  const [editSnap, setEditSnap] = useState<EditSnapshot | null>(null);

  const currentProjectRef = useRef(projectRoot);
  currentProjectRef.current = projectRoot;
  const prevProjectRef = useRef(projectRoot);
  const editSnapRef = useRef(editSnap);
  editSnapRef.current = editSnap;
  const focusStepRef = useRef(focusStep);
  focusStepRef.current = focusStep;
  const activeWsRef = useRef(activeWorkspace);
  activeWsRef.current = activeWorkspace;
  const hadExecutingForStepRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);
  const fullSeqRef = useRef(0);
  const mutationSeqRef = useRef(0);

  const editor = useTaskDraftEditor({
    projectRoot,
    onSaved: ({ stepName, submittedText, saved }) => {
      const trimmed = submittedText.trim();
      const hasBody = Boolean(trimmed && !isTaskMdStub(trimmed));
      const stepMeta = steps.find((s) => s.name === stepName) ?? {
        name: stepName,
        workspaceName: "",
      };
      setReadSnap({
        stepName,
        relPath: saved?.relPath || readSnap?.relPath || fallbackDraftRelPath(stepMeta),
        rawText: submittedText,
        fullText: null,
        revision: saved?.revision ?? null,
        hasBody,
      });
      setEditSnap(null);
      void refreshHistoryAndProposalsOnly(stepName);
    },
  });

  // 切换项目时立即清空旧项目编辑态与在途读写请求
  useEffect(() => {
    if (!samePath(prevProjectRef.current, projectRoot, IS_WINDOWS)) {
      prevProjectRef.current = projectRoot;
      loadSeqRef.current += 1;
      fullSeqRef.current += 1;
      mutationSeqRef.current += 1;
      hadExecutingForStepRef.current = null;
      editor.resetEditorConflict();
      setManualStepName(null);
      setReadSnap(null);
      setLoadError(null);
      setActionError(null);
      setExpanded(false);
      setExecutingTaskMd(null);
      setExecutingExpanded(false);
      setViewTab("draft");
      setProposals([]);
      setProposalsError(null);
      setProposalBusyId(null);
      setHistorySnap(null);
      setHistoryOpen(false);
      setUndoBusy(false);
      setEditSnap(null);
      setLoading(false);
      setLoadingFull(false);
      setDiscussBusy(false);
    }
  }, [projectRoot, editor]);

  async function refreshHistoryAndProposalsOnly(targetStepName: string) {
    const targetProject = projectRoot;
    const isStale = () =>
      !samePath(currentProjectRef.current, targetProject, IS_WINDOWS) ||
      focusStepRef.current?.name !== targetStepName;

    const [histRes, propRes] = await Promise.allSettled([
      invoke<TaskDraftHistoryDto | null>("task_draft_history", {
        projectRoot: targetProject,
        stepName: targetStepName,
      }),
      invoke<TaskProposalDto[] | null>("read_task_proposals", {
        projectRoot: targetProject,
        stepName: targetStepName,
      }),
    ]);
    if (isStale()) return;

    if (histRes.status === "fulfilled" && histRes.value && Array.isArray(histRes.value.entries)) {
      setHistorySnap(histRes.value);
    }
    if (propRes.status === "fulfilled") {
      setProposals(Array.isArray(propRes.value) ? propRes.value : []);
      setProposalsError(null);
    } else {
      setProposals([]);
      setProposalsError(formatInvokeError(propRes.reason));
    }
  }

  async function loadDraftReadState(
    targetStepName: string,
    wsOverride?: WorkspaceDto | null,
  ) {
    const targetProject = projectRoot;
    const targetWs = wsOverride !== undefined ? wsOverride : activeWsRef.current;
    const seq = ++loadSeqRef.current;
    const isStale = () =>
      seq !== loadSeqRef.current ||
      !samePath(currentProjectRef.current, targetProject, IS_WINDOWS);
    setLoading(true);
    setLoadError(null);
    try {
      const [draftRes, histRes, propRes, wsTaskRes] = await Promise.allSettled([
        invoke<TaskDraftDto | null>("read_task_draft", {
          projectRoot: targetProject,
          stepName: targetStepName,
        }),
        invoke<TaskDraftHistoryDto | null>("task_draft_history", {
          projectRoot: targetProject,
          stepName: targetStepName,
        }),
        invoke<TaskProposalDto[] | null>("read_task_proposals", {
          projectRoot: targetProject,
          stepName: targetStepName,
        }),
        targetWs
          ? invoke<string | null>("read_workspace_task_md", {
              worktreePath: targetWs.worktreePath,
            })
          : Promise.resolve(null),
      ]);
      if (isStale()) return;

      if (draftRes.status === "rejected") {
        setLoadError(formatInvokeError(draftRes.reason));
        setLoading(false);
        return;
      }

      const cur = draftRes.value;
      const rawText = cur?.text ?? "";
      const trimmed = rawText.trim();
      const hasBody = Boolean(trimmed && !isTaskMdStub(trimmed));
      setReadSnap({
        stepName: targetStepName,
        relPath:
          cur?.relPath ||
          fallbackDraftRelPath(
            steps.find((s) => s.name === targetStepName) ?? {
              name: targetStepName,
              workspaceName: "",
            },
          ),
        rawText,
        fullText: null,
        revision: cur?.revision ?? null,
        hasBody,
      });

      if (
        histRes.status === "fulfilled" &&
        histRes.value &&
        Array.isArray(histRes.value.entries)
      ) {
        setHistorySnap(histRes.value);
      } else {
        setHistorySnap(null);
      }

      if (propRes.status === "fulfilled") {
        setProposals(Array.isArray(propRes.value) ? propRes.value : []);
        setProposalsError(null);
      } else {
        setProposals([]);
        setProposalsError(formatInvokeError(propRes.reason));
      }

      const nextWsMd =
        wsTaskRes.status === "fulfilled" &&
        typeof wsTaskRes.value === "string" &&
        wsTaskRes.value.trim().length > 0
          ? wsTaskRes.value
          : null;
      setExecutingTaskMd(nextWsMd);
      if (nextWsMd !== null) {
        if (
          hadExecutingForStepRef.current !== targetStepName &&
          !editSnapRef.current
        ) {
          hadExecutingForStepRef.current = targetStepName;
          setViewTab("executing");
        }
      } else {
        if (hadExecutingForStepRef.current === targetStepName) {
          hadExecutingForStepRef.current = null;
        }
        setViewTab("draft");
      }

      setLoading(false);
    } catch (reason) {
      if (isStale()) return;
      setLoadError(formatInvokeError(reason));
      setLoading(false);
    }
  }

  // 只读加载当前焦点步骤草稿、提议、历史及工作区执行版；处于编辑态时不冲掉用户本地编辑文字与原始 revision
  useEffect(() => {
    if (!active || !focusStep) return;
    if (editSnapRef.current && editSnapRef.current.stepName === focusStep.name) {
      if (activeWorkspace) {
        const targetProject = projectRoot;
        const targetStep = focusStep.name;
        void invoke<string | null>("read_workspace_task_md", {
          worktreePath: activeWorkspace.worktreePath,
        })
          .then((txt) => {
            if (
              !samePath(currentProjectRef.current, targetProject, IS_WINDOWS) ||
              focusStepRef.current?.name !== targetStep
            ) {
              return;
            }
            setExecutingTaskMd(
              typeof txt === "string" && txt.trim().length > 0 ? txt : null,
            );
          })
          .catch(() => {});
      } else {
        setExecutingTaskMd(null);
      }
      return;
    }
    void loadDraftReadState(focusStep.name, activeWorkspace);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, projectRoot, focusStep?.name, activeWorkspace?.id, activeWorkspace?.worktreePath]);

  // 订阅同进程内主对话播种或其他编辑器保存后的轻量刷新
  useEffect(
    () =>
      subscribeTaskDraftChanged((changedRoot, changedStep) => {
        if (!active || !focusStep) return;
        if (!samePath(changedRoot, currentProjectRef.current, IS_WINDOWS)) return;
        if (changedStep !== focusStep.name) return;
        if (editSnapRef.current) return;
        void loadDraftReadState(focusStep.name);
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [active, focusStep?.name],
  );

  // 对话回合结束时（模型刚写完结论或提议文件）自动刷新只读状态，零轮询、零模型调用
  useEffect(() => {
    if (!active || !focusStep) return;
    let prevBusy = collectBusyProjectRunTokens(
      useAppStore.getState().terminalRunInputs,
      projectRoot,
    );
    return useAppStore.subscribe((state, prevState) => {
      if (state.terminalRunInputs === prevState.terminalRunInputs) return;
      const nextBusy = collectBusyProjectRunTokens(state.terminalRunInputs, projectRoot);
      const finished = [...prevBusy].some((tok) => !nextBusy.has(tok));
      prevBusy = nextBusy;
      if (finished && !editSnapRef.current && focusStepRef.current) {
        void loadDraftReadState(focusStepRef.current.name);
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, projectRoot, focusStep?.name]);

  // 展开全文时按需只读拼装动态段（0 写盘）
  useEffect(() => {
    const showingDraft = executingTaskMd === null || viewTab === "draft";
    if (!active || !showingDraft || !expanded || !focusStep || !cfg || editSnap) return;
    if (readSnap?.stepName === focusStep.name && readSnap.fullText !== null) return;
    const targetProject = projectRoot;
    const step = focusStep;
    const seq = ++fullSeqRef.current;
    setLoadingFull(true);
    void previewTaskDraft(targetProject, step, cfg)
      .then((res) => {
        if (
          seq !== fullSeqRef.current ||
          !samePath(currentProjectRef.current, targetProject, IS_WINDOWS)
        ) {
          return;
        }
        setReadSnap((prev) =>
          prev && prev.stepName === step.name
            ? {
                ...prev,
                relPath: res.relPath,
                fullText: res.text,
                revision: res.revision,
                hasBody: res.hasBody,
              }
            : {
                stepName: step.name,
                relPath: res.relPath,
                rawText: res.hasBody ? res.text : "",
                fullText: res.text,
                revision: res.revision,
                hasBody: res.hasBody,
              },
        );
        setLoadingFull(false);
      })
      .catch((reason) => {
        if (
          seq !== fullSeqRef.current ||
          !samePath(currentProjectRef.current, targetProject, IS_WINDOWS)
        ) {
          return;
        }
        setActionError(`读取完整任务书预览失败：${formatInvokeError(reason)}`);
        setLoadingFull(false);
      });
  }, [active, executingTaskMd, viewTab, expanded, focusStep, cfg, projectRoot, editSnap, readSnap]);

  const conciseView = useMemo(
    () => summarizeTaskDraftForRead(readSnap?.rawText ?? ""),
    [readSnap?.rawText],
  );

  const executingConciseView = useMemo(
    () => summarizeTaskDraftForRead(executingTaskMd ?? ""),
    [executingTaskMd],
  );

  const recentChanges = useMemo(() => {
    if (!historySnap || historySnap.entries.length < 2 || !readSnap) {
      return { addedLines: [], removedLines: [] };
    }
    return computeRecentSnapshotChanges(historySnap.previousText, readSnap.rawText);
  }, [historySnap, readSnap]);

  const stepWs = useMemo(
    () =>
      focusStep
        ? resolveSearchStepWorkspace(focusStep, workspaces, projectRoot, IS_WINDOWS)
        : null,
    [focusStep, workspaces, projectRoot],
  );
  const stepAdoption = useMemo(
    () =>
      focusStep
        ? deriveStepAdoptionDisplay({
            seedComplete: focusStep.seedComplete,
            workspaceStatus: stepWs?.status ?? null,
            mergedAt: stepWs?.mergedAt ?? null,
          })
        : "not_started",
    [focusStep, stepWs],
  );

  const kickoff = useStepKickoff({
    projectPath: projectRoot,
    cfg,
    workspaces,
    background: true,
    onKickoffSucceeded: () => {
      if (focusStepRef.current) {
        void loadDraftReadState(focusStepRef.current.name);
      }
    },
  });

  const projectFocusReq = useAppStore((s) => s.projectFocusReq);
  const carryReq = useAppStore((s) => s.discussCarryReq);
  const startReq = useAppStore((s) => s.stepStartReq);

  useEffect(() => {
    if (!projectFocusReq || projectFocusReq.focus !== "step" || steps.length === 0) return;
    if (!samePath(projectFocusReq.projectRoot, projectRoot, IS_WINDOWS)) return;
    const targetStep = steps[projectFocusReq.stepIndex ?? -1];
    useAppStore.getState().setProjectFocusReq(null);
    if (targetStep) setManualStepName(targetStep.name);
  }, [projectFocusReq, projectRoot, steps]);

  useEffect(() => {
    if (!carryReq || steps.length === 0) return;
    if (!samePath(carryReq.projectRoot, projectRoot, IS_WINDOWS)) return;
    const hit = steps.find((s) => s.name === carryReq.stepName);
    useAppStore.getState().setDiscussCarryReq(null);
    if (hit) setManualStepName(hit.name);
    if (carryReq.text) onPrefillPrompt?.(carryReq.text);
  }, [carryReq, projectRoot, steps, onPrefillPrompt]);

  useEffect(() => {
    if (!startReq || steps.length === 0) return;
    if (!samePath(startReq.projectRoot, projectRoot, IS_WINDOWS)) return;
    const hit = steps.find((s) => s.name === startReq.stepName);
    useAppStore.getState().setStepStartReq(null);
    if (!hit) return;
    setManualStepName(hit.name);
    const ws = workspaces.find((w) => w.name === hit.workspaceName);
    const adoptState = deriveStepAdoptionDisplay({
      seedComplete: hit.seedComplete,
      workspaceStatus: ws?.status ?? null,
      mergedAt: ws?.mergedAt ?? null,
    });
    if (adoptState === "not_started") {
      void kickoff.openS07Choice({ stepName: hit.name });
    } else {
      toast(`「${hit.name}」已在推进或已完成，可在右侧任务书核对当前状态`, "info");
    }
  }, [startReq, projectRoot, steps, workspaces, kickoff]);

  if (!cfg || !focusStep) {
    return null;
  }

  const hasDualTabs = executingTaskMd !== null;
  const canKickoffFocusStep =
    !hasDualTabs &&
    (stepAdoption === "not_started" ||
      (stepAdoption === "active_worktree" && !loading && executingTaskMd === null));
  const effectiveTab: TaskbookViewTab = hasDualTabs ? viewTab : "draft";
  const latestHistoryEntry = historySnap?.entries[0] ?? null;

  async function handleStepSelect(nextStepName: string) {
    if (nextStepName === focusStep?.name) return;
    if (editSnap && editSnap.text !== editSnap.initialText) {
      if (
        !(await confirmDialog("当前任务书有未保存的改动，确定放弃并切换步骤？", {
          danger: true,
          confirmText: "放弃改动",
        }))
      ) {
        return;
      }
    }
    hadExecutingForStepRef.current = null;
    kickoff.closeS07();
    editor.resetEditorConflict();
    setEditSnap(null);
    setExpanded(false);
    setExecutingExpanded(false);
    setActionError(null);
    setManualStepName(nextStepName);
  }

  async function handleSwitchViewTab(nextTab: TaskbookViewTab) {
    if (nextTab === effectiveTab) return;
    if (nextTab === "executing" && editSnap) {
      if (
        editSnap.text !== editSnap.initialText &&
        !(await confirmDialog("下轮草稿有未保存的改动，确定放弃并切去查看执行中的版本？", {
          danger: true,
          confirmText: "放弃改动",
        }))
      ) {
        return;
      }
      editor.resetEditorConflict();
      setEditSnap(null);
    }
    setViewTab(nextTab);
  }

  async function handleDiscussInMainChat() {
    if (!focusStep || !cfg || discussBusy) return;
    const targetProject = projectRoot;
    const step = focusStep;
    setDiscussBusy(true);
    setActionError(null);
    try {
      let relPath = readSnap?.relPath || fallbackDraftRelPath(step);
      const wrote = await seedTaskDraftIfEmpty(targetProject, step, cfg, {
        onResolvedRelPath: (p) => {
          if (p) relPath = p;
        },
      });
      if (!samePath(currentProjectRef.current, targetProject, IS_WINDOWS)) return;
      if (wrote) {
        await loadDraftReadState(step.name);
      }
      const prompt = discussOpeningPrompt({
        stepName: step.name,
        relPath,
        workspaceName: step.workspaceName,
        openSettings: (cfg.settings ?? []).filter((line) => isSettingPlaceholder(line)),
        projectSettings: cfg.settings ?? [],
        seeds: step.discussionSeeds,
        surface: "main-chat",
        topic: cfg.topic?.trim() || null,
      });
      onPrefillPrompt?.(prompt);
    } catch (reason) {
      if (samePath(currentProjectRef.current, targetProject, IS_WINDOWS)) {
        setActionError(`任务书草稿生成失败：${formatInvokeError(reason)}`);
      }
    } finally {
      if (samePath(currentProjectRef.current, targetProject, IS_WINDOWS)) {
        setDiscussBusy(false);
      }
    }
  }

  async function handleEnterEdit() {
    if (!focusStep || !cfg) return;
    const targetProject = projectRoot;
    const step = focusStep;
    setActionError(null);
    editor.resetEditorConflict();
    setViewTab("draft");
    try {
      const loaded = await previewTaskDraft(targetProject, step, cfg);
      if (!samePath(currentProjectRef.current, targetProject, IS_WINDOWS)) return;
      setEditSnap({
        stepName: step.name,
        initialText: loaded.text,
        text: loaded.text,
        revision: loaded.revision,
        fromTemplate: !loaded.hasBody,
        previewMode: false,
      });
    } catch (reason) {
      if (samePath(currentProjectRef.current, targetProject, IS_WINDOWS)) {
        setActionError(`打开任务书编辑器失败：${formatInvokeError(reason)}`);
      }
    }
  }

  async function handleCancelEdit() {
    if (!editSnap) return;
    if (
      editSnap.text !== editSnap.initialText &&
      !(await confirmDialog("TASK.md 有未保存的改动，确定放弃？", {
        danger: true,
        confirmText: "放弃改动",
      }))
    ) {
      return;
    }
    editor.resetEditorConflict();
    setEditSnap(null);
  }

  function handleDiscardAndLoadDisk() {
    if (!editor.conflict || !editSnap) return;
    const nextText = editor.conflict.diskText;
    const nextRev = editor.conflict.diskRevision;
    const trimmed = nextText.trim();
    const hasBody = Boolean(trimmed && !isTaskMdStub(trimmed));
    setEditSnap({
      ...editSnap,
      initialText: nextText,
      text: nextText,
      revision: nextRev,
      fromTemplate: !hasBody,
    });
    setReadSnap((prev) =>
      prev
        ? {
            ...prev,
            rawText: nextText,
            fullText: null,
            revision: nextRev,
            hasBody,
          }
        : prev,
    );
    editor.resetEditorConflict();
  }

  function applyUpdatedDraftFromBackend(stepName: string, draft: TaskDraftDto) {
    const rawText = draft.text ?? "";
    const trimmed = rawText.trim();
    const hasBody = Boolean(trimmed && !isTaskMdStub(trimmed));
    fullSeqRef.current += 1;
    setReadSnap({
      stepName,
      relPath:
        draft.relPath ||
        readSnap?.relPath ||
        fallbackDraftRelPath(
          steps.find((s) => s.name === stepName) ?? {
            name: stepName,
            workspaceName: "",
          },
        ),
      rawText,
      fullText: null,
      revision: draft.revision ?? null,
      hasBody,
    });
  }

  async function handleResolveProposal(
    proposalId: string,
    action: "adopt" | "ignore" | "withdraw",
  ) {
    if (!focusStep || proposalBusyId || undoBusy) return;
    const targetProject = projectRoot;
    const stepName = focusStep.name;
    const seq = ++mutationSeqRef.current;
    const isStale = () =>
      seq !== mutationSeqRef.current ||
      !samePath(currentProjectRef.current, targetProject, IS_WINDOWS) ||
      focusStepRef.current?.name !== stepName;

    setProposalBusyId(proposalId);
    setActionError(null);
    try {
      const res = await invoke<ResolveTaskProposalResultDto>("resolve_task_proposal", {
        projectRoot: targetProject,
        stepName,
        proposalId,
        action,
        expectedRevision: readSnap?.revision ?? null,
      });
      if (isStale()) return;
      if (res?.draft) {
        applyUpdatedDraftFromBackend(stepName, res.draft);
      }
      if (Array.isArray(res?.proposals)) {
        setProposals(res.proposals);
        setProposalsError(null);
      }
      if (res?.history && Array.isArray(res.history.entries)) {
        setHistorySnap(res.history);
      }
      if (action !== "ignore") {
        notifyTaskDraftChanged(targetProject, stepName);
      }
    } catch (reason) {
      if (!isStale()) {
        setActionError(formatInvokeError(reason));
      }
    } finally {
      if (!isStale()) {
        setProposalBusyId(null);
      }
    }
  }

  async function handleUndoDraft() {
    if (!focusStep || undoBusy || proposalBusyId) return;
    const targetProject = projectRoot;
    const stepName = focusStep.name;
    const seq = ++mutationSeqRef.current;
    const isStale = () =>
      seq !== mutationSeqRef.current ||
      !samePath(currentProjectRef.current, targetProject, IS_WINDOWS) ||
      focusStepRef.current?.name !== stepName;

    setUndoBusy(true);
    setActionError(null);
    try {
      const res = await invoke<UndoTaskDraftResultDto>("undo_task_draft", {
        projectRoot: targetProject,
        stepName,
        expectedRevision: readSnap?.revision ?? null,
      });
      if (isStale()) return;
      if (res?.draft) {
        applyUpdatedDraftFromBackend(stepName, res.draft);
      }
      if (res?.history && Array.isArray(res.history.entries)) {
        setHistorySnap(res.history);
      }
      // 撤销可能跨过某条提议的采用/撤回记录，同步刷新提议状态
      const latestProps = await invoke<TaskProposalDto[] | null>("read_task_proposals", {
        projectRoot: targetProject,
        stepName,
      }).catch(() => null);
      if (!isStale() && Array.isArray(latestProps)) {
        setProposals(latestProps);
      }
      notifyTaskDraftChanged(targetProject, stepName);
    } catch (reason) {
      if (!isStale()) {
        setActionError(formatInvokeError(reason));
      }
    } finally {
      if (!isStale()) {
        setUndoBusy(false);
      }
    }
  }

  return (
    <section
      data-right-pane-taskbook="1"
      aria-label="当前步骤任务书"
      className="space-y-2 rounded-md border border-hairline bg-inset/35 p-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <FileText size={12} className="shrink-0 text-l3" aria-hidden="true" />
          <span className="text-micro font-medium text-l2">任务书</span>
          {steps.length > 1 ? (
            <select
              aria-label="选择任务书步骤"
              value={focusStep.name}
              onChange={(e) => void handleStepSelect(e.target.value)}
              className="max-w-[10.5rem] truncate rounded border border-field bg-canvas px-1.5 py-0.5 text-micro text-l1 focus:outline-none"
            >
              {steps.map((s) => (
                <option key={s.name} value={s.name}>
                  {s.name}
                </option>
              ))}
            </select>
          ) : (
            <span className="truncate text-micro font-medium text-l1">{focusStep.name}</span>
          )}
        </div>

        {!editSnap && effectiveTab === "executing" && hasDualTabs && (
          <div className="flex flex-wrap items-center gap-1">
            <span className="rounded bg-inset px-1.5 py-0.5 text-micro text-l3">
              只读 · 工作区执行中
            </span>
            <button
              type="button"
              onClick={() => setExecutingExpanded((v) => !v)}
              className="rounded border border-field bg-canvas px-1.5 py-0.5 text-micro text-l2 hover:bg-hover hover:text-l1"
            >
              {executingExpanded ? "收起全文" : "展开全文"}
            </button>
          </div>
        )}

        {!editSnap && effectiveTab === "draft" && (
          <div className="flex flex-wrap items-center gap-1">
            {canKickoffFocusStep && (
              <button
                type="button"
                disabled={kickoff.startingIndex !== null}
                onClick={() => void kickoff.openS07Choice({ stepName: focusStep.name })}
                className="inline-flex items-center gap-1 rounded border border-cta-bd bg-cta/15 px-1.5 py-0.5 text-micro font-medium text-l1 hover:bg-cta/25 disabled:opacity-50"
              >
                <Play size={10} aria-hidden="true" />
                开工
              </button>
            )}
            {onPrefillPrompt && (
              <button
                type="button"
                disabled={discussBusy}
                onClick={() => void handleDiscussInMainChat()}
                className="inline-flex items-center gap-1 rounded border border-field bg-canvas px-1.5 py-0.5 text-micro text-l2 hover:bg-hover hover:text-l1 disabled:opacity-50"
              >
                <MessageCircle size={10} aria-hidden="true" />
                {discussBusy ? "准备中…" : "一起讨论"}
              </button>
            )}
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="rounded border border-field bg-canvas px-1.5 py-0.5 text-micro text-l2 hover:bg-hover hover:text-l1"
            >
              {expanded ? "收起全文" : "展开全文"}
            </button>
            <button
              type="button"
              onClick={() => void handleEnterEdit()}
              className="inline-flex items-center gap-1 rounded border border-field bg-canvas px-1.5 py-0.5 text-micro font-medium text-l1 hover:bg-hover"
            >
              <Pencil size={10} aria-hidden="true" />
              编辑
            </button>
            <button
              type="button"
              aria-label="刷新任务书"
              title="刷新任务书与提议状态"
              disabled={loading}
              onClick={() => void loadDraftReadState(focusStep.name)}
              className="inline-flex items-center rounded border border-field bg-canvas p-1 text-micro text-l3 hover:bg-hover hover:text-l1 disabled:opacity-50"
            >
              <RefreshCw size={10} aria-hidden="true" />
            </button>
          </div>
        )}
      </div>

      {hasDualTabs && (
        <div
          role="tablist"
          aria-label="任务书版本切换"
          data-taskbook-tabs="1"
          className="flex items-center gap-1 rounded border border-hairline bg-canvas p-0.5 text-micro"
        >
          <button
            type="button"
            role="tab"
            aria-selected={effectiveTab === "executing"}
            data-taskbook-tab="executing"
            onClick={() => void handleSwitchViewTab("executing")}
            className={`flex-1 rounded px-2 py-1 font-medium transition-colors ${
              effectiveTab === "executing"
                ? "bg-inset text-l1"
                : "text-l3 hover:bg-hover hover:text-l2"
            }`}
          >
            执行中的版本
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={effectiveTab === "draft"}
            data-taskbook-tab="draft"
            onClick={() => void handleSwitchViewTab("draft")}
            className={`flex-1 rounded px-2 py-1 font-medium transition-colors ${
              effectiveTab === "draft"
                ? "bg-inset text-l1"
                : "text-l3 hover:bg-hover hover:text-l2"
            }`}
          >
            下轮草稿
          </button>
        </div>
      )}

      {actionError && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-err-border bg-err-bg/35 px-2 py-1.5 text-micro text-err-text">
          <span className="min-w-0 flex-1 break-words">{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="shrink-0 text-micro underline"
          >
            知道了
          </button>
        </div>
      )}

      <KickoffHost controller={kickoff} compact />

      {effectiveTab === "executing" && executingTaskMd !== null ? (
        <div data-taskbook-executing-view="1" className="space-y-1.5">
          <div className="max-h-72 overflow-y-auto rounded border border-hairline bg-canvas px-2.5 py-2">
            <ChatMarkdown
              text={
                executingExpanded
                  ? executingTaskMd
                  : executingConciseView.summaryMarkdown || executingTaskMd
              }
              suppressMentionedMedia
            />
          </div>
          <p className="text-micro text-l4">
            当前工作区正在按此版本执行；切换到「下轮草稿」修改不会影响本轮已启动工作区。
          </p>
        </div>
      ) : editSnap ? (
        <div data-taskbook-editor="1" className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-micro text-l3">
              {readSnap?.relPath || fallbackDraftRelPath(focusStep)}
            </span>
            <button
              type="button"
              onClick={() =>
                setEditSnap((prev) =>
                  prev ? { ...prev, previewMode: !prev.previewMode } : prev,
                )
              }
              className="rounded border border-field bg-canvas px-1.5 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1"
            >
              {editSnap.previewMode ? "编辑" : "预览"}
            </button>
          </div>

          {editSnap.previewMode ? (
            <div className="max-h-72 overflow-auto rounded-md border border-field bg-canvas px-3 py-2">
              <ChatMarkdown text={editSnap.text} suppressMentionedMedia />
            </div>
          ) : (
            <textarea
              data-unsaved-editor={editSnap.text !== editSnap.initialText ? "true" : undefined}
              aria-label={`编辑任务书：${focusStep.name}`}
              value={editSnap.text}
              onChange={(e) =>
                setEditSnap((prev) => (prev ? { ...prev, text: e.target.value } : prev))
              }
              rows={11}
              spellCheck={false}
              className="w-full resize-y rounded-md border border-field bg-canvas p-2.5 font-mono text-xs leading-5 text-l2 outline-none focus:border-cta-bd"
            />
          )}

          {editor.conflict && (
            <TaskDraftConflictCompare
              localText={editSnap.text}
              conflict={editor.conflict}
              compareOpen={editor.compareOpen}
              busy={editor.saving}
              loadingDisk={editor.loadingDisk}
              onToggleCompare={() => void editor.toggleCompare(editSnap.stepName)}
              onOverwriteWithMine={() =>
                void editor.submitSave({
                  stepName: editSnap.stepName,
                  content: editSnap.text,
                  expectedRevision: editor.conflict?.diskRevision ?? null,
                  fromOverwrite: true,
                })
              }
              onDiscardAndLoadDisk={handleDiscardAndLoadDisk}
            />
          )}

          {editor.saveError && (
            <p role="alert" className="text-micro text-err-text">
              {editor.saveError}
            </p>
          )}

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => void handleCancelEdit()}
              className={secondaryActionClass}
            >
              取消
            </button>
            <button
              type="button"
              disabled={
                editor.saving ||
                Boolean(editor.conflict) ||
                (!editSnap.fromTemplate && editSnap.text === editSnap.initialText)
              }
              onClick={() =>
                void editor.submitSave({
                  stepName: editSnap.stepName,
                  content: editSnap.text,
                  expectedRevision: editSnap.revision,
                  fromOverwrite: false,
                })
              }
              className={primaryActionClass}
            >
              {editor.saving ? "保存中…" : "保存"}
            </button>
          </div>
        </div>
      ) : loading ? (
        <p className="text-micro text-l4">正在读取…</p>
      ) : loadError ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-err-border bg-err-bg/35 px-2 py-1.5 text-micro text-err-text">
          <span className="min-w-0 flex-1 break-words">读取失败：{loadError}</span>
          <button
            type="button"
            onClick={() => void loadDraftReadState(focusStep.name)}
            className="inline-flex shrink-0 items-center gap-1 rounded border border-err-border px-1.5 py-0.5 text-micro hover:bg-err-bg/50"
          >
            <RefreshCw size={10} aria-hidden="true" />
            重试
          </button>
        </div>
      ) : (
        <div className="space-y-2">
          {!readSnap?.hasBody && (
            <p data-taskbook-empty="1" className="text-micro text-l3">
              尚未生成，点一起讨论或编辑时生成
            </p>
          )}

          {latestHistoryEntry && (
            <TaskDraftRecentDiffStrip
              latestSource={latestHistoryEntry.source}
              addedLines={recentChanges.addedLines}
              removedLines={recentChanges.removedLines}
              canUndo={Boolean(historySnap?.canUndo)}
              undoBusy={undoBusy}
              onUndo={() => void handleUndoDraft()}
            />
          )}

          {expanded ? (
            loadingFull ? (
              <p className="text-micro text-l4">正在读取完整任务书…</p>
            ) : (
              <div
                data-taskbook-full="1"
                className="max-h-72 overflow-y-auto rounded border border-hairline bg-canvas px-2.5 py-2"
              >
                <ChatMarkdown
                  text={readSnap?.fullText ?? readSnap?.rawText ?? ""}
                  suppressMentionedMedia
                />
              </div>
            )
          ) : (
            readSnap?.hasBody && (
              <div
                data-taskbook-concise="1"
                className="max-h-52 overflow-y-auto rounded border border-hairline bg-canvas px-2.5 py-2"
              >
                <ChatMarkdown text={conciseView.summaryMarkdown} suppressMentionedMedia />
              </div>
            )
          )}

          <TaskDraftProposalsHistoryPanel
            proposals={proposals}
            proposalsError={proposalsError}
            proposalBusyId={proposalBusyId}
            historySnap={historySnap}
            historyOpen={historyOpen}
            undoBusy={undoBusy}
            onToggleHistory={() => setHistoryOpen((v) => !v)}
            onRetryProposals={() => void refreshHistoryAndProposalsOnly(focusStep.name)}
            onResolveProposal={(id, action) => void handleResolveProposal(id, action)}
            onUndo={() => void handleUndoDraft()}
          />
        </div>
      )}
    </section>
  );
}
