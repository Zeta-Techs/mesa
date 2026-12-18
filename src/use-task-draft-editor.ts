import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  isTaskDraftConflictError,
  type TaskDraftConflictState,
} from "./components/TaskDraftConflictCompare";
import { IS_WINDOWS } from "./hotkeys";
import { samePath } from "./path-utils";
import { notifyTaskDraftChanged } from "./task-draft-ops";
import type { TaskDraftDto } from "./types";

/**
 * 任务书草稿（`.ccode/drafts/<slug>.md`）保存与多窗口 CAS 冲突处理共用 Hook（T08b）：
 * - `RightPaneTaskDraftSection` 与 `TaskDraftInlineModal` 共用同一套 `submitSave`、磁盘最新版读取与 `conflict` 状态机；
 * - 普通保存携带读取时的 `expectedRevision` 走 `write_task_draft`（默认记 `manual` 快照），确认覆盖携带最新磁盘 revision 并标 `source: "override"`；
 * - 切项目或重置编辑态时自动递增请求代次，丢弃迟到响应。
 */
export function useTaskDraftEditor({
  projectRoot,
  onSaved,
}: {
  projectRoot: string;
  onSaved?: (info: {
    stepName: string;
    submittedText: string;
    saved: TaskDraftDto | null;
  }) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<TaskDraftConflictState | null>(null);
  const [compareOpen, setCompareOpen] = useState(false);
  const [loadingDisk, setLoadingDisk] = useState(false);

  const currentProjectRef = useRef(projectRoot);
  currentProjectRef.current = projectRoot;
  const prevProjectRef = useRef(projectRoot);
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const saveSeqRef = useRef(0);
  const diskSeqRef = useRef(0);
  const savingRef = useRef(false);

  const resetEditorConflict = useCallback(() => {
    saveSeqRef.current += 1;
    diskSeqRef.current += 1;
    savingRef.current = false;
    setSaving(false);
    setSaveError(null);
    setConflict(null);
    setCompareOpen(false);
    setLoadingDisk(false);
  }, []);

  useEffect(() => {
    if (!samePath(prevProjectRef.current, projectRoot, IS_WINDOWS)) {
      prevProjectRef.current = projectRoot;
      resetEditorConflict();
    }
  }, [projectRoot, resetEditorConflict]);

  const fetchLatestDiskForConflict = useCallback(
    async (stepName: string, reconflicted: boolean) => {
      const targetProject = currentProjectRef.current;
      const seq = ++diskSeqRef.current;
      const isStale = () =>
        seq !== diskSeqRef.current ||
        !samePath(currentProjectRef.current, targetProject, IS_WINDOWS);
      setLoadingDisk(true);
      try {
        const latest = await invoke<TaskDraftDto | null>("read_task_draft", {
          projectRoot: targetProject,
          stepName,
        });
        if (isStale()) return;
        setConflict({
          diskText: latest?.text ?? "",
          diskRevision: latest?.revision ?? null,
          diskExists: latest?.text != null,
          reconflicted,
        });
      } catch (reason) {
        if (!isStale()) {
          setSaveError(`读取磁盘最新版本失败：${String(reason)}`);
        }
      } finally {
        if (!isStale()) {
          setLoadingDisk(false);
        }
      }
    },
    [],
  );

  const submitSave = useCallback(
    async (input: {
      stepName: string;
      content: string;
      expectedRevision: string | null;
      fromOverwrite: boolean;
    }): Promise<boolean> => {
      if (savingRef.current) return false;
      const targetProject = currentProjectRef.current;
      const { stepName, content, expectedRevision, fromOverwrite } = input;
      const seq = ++saveSeqRef.current;
      const isStale = () =>
        seq !== saveSeqRef.current ||
        !samePath(currentProjectRef.current, targetProject, IS_WINDOWS);
      savingRef.current = true;
      setSaving(true);
      setSaveError(null);
      try {
        const payload: Record<string, unknown> = {
          projectRoot: targetProject,
          stepName,
          content,
          expectedRevision,
        };
        if (fromOverwrite) {
          payload.source = "override";
        }
        const saved = await invoke<TaskDraftDto | null>("write_task_draft", payload);
        if (isStale()) return false;
        savingRef.current = false;
        setSaving(false);
        setConflict(null);
        setCompareOpen(false);
        notifyTaskDraftChanged(targetProject, stepName);
        onSavedRef.current?.({
          stepName,
          submittedText: content,
          saved: saved ?? null,
        });
        return true;
      } catch (reason) {
        if (isStale()) return false;
        savingRef.current = false;
        setSaving(false);
        if (isTaskDraftConflictError(reason)) {
          setSaveError(null);
          if (fromOverwrite) setCompareOpen(true);
          await fetchLatestDiskForConflict(stepName, fromOverwrite);
        } else {
          setSaveError(String(reason));
        }
        return false;
      }
    },
    [fetchLatestDiskForConflict],
  );

  const toggleCompare = useCallback(
    async (stepName: string) => {
      if (!conflict) return;
      const nextOpen = !compareOpen;
      setCompareOpen(nextOpen);
      if (nextOpen) {
        await fetchLatestDiskForConflict(stepName, Boolean(conflict.reconflicted));
      }
    },
    [conflict, compareOpen, fetchLatestDiskForConflict],
  );

  return {
    saving,
    saveError,
    setSaveError,
    conflict,
    compareOpen,
    loadingDisk,
    resetEditorConflict,
    submitSave,
    toggleCompare,
  };
}
