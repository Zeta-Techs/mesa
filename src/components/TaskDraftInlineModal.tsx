import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { marked } from "marked";
import { sanitizeDocumentHtml } from "../document-html";
import { renderMathInto } from "../md-math";
import { notifyTaskDraftChanged } from "../task-draft-ops";
import type { TaskDraftDto } from "../types";
import { confirmDialog } from "./ConfirmDialog";
import { primaryActionClass, secondaryActionClass } from "./PageFrame";
import TaskDraftConflictCompare, {
  isTaskDraftConflictError,
  type TaskDraftConflictState,
} from "./TaskDraftConflictCompare";

export interface TaskDraftInlineModalProps {
  open: boolean;
  projectPath: string;
  stepName: string;
  /** 只读预览模式（主对话 S04「预览任务书」使用：只渲染 Markdown，无保存与写盘副作用） */
  readOnly?: boolean;
  runStatus?: "pending" | "active" | "review" | "done";
  draftHasBody?: boolean;
  onLoadTaskMd?: () => Promise<{ text: string; revision: string | null }>;
  onDraftChanged?: () => void;
  onOpenInTerminal?: () => void;
  onClose: () => void;
}

/**
 * 步骤任务书（TASK.md）原地预览与编辑弹层（自 `StepFlow.tsx` 外抽，主对话 S04 只读预览与项目页内联编辑共用）：
 * - `readOnly=true` 时仅渲染组装后的 TASK.md Markdown，关闭后零落盘（A17）；
 * - 编辑态保存携带读取时的 `expectedRevision` 走 `write_task_draft` CAS；若遇另一窗口并发改写，
 *   保留本地文字并接入 `TaskDraftConflictCompare` 左右差异对照（A18）。
 */
export default function TaskDraftInlineModal({
  open,
  projectPath,
  stepName,
  readOnly = false,
  runStatus = "pending",
  draftHasBody = false,
  onLoadTaskMd,
  onDraftChanged,
  onOpenInTerminal,
  onClose,
}: TaskDraftInlineModalProps) {
  const [previewMode, setPreviewMode] = useState(readOnly);
  const [loading, setLoading] = useState(false);
  const [draftEdit, setDraftEdit] = useState<{
    origin: string;
    text: string;
    revision: string | null;
    fromTemplate: boolean;
    saving: boolean;
    error: string | null;
  } | null>(null);
  const [conflict, setConflict] = useState<TaskDraftConflictState | null>(null);
  const [compareOpen, setCompareOpen] = useState(false);
  const [loadingDisk, setLoadingDisk] = useState(false);
  const loadSeqRef = useRef(0);

  async function loadContent() {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setConflict(null);
    setCompareOpen(false);
    setDraftEdit({
      origin: "",
      text: "",
      revision: null,
      fromTemplate: false,
      saving: false,
      error: null,
    });
    try {
      if (onLoadTaskMd) {
        const loaded = await onLoadTaskMd();
        if (loadSeqRef.current !== seq) return;
        setDraftEdit({
          origin: loaded.text,
          text: loaded.text,
          revision: loaded.revision,
          fromTemplate: !draftHasBody,
          saving: false,
          error: null,
        });
        setLoading(false);
        return;
      }
      const cur = await invoke<TaskDraftDto | null>("read_task_draft", {
        projectRoot: projectPath,
        stepName,
      });
      if (loadSeqRef.current !== seq) return;
      const text = cur?.text ?? "";
      setDraftEdit({
        origin: text,
        text,
        revision: cur?.revision ?? null,
        fromTemplate: !text.trim(),
        saving: false,
        error: null,
      });
      setLoading(false);
    } catch (reason) {
      if (loadSeqRef.current !== seq) return;
      setDraftEdit({
        origin: "",
        text: "",
        revision: null,
        fromTemplate: false,
        saving: false,
        error: String(reason),
      });
      setLoading(false);
    }
  }

  useEffect(() => {
    if (!open) {
      loadSeqRef.current += 1;
      setDraftEdit(null);
      setConflict(null);
      setCompareOpen(false);
      setLoading(false);
      return;
    }
    setPreviewMode(readOnly);
    void loadContent();
    return () => {
      loadSeqRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, projectPath, stepName, readOnly]);

  const showMarkdown = readOnly || previewMode;
  const draftHtml = useMemo(
    () =>
      showMarkdown && draftEdit?.text
        ? sanitizeDocumentHtml(
            marked.parse(draftEdit.text, {
              gfm: true,
              breaks: false,
              async: false,
            }) as string,
          )
        : "",
    [showMarkdown, draftEdit?.text],
  );

  const draftHtmlRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (draftHtmlRef.current && draftHtml) void renderMathInto(draftHtmlRef.current);
  }, [draftHtml]);

  async function fetchLatestDiskForConflict(reconflicted: boolean) {
    setLoadingDisk(true);
    try {
      const latest = await invoke<TaskDraftDto | null>("read_task_draft", {
        projectRoot: projectPath,
        stepName,
      });
      setConflict({
        diskText: latest?.text ?? "",
        diskRevision: latest?.revision ?? null,
        diskExists: latest?.text != null,
        reconflicted,
      });
    } catch (reason) {
      setDraftEdit((s) => (s ? { ...s, error: `读取磁盘最新版本失败：${String(reason)}` } : s));
    } finally {
      setLoadingDisk(false);
    }
  }

  async function submitSave(expectedRevision: string | null, fromOverwrite: boolean) {
    if (readOnly || !draftEdit || draftEdit.saving) return;
    const submitted = draftEdit.text;
    setDraftEdit({ ...draftEdit, saving: true, error: null });
    try {
      const saved = await invoke<{ relPath: string; revision: string | null }>("write_task_draft", {
        projectRoot: projectPath,
        stepName,
        content: submitted,
        expectedRevision,
      });
      setConflict(null);
      setCompareOpen(false);
      notifyTaskDraftChanged(projectPath, stepName);
      onDraftChanged?.();
      setDraftEdit((s) => {
        if (!s) return s;
        if (s.text !== submitted) {
          return {
            ...s,
            origin: submitted,
            revision: saved?.revision ?? null,
            saving: false,
            error: null,
          };
        }
        return s;
      });
      // 提交期间未继续敲字则保存完关闭弹层
      if (draftEdit.text === submitted) {
        onClose();
      }
    } catch (reason) {
      if (isTaskDraftConflictError(reason)) {
        setDraftEdit((s) => (s ? { ...s, saving: false, error: null } : s));
        if (fromOverwrite) setCompareOpen(true);
        await fetchLatestDiskForConflict(fromOverwrite);
      } else {
        setDraftEdit((s) => (s ? { ...s, saving: false, error: String(reason) } : s));
      }
    }
  }

  async function handleToggleCompare() {
    if (!conflict) return;
    const nextOpen = !compareOpen;
    setCompareOpen(nextOpen);
    if (nextOpen) {
      await fetchLatestDiskForConflict(Boolean(conflict.reconflicted));
    }
  }

  function handleDiscardAndLoadDisk() {
    if (!conflict) return;
    const nextText = conflict.diskText;
    const nextRev = conflict.diskRevision;
    setDraftEdit((s) =>
      s
        ? {
            ...s,
            origin: nextText,
            text: nextText,
            revision: nextRev,
            fromTemplate: !nextText.trim(),
            saving: false,
            error: null,
          }
        : s,
    );
    setConflict(null);
    setCompareOpen(false);
  }

  async function requestClose() {
    if (!readOnly && draftEdit && draftEdit.text !== draftEdit.origin) {
      if (
        !(await confirmDialog("TASK.md 有未保存的改动，确定放弃？", {
          danger: true,
          confirmText: "放弃改动",
        }))
      ) {
        return;
      }
    }
    onClose();
  }

  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        if (e.defaultPrevented) return;
        e.preventDefault();
        void requestClose();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, readOnly, draftEdit?.text, draftEdit?.origin]);

  if (!open || !draftEdit) return null;

  return (
    <div
      data-task-draft-modal={readOnly ? "preview" : "edit"}
      className="ccode-fade fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={() => void requestClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={readOnly ? `预览任务书：${stepName}` : `TASK.md：${stepName}`}
        className="ccode-float-surface flex h-[74vh] w-full max-w-2xl flex-col rounded-md border border-field p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex shrink-0 items-baseline gap-2">
          <h2 className="shrink-0 text-base font-semibold text-l1">
            {readOnly ? `预览任务书：${stepName}` : `TASK.md：${stepName}`}
          </h2>
          {readOnly ? (
            <span className="ml-auto rounded-full bg-inset px-2 py-0.5 text-micro text-l3">
              只读预览 · 不写文件
            </span>
          ) : (
            <button
              type="button"
              onClick={() => setPreviewMode((v) => !v)}
              title={previewMode ? "回到编辑" : "看渲染后的排版（长文档好读）"}
              className="ml-auto shrink-0 self-center rounded-sm border border-field px-1.5 py-0.5 text-xs text-l3 hover:bg-hover hover:text-l1"
            >
              {previewMode ? "编辑" : "预览"}
            </button>
          )}
        </div>

        {loading ? (
          <div className="flex min-h-0 flex-1 items-center justify-center rounded-md border border-field bg-canvas text-xs text-l3">
            正在读取…
          </div>
        ) : readOnly && draftEdit.error ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 rounded-md border border-err-border bg-err-bg/30 p-4 text-xs text-err-text">
            <p>读取任务书预览失败：{draftEdit.error}</p>
            <button
              type="button"
              onClick={() => void loadContent()}
              className={secondaryActionClass}
            >
              重试
            </button>
          </div>
        ) : showMarkdown ? (
          <div className="min-h-0 flex-1 overflow-auto rounded-md border border-field bg-canvas">
            <div
              ref={draftHtmlRef}
              className="md-body px-4 py-3"
              dangerouslySetInnerHTML={{ __html: draftHtml }}
            />
          </div>
        ) : (
          <textarea
            value={draftEdit.text}
            onChange={(e) =>
              setDraftEdit((s) => (s ? { ...s, text: e.target.value } : s))
            }
            spellCheck={false}
            className="min-h-0 flex-1 resize-none rounded-md border border-field bg-canvas p-3 font-mono text-xs leading-5 text-l2 outline-none focus:border-cta-bd"
          />
        )}

        {!readOnly && conflict && (
          <TaskDraftConflictCompare
            localText={draftEdit.text}
            conflict={conflict}
            compareOpen={compareOpen}
            busy={draftEdit.saving}
            loadingDisk={loadingDisk}
            onToggleCompare={() => void handleToggleCompare()}
            onOverwriteWithMine={() => void submitSave(conflict.diskRevision, true)}
            onDiscardAndLoadDisk={handleDiscardAndLoadDisk}
          />
        )}

        <p className="mt-2 shrink-0 text-micro text-l4">
          {readOnly
            ? "以上为按当前课题设定组装的任务书预览（关闭不会在磁盘生成草稿文件；点击「一起讨论」时才初始化草稿）。"
            : runStatus !== "pending"
              ? "注意：这一步已开工，此处保存只更新下次重开用的任务书草稿，正在运行的工作区看不到；要让当前这一轮 AI 调整做法，请点「回到对话」或评审里的「退回修改」。"
              : draftEdit.fromTemplate
                ? "当前是模板默认拼装，还没改过；保存后开工就以这份为准。"
                : "开工时这份内容将落成工作区的 TASK.md（项目规则、文献来源、项目知识等动态小节会自动同步）。"}
        </p>

        <div className="mt-3 flex shrink-0 items-center gap-2">
          {!readOnly && !draftEdit.fromTemplate && onOpenInTerminal && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenInTerminal();
              }}
              title="改用终端页打开（要看改动对比或用编辑器时）"
              className="rounded-sm px-2 py-1.5 text-micro text-l4 hover:bg-hover hover:text-l2"
            >
              在终端里打开
            </button>
          )}
          {!readOnly && draftEdit.error && (
            <span className="min-w-0 flex-1 truncate text-micro text-err-text">
              {draftEdit.error}
            </span>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-2">
            {readOnly ? (
              <button
                type="button"
                onClick={onClose}
                className={primaryActionClass}
              >
                关闭
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => void requestClose()}
                  className={secondaryActionClass}
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={
                    draftEdit.saving ||
                    Boolean(conflict) ||
                    draftEdit.text === draftEdit.origin
                  }
                  onClick={() => void submitSave(draftEdit.revision, false)}
                  title={
                    conflict
                      ? "请先通过上方「对照」选择覆盖或载入磁盘版"
                      : draftEdit.text === draftEdit.origin
                        ? "没有改动"
                        : "保存为开工用的 TASK.md 内容"
                  }
                  className={primaryActionClass}
                >
                  {draftEdit.saving ? "保存中…" : "保存"}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
