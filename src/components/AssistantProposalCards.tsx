import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { FilePenLine, UserPlus } from "lucide-react";
import { compactFieldClass, ghostActionClass, primaryActionClass } from "./PageFrame";
import { expertRoleLabel, type ExpertDto } from "../experts";
import type { AssistantAction, ProposedDraftApplyDto, ProposedExpertDto } from "../project-assistant";
import type { ProjectConfigReadDto } from "../types";
import { toast } from "../toast";
import Select from "./Select";

/**
 * 项目助手 MCP 起草、等你点了才落盘的两张卡（P4 propose_expert / P5 apply_draft）：
 * 助手只出卡，不改盘；「添加到项目」走 experts_save，「应用」走各自已有的写入口。
 */

/** 起草的专家：点「添加到项目」才写 `.ccode/experts/<id>.md` */
export function ExpertProposalCard({
  proposal,
  projectPath,
}: {
  proposal: ProposedExpertDto;
  projectPath: string | null;
}) {
  const [state, setState] = useState<"idle" | "busy" | "done">("idle");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!projectPath) return;
    let stale = false;
    invoke<ExpertDto[]>("experts_list", { projectRoot: projectPath })
      .then((list) => {
        if (!stale && list.some((e) => e.id === proposal.id)) setState("done");
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [projectPath, proposal.id]);

  async function add() {
    if (!projectPath) return;
    setState("busy");
    setError(null);
    try {
      const draft: ExpertDto = {
        id: proposal.id,
        name: proposal.name,
        role: proposal.role,
        permission: proposal.role === "specialist" ? "work" : "discuss",
        summary: proposal.summary,
        boundary: proposal.boundary ?? "",
        deliver: proposal.deliver ?? "",
        scopeDirs: [],
        instructions: proposal.instructions,
      };
      await invoke("experts_save", { projectRoot: projectPath, draft });
      setState("done");
      toast(`已请「${proposal.name}」进项目，可在成员页给它绑定连接`, "success");
    } catch (reason) {
      setError(String(reason));
      setState("idle");
    }
  }

  return (
    <section className="mt-3 rounded-xl border border-hairline p-3" aria-label="起草的专家">
      <div className="mb-1.5 flex items-center gap-2 text-xs text-l3">
        <UserPlus size={13} strokeWidth={1.8} aria-hidden="true" />
        <span className="font-medium text-l2">{proposal.name}</span>
        <span className="rounded-full bg-inset px-2 py-0.5 text-micro text-l3">{expertRoleLabel(proposal.role)}</span>
      </div>
      {proposal.summary && <p className="text-sm leading-6 text-l1">{proposal.summary}</p>}
      {proposal.boundary && <p className="mt-1 text-xs text-l3">边界：{proposal.boundary}</p>}
      {proposal.deliver && <p className="mt-0.5 text-xs text-l3">交付：{proposal.deliver}</p>}
      <details className="mt-1.5 text-xs text-l3">
        <summary className="cursor-pointer select-none">做法说明</summary>
        <p className="mt-1 whitespace-pre-wrap break-words text-l2">{proposal.instructions}</p>
      </details>
      {error && <p className="mt-2 break-words text-xs text-err-text">没请进来：{error}</p>}
      <div className="mt-2 flex items-center gap-2">
        {state === "done" ? (
          <span className="text-xs text-ok-text">已在项目里（成员页可绑定连接或移除）</span>
        ) : (
          <button type="button" className={primaryActionClass} disabled={state === "busy" || !projectPath} onClick={() => void add()}>
            添加到项目
          </button>
        )}
      </div>
    </section>
  );
}

const DRAFT_KIND_LABEL: Record<string, string> = {
  task_md: "任务书草稿",
  brief_rule: "这一步的长期要求",
  schedule: "定时任务",
  delegation: "负责人授权清单",
};

/**
 * 管理类改动卡：
 * - 任务书草稿：追加进所选步骤的草稿（append_step_draft，不覆盖原文）；
 * - 长期要求：写进所选步骤任务书的「本步补充要求」（reviewer_remember_rule，与「记住你的口径」同一入口）；
 * - 定时任务 / 授权清单：结构化设置只在各自页面里改，这里复制草稿并带你过去，不替你改。
 */
export function DraftApplyCard({
  draft,
  projectPath,
  onAction,
}: {
  draft: ProposedDraftApplyDto;
  projectPath: string | null;
  onAction: (action: AssistantAction) => void;
}) {
  const needsStep = draft.targetKind === "task_md" || draft.targetKind === "brief_rule";
  const [stepNames, setStepNames] = useState<string[]>([]);
  const [stepIndex, setStepIndex] = useState<number>(draft.step ? draft.step - 1 : -1);
  const [state, setState] = useState<"idle" | "busy" | "done">("idle");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!needsStep || !projectPath) return;
    let stale = false;
    invoke<ProjectConfigReadDto>("read_project_config", { path: projectPath })
      .then((read) => {
        if (stale) return;
        const names = read.config.steps.map((s) => s.name);
        setStepNames(names);
        // 没指定第几步时，按草稿路径里出现的工作区名猜一个（猜不到就让人选）
        if (!draft.step && draft.targetPath) {
          const hit = read.config.steps.findIndex(
            (s) => !!s.workspaceName && draft.targetPath!.includes(s.workspaceName),
          );
          if (hit >= 0) setStepIndex(hit);
        }
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [needsStep, projectPath, draft.step, draft.targetPath]);

  async function apply() {
    if (!projectPath) return;
    if (needsStep && !stepNames[stepIndex]) {
      setError("先选落到哪一步");
      return;
    }
    setState("busy");
    setError(null);
    try {
      if (draft.targetKind === "task_md") {
        await invoke("append_step_draft", {
          projectRoot: projectPath,
          stepName: stepNames[stepIndex],
          heading: draft.title,
          content: draft.content,
        });
        toast(`已追加进「${stepNames[stepIndex]}」的任务书草稿`, "success");
      } else if (draft.targetKind === "brief_rule") {
        await invoke("reviewer_remember_rule", {
          projectRoot: projectPath,
          stepName: stepNames[stepIndex],
          ruleText: draft.content,
          alsoPackId: null,
        });
        toast(`已记成「${stepNames[stepIndex]}」的长期要求`, "success");
      }
      setState("done");
    } catch (reason) {
      setError(String(reason));
      setState("idle");
    }
  }

  function goSettings() {
    void navigator.clipboard.writeText(draft.content).catch(() => {});
    if (draft.targetKind === "schedule") {
      onAction({ kind: "project", step: null, text: "schedule", label: "去定时任务" });
    } else {
      onAction({ kind: "agents", step: null, text: "", label: "去改授权清单" });
    }
    toast("草稿已复制，按它在页面里改", "info");
  }

  return (
    <section className="mt-3 rounded-xl border border-hairline p-3" aria-label="改动草稿">
      <div className="mb-1.5 flex items-center gap-2 text-xs text-l3">
        <FilePenLine size={13} strokeWidth={1.8} aria-hidden="true" />
        <span className="font-medium text-l2">{draft.title}</span>
        <span className="text-l4">· {DRAFT_KIND_LABEL[draft.targetKind] ?? draft.targetKind}</span>
      </div>
      {draft.summary && <p className="text-sm leading-6 text-l1">{draft.summary}</p>}
      <pre className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-inset p-2 text-xs text-l2">
        {draft.content}
      </pre>
      {error && <p className="mt-2 break-words text-xs text-err-text">没写上：{error}</p>}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {state === "done" ? (
          <span className="text-xs text-ok-text">已应用</span>
        ) : needsStep ? (
          <>
            <Select
              className={`${compactFieldClass} max-w-56`}
              value={stepIndex}
              aria-label="落到哪一步"
              onChange={(e) => setStepIndex(Number(e.target.value))}
            >
              <option value={-1}>选一步…</option>
              {stepNames.map((name, i) => (
                <option key={name} value={i}>
                  第 {i + 1} 步 · {name}
                </option>
              ))}
            </Select>
            <button
              type="button"
              className={primaryActionClass}
              disabled={state === "busy" || !projectPath || stepIndex < 0}
              onClick={() => void apply()}
            >
              应用
            </button>
          </>
        ) : (
          <button type="button" className={ghostActionClass} onClick={goSettings}>
            {draft.targetKind === "schedule" ? "复制草稿，去定时任务页" : "复制草稿，去成员页改授权清单"}
          </button>
        )}
      </div>
    </section>
  );
}
