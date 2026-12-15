import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { FileText, MessageCircle, Pencil, RefreshCw } from "lucide-react";
import { discussOpeningPrompt } from "../discuss-prompt";
import { IS_WINDOWS } from "../hotkeys";
import { samePath } from "../path-utils";
import { isSettingPlaceholder } from "../project-context";
import { isTaskMdStub } from "../step-decisions";
import {
  fallbackDraftRelPath,
  notifyTaskDraftChanged,
  pickFocusTaskDraftStep,
  previewTaskDraft,
  seedTaskDraftIfEmpty,
  subscribeTaskDraftChanged,
  summarizeTaskDraftForRead,
} from "../task-draft-ops";
import type { ProjectConfigDto, TaskDraftDto, WorkspaceDto } from "../types";
import ChatMarkdown from "./ChatMarkdown";
import { confirmDialog } from "./ConfirmDialog";
import { primaryActionClass, secondaryActionClass } from "./PageFrame";
import TaskDraftConflictCompare, {
  isTaskDraftConflictError,
  type TaskDraftConflictState,
} from "./TaskDraftConflictCompare";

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
  saving: boolean;
  error: string | null;
}

/**
 * 主对话右栏「任务与清单」内页的「任务书」阅读与编辑区块（T08a，对应 §06.B，验收 A18）：
 * - 默认定位当前焦点步骤（套完模板即 S04 邀请卡所在的 `steps[0]`，否则为第一个未开工步骤），支持按需切步查看；
 * - 草稿尚未生成时显示「尚未生成，点一起讨论或编辑时生成」，读取与展开预览全程 0 次写盘；
 * - 已有正文时默认展示简洁阅读版，可一键展开/收起完整 `TASK.md`；
 * - 点「编辑」进入内联编辑态，保存携带读取时的 `expectedRevision` 走 `write_task_draft` CAS；
 *   若另一窗口已先行修改，保留用户本地文字并弹出 `TaskDraftConflictCompare` 左右差异对照。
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

  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [readSnap, setReadSnap] = useState<ReadSnapshot | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [loadingFull, setLoadingFull] = useState(false);
  const [discussBusy, setDiscussBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [editSnap, setEditSnap] = useState<EditSnapshot | null>(null);
  const [conflict, setConflict] = useState<TaskDraftConflictState | null>(null);
  const [compareOpen, setCompareOpen] = useState(false);
  const [loadingDisk, setLoadingDisk] = useState(false);

  const currentProjectRef = useRef(projectRoot);
  currentProjectRef.current = projectRoot;
  const prevProjectRef = useRef(projectRoot);
  const editSnapRef = useRef(editSnap);
  editSnapRef.current = editSnap;
  const loadSeqRef = useRef(0);
  const fullSeqRef = useRef(0);
  const saveSeqRef = useRef(0);

  // 切换项目时立即清空旧项目编辑态与在途读写请求
  useEffect(() => {
    if (!samePath(prevProjectRef.current, projectRoot, IS_WINDOWS)) {
      prevProjectRef.current = projectRoot;
      loadSeqRef.current += 1;
      fullSeqRef.current += 1;
      saveSeqRef.current += 1;
      setManualStepName(null);
      setReadSnap(null);
      setLoadError(null);
      setActionError(null);
      setExpanded(false);
      setEditSnap(null);
      setConflict(null);
      setCompareOpen(false);
      setLoading(false);
      setLoadingFull(false);
      setDiscussBusy(false);
    }
  }, [projectRoot]);

  async function loadDraftReadState(targetStepName: string) {
    const targetProject = projectRoot;
    const seq = ++loadSeqRef.current;
    const isStale = () =>
      seq !== loadSeqRef.current ||
      !samePath(currentProjectRef.current, targetProject, IS_WINDOWS);
    setLoading(true);
    setLoadError(null);
    try {
      const cur = await invoke<TaskDraftDto | null>("read_task_draft", {
        projectRoot: targetProject,
        stepName: targetStepName,
      });
      if (isStale()) return;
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
      setLoading(false);
    } catch (reason) {
      if (isStale()) return;
      setLoadError(String(reason));
      setLoading(false);
    }
  }

  // 只读加载当前焦点步骤草稿；处于编辑态时不自动覆盖用户的本地编辑文字与原始 revision
  useEffect(() => {
    if (!active || !focusStep) return;
    if (editSnapRef.current && editSnapRef.current.stepName === focusStep.name) return;
    void loadDraftReadState(focusStep.name);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, projectRoot, focusStep?.name]);

  // 订阅同进程内主对话播种或其他编辑器保存后的轻量刷新（编辑态期间绝不冲掉本地文字或 revision）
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

  // 展开全文时按需只读拼装动态段（0 写盘）
  useEffect(() => {
    if (!active || !expanded || !focusStep || !cfg || editSnap) return;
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
        setActionError(`读取完整任务书预览失败：${String(reason)}`);
        setLoadingFull(false);
      });
  }, [active, expanded, focusStep, cfg, projectRoot, editSnap, readSnap]);

  const conciseView = useMemo(
    () => summarizeTaskDraftForRead(readSnap?.rawText ?? ""),
    [readSnap?.rawText],
  );

  if (!cfg || !focusStep) {
    return null;
  }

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
    setEditSnap(null);
    setConflict(null);
    setCompareOpen(false);
    setExpanded(false);
    setActionError(null);
    setManualStepName(nextStepName);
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
        setActionError(`任务书草稿生成失败：${String(reason)}`);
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
    setConflict(null);
    setCompareOpen(false);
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
        saving: false,
        error: null,
      });
    } catch (reason) {
      if (samePath(currentProjectRef.current, targetProject, IS_WINDOWS)) {
        setActionError(`打开任务书编辑器失败：${String(reason)}`);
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
    setEditSnap(null);
    setConflict(null);
    setCompareOpen(false);
  }

  async function fetchLatestDiskForConflict(stepName: string, reconflicted: boolean) {
    const targetProject = projectRoot;
    setLoadingDisk(true);
    try {
      const latest = await invoke<TaskDraftDto | null>("read_task_draft", {
        projectRoot: targetProject,
        stepName,
      });
      if (!samePath(currentProjectRef.current, targetProject, IS_WINDOWS)) return;
      setConflict({
        diskText: latest?.text ?? "",
        diskRevision: latest?.revision ?? null,
        diskExists: latest?.text != null,
        reconflicted,
      });
    } catch (reason) {
      if (samePath(currentProjectRef.current, targetProject, IS_WINDOWS)) {
        setEditSnap((prev) =>
          prev ? { ...prev, error: `读取磁盘最新版本失败：${String(reason)}` } : prev,
        );
      }
    } finally {
      if (samePath(currentProjectRef.current, targetProject, IS_WINDOWS)) {
        setLoadingDisk(false);
      }
    }
  }

  async function submitSave(expectedRevision: string | null, fromOverwrite: boolean) {
    if (!editSnap || editSnap.saving) return;
    const targetProject = projectRoot;
    const stepName = editSnap.stepName;
    const submitted = editSnap.text;
    const seq = ++saveSeqRef.current;
    const isStale = () =>
      seq !== saveSeqRef.current ||
      !samePath(currentProjectRef.current, targetProject, IS_WINDOWS);
    setEditSnap({ ...editSnap, saving: true, error: null });
    try {
      const saved = await invoke<TaskDraftDto>("write_task_draft", {
        projectRoot: targetProject,
        stepName,
        content: submitted,
        expectedRevision,
      });
      if (isStale()) return;
      const trimmed = submitted.trim();
      const hasBody = Boolean(trimmed && !isTaskMdStub(trimmed));
      const stepMeta = steps.find((s) => s.name === stepName) ?? {
        name: stepName,
        workspaceName: "",
      };
      setReadSnap({
        stepName,
        relPath: saved?.relPath || readSnap?.relPath || fallbackDraftRelPath(stepMeta),
        rawText: submitted,
        fullText: null,
        revision: saved?.revision ?? null,
        hasBody,
      });
      setConflict(null);
      setCompareOpen(false);
      setEditSnap(null);
      notifyTaskDraftChanged(targetProject, stepName);
    } catch (reason) {
      if (isStale()) return;
      if (isTaskDraftConflictError(reason)) {
        setEditSnap((prev) => (prev ? { ...prev, saving: false, error: null } : prev));
        if (fromOverwrite) setCompareOpen(true);
        await fetchLatestDiskForConflict(stepName, fromOverwrite);
      } else {
        setEditSnap((prev) =>
          prev ? { ...prev, saving: false, error: String(reason) } : prev,
        );
      }
    }
  }

  async function handleToggleCompare() {
    if (!conflict || !editSnap) return;
    const nextOpen = !compareOpen;
    setCompareOpen(nextOpen);
    if (nextOpen) {
      await fetchLatestDiskForConflict(editSnap.stepName, Boolean(conflict.reconflicted));
    }
  }

  function handleDiscardAndLoadDisk() {
    if (!conflict || !editSnap) return;
    const nextText = conflict.diskText;
    const nextRev = conflict.diskRevision;
    const trimmed = nextText.trim();
    const hasBody = Boolean(trimmed && !isTaskMdStub(trimmed));
    setEditSnap({
      ...editSnap,
      initialText: nextText,
      text: nextText,
      revision: nextRev,
      fromTemplate: !hasBody,
      saving: false,
      error: null,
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
    setConflict(null);
    setCompareOpen(false);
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

        {!editSnap && (
          <div className="flex flex-wrap items-center gap-1">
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
          </div>
        )}
      </div>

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

      {editSnap ? (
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

          {conflict && (
            <TaskDraftConflictCompare
              localText={editSnap.text}
              conflict={conflict}
              compareOpen={compareOpen}
              busy={editSnap.saving}
              loadingDisk={loadingDisk}
              onToggleCompare={() => void handleToggleCompare()}
              onOverwriteWithMine={() => void submitSave(conflict.diskRevision, true)}
              onDiscardAndLoadDisk={handleDiscardAndLoadDisk}
            />
          )}

          {editSnap.error && (
            <p role="alert" className="text-micro text-err-text">
              {editSnap.error}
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
                editSnap.saving ||
                Boolean(conflict) ||
                (!editSnap.fromTemplate && editSnap.text === editSnap.initialText)
              }
              onClick={() => void submitSave(editSnap.revision, false)}
              className={primaryActionClass}
            >
              {editSnap.saving ? "保存中…" : "保存"}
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
        <div className="space-y-1.5">
          {!readSnap?.hasBody && (
            <p data-taskbook-empty="1" className="text-micro text-l3">
              尚未生成，点一起讨论或编辑时生成
            </p>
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
        </div>
      )}
    </section>
  );
}
