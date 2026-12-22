import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { BookmarkPlus } from "lucide-react";
import {
  compactFieldClass,
  ghostActionClass,
  primaryActionClass,
  secondaryActionClass,
} from "./PageFrame";
import type { ProjectMemoryDocumentDto } from "../types";
import {
  affectedArtifactsText,
  type MemoryCandidateDto,
  type MemoryCandidateResolutionResultDto,
} from "../project-memory-lifecycle";
import { addProjectKnowledge } from "../assistant-desk";

/**
 * 项目助手 / 对话起草的「记进项目知识」（R10 对齐《Mesa-Next》§04 最小交互）：
 * - 支持选择范围「本项目 / 仅这轮」；
 * - 支持「记进项目知识」「改成项目规则」「暂不保存」；
 * - 若检测到与现有项目规则或有效知识冲突，并排展示旧决定与新提议，由人明确选择「从下轮替换」「仅本轮例外」或「保留原决定」。
 */
export default function RememberCard({
  text,
  source,
  sourceVersion,
  projectPath,
  onSaved,
  onTurnOnly,
}: {
  text: string;
  source?: string;
  sourceVersion?: string | null;
  projectPath: string | null;
  onSaved?: () => void;
  onTurnOnly?: (text: string) => void;
}) {
  const [draft, setDraft] = useState(text);
  const [editing, setEditing] = useState(false);
  const [scope, setScope] = useState<"project" | "turn_only">("project");
  const [state, setState] = useState<"idle" | "busy" | "conflict" | "done" | "dismissed">("idle");
  const [doneLabel, setDoneLabel] = useState("已记进项目知识「已定 / 不做」");
  const [pendingCandidate, setPendingCandidate] = useState<MemoryCandidateDto | null>(null);
  const [revision, setRevision] = useState<string>("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!projectPath) return;
    let stale = false;
    invoke<ProjectMemoryDocumentDto>("project_memory_read", { path: projectPath })
      .then((doc) => {
        if (stale) return;
        setRevision(doc.revision);
        if (doc.entries.some((e) => e.meta.state === "active" && e.text.trim() === text.trim())) {
          setState("done");
        }
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [projectPath, text]);

  async function submitDecision(mode: "memory" | "rule") {
    const line = draft.trim();
    if (!line || !projectPath) return;
    if (scope === "turn_only" && mode === "memory") {
      if (!onTurnOnly) {
        setError("当前位置没有可接收本轮例外的活跃项目对话，请回到项目对话或选择「本项目」");
        return;
      }
      onTurnOnly(line);
      setDoneLabel("已设为仅本轮使用（未写入长期项目记忆）");
      setState("done");
      setEditing(false);
      return;
    }
    setState("busy");
    setError(null);
    try {
      let cand: MemoryCandidateDto | null = null;
      try {
        cand = await invoke<MemoryCandidateDto>("project_memory_propose", {
          input: {
            path: projectPath,
            text: line,
            goalName: "已定",
            scope,
            sourceLabel: source || "当前对话",
            sourceVersion: sourceVersion ?? null,
          },
        });
      } catch {
        cand = null;
      }

      if (cand) {
        const doc = await invoke<ProjectMemoryDocumentDto>("project_memory_read", {
          path: projectPath,
        });
        setRevision(doc.revision);
        if (cand.conflict && mode === "memory") {
          setPendingCandidate(cand);
          setState("conflict");
          return;
        }
        await invoke<MemoryCandidateResolutionResultDto>("project_memory_resolve_candidate", {
          input: {
            path: projectPath,
            candidateId: cand.id,
            resolution: mode === "rule" ? "convert_to_rule" : "confirm_memory",
            expectedRevision: doc.revision,
            editedText: line,
            reason: source ? `依据：${source}` : "对话卡片人工确认",
          },
        });
        setDoneLabel(
          mode === "rule"
            ? "已改成项目规则（.ccode/project.toml，未在记忆重复存两份）"
            : "已记进项目知识「已定 / 不做」",
        );
        setState("done");
        setEditing(false);
        onSaved?.();
        return;
      }

      await addProjectKnowledge(projectPath, line);
      setDoneLabel("已记进项目知识「已定 / 不做」");
      setState("done");
      setEditing(false);
      onSaved?.();
    } catch (reason) {
      setError(String(reason));
      setState("idle");
    }
  }

  async function resolveConflict(
    resolution: "replace_next_turn" | "this_turn_only" | "keep_existing",
  ) {
    if (!projectPath || !pendingCandidate) return;
    setState("busy");
    setError(null);
    try {
      const doc = await invoke<ProjectMemoryDocumentDto>("project_memory_read", {
        path: projectPath,
      });
      const res = await invoke<MemoryCandidateResolutionResultDto>(
        "project_memory_resolve_candidate",
        {
          input: {
            path: projectPath,
            candidateId: pendingCandidate.id,
            resolution,
            expectedRevision: doc.revision || revision,
            editedText: draft.trim(),
            reason: source ? `冲突裁决（${source}）` : "对话冲突人工裁决",
          },
        },
      );
      if (resolution === "this_turn_only") {
        if (!onTurnOnly) {
          setError("当前位置没有可接收本轮例外的活跃项目对话，请回到项目对话后再试");
          setState("conflict");
          return;
        }
        if (res.turnOnlyText) onTurnOnly(res.turnOnlyText);
        setDoneLabel("已设为仅本轮例外（保留原长期决定）");
      } else if (resolution === "keep_existing") {
        setDoneLabel("已保留原决定");
      } else {
        setDoneLabel("已从下一轮起替换旧决定（运行中已冻结任务不受影响）");
        onSaved?.();
      }
      setPendingCandidate(null);
      setState("done");
      setEditing(false);
    } catch (reason) {
      setError(String(reason));
      setState("conflict");
    }
  }

  if (state === "dismissed") {
    return (
      <section className="mt-3 rounded-xl border border-hairline px-3 py-2 text-xs text-l4" aria-label="记进项目知识">
        暂未保存该条建议（仅保留在当前对话上下文）。
      </section>
    );
  }

  return (
    <section className="mt-3 rounded-xl border border-hairline p-3" aria-label="记进项目知识">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-xs text-l3">
        <div className="flex items-center gap-2">
          <BookmarkPlus size={13} strokeWidth={1.8} aria-hidden="true" />
          <span className="font-medium text-l2">记下这个决定？</span>
          <span className="truncate text-l4">· 来源：{source || "当前对话"}</span>
        </div>
        {state !== "done" && (
          <div className="flex items-center gap-3 text-micro text-l3" role="radiogroup" aria-label="生效范围">
            <label className="inline-flex cursor-pointer items-center gap-1">
              <input
                type="radio"
                name={`remember-scope-${text.slice(0, 12)}`}
                checked={scope === "project"}
                onChange={() => setScope("project")}
                className="accent-cta"
              />
              <span>本项目</span>
            </label>
            <label className="inline-flex cursor-pointer items-center gap-1">
              <input
                type="radio"
                name={`remember-scope-${text.slice(0, 12)}`}
                checked={scope === "turn_only"}
                onChange={() => setScope("turn_only")}
                className="accent-cta"
              />
              <span>仅这轮</span>
            </label>
          </div>
        )}
      </div>
      {editing && state !== "done" ? (
        <textarea
          className={`${compactFieldClass} min-h-12 w-full resize-y py-1.5`}
          value={draft}
          maxLength={300}
          onChange={(e) => setDraft(e.target.value)}
        />
      ) : (
        <p className="whitespace-pre-wrap break-words text-sm leading-6 text-l1">{draft}</p>
      )}

      {state === "conflict" && pendingCandidate?.conflict && (
        <div className="mt-2 grid grid-cols-1 gap-2 rounded-lg ccode-well p-2 text-xs sm:grid-cols-2">
          <div>
            <p className="text-micro font-medium text-l3">
              现有决定 · {pendingCandidate.conflict.existingSource}
            </p>
            <p className="mt-0.5 whitespace-pre-wrap text-l2">
              {pendingCandidate.conflict.existingText}
            </p>
          </div>
          <div>
            <p className="text-micro font-medium text-warn-text">新提议</p>
            <p className="mt-0.5 whitespace-pre-wrap text-l1">{draft}</p>
          </div>
        </div>
      )}

      {(pendingCandidate?.affectedArtifacts?.length ?? 0) > 0 && state !== "done" && (
        <p className="mt-1.5 text-micro text-l3">
          影响：旧稿 {affectedArtifactsText(pendingCandidate!.affectedArtifacts!, pendingCandidate!.affectedArtifactsTruncated)} 需人工复核（不会自动改写）
        </p>
      )}

      {error && <p className="mt-2 break-words text-xs text-err-text">没记上：{error}</p>}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {state === "done" ? (
          <span className="text-xs text-ok-text">{doneLabel}</span>
        ) : state === "conflict" ? (
          <>
            <button
              type="button"
              className={primaryActionClass}
              onClick={() => void resolveConflict("replace_next_turn")}
            >
              从下轮替换
            </button>
            <button
              type="button"
              className={secondaryActionClass}
              onClick={() => void resolveConflict("this_turn_only")}
            >
              仅本轮例外
            </button>
            <button
              type="button"
              className={ghostActionClass}
              onClick={() => void resolveConflict("keep_existing")}
            >
              保留原决定
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className={primaryActionClass}
              disabled={state === "busy" || !draft.trim()}
              onClick={() => void submitDecision("memory")}
            >
              {state === "busy" ? "记下中…" : "记进项目知识"}
            </button>
            {scope === "project" && (
              <button
                type="button"
                className={secondaryActionClass}
                disabled={state === "busy" || !draft.trim()}
                onClick={() => void submitDecision("rule")}
              >
                改成项目规则
              </button>
            )}
            <button
              type="button"
              className={ghostActionClass}
              disabled={state === "busy"}
              onClick={() => setEditing((v) => !v)}
            >
              {editing ? "改好了" : "改一改"}
            </button>
            <button
              type="button"
              className={ghostActionClass}
              disabled={state === "busy"}
              onClick={() => setState("dismissed")}
            >
              暂不保存
            </button>
          </>
        )}
      </div>
    </section>
  );
}
