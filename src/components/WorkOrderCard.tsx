import { useCallback, useEffect, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { usePolling } from "../polling";
import { GitBranch, Send, X } from "lucide-react";
import { compactFieldClass, FoldMark, ghostActionClass, primaryActionClass, secondaryActionClass } from "./PageFrame";
import { dispatchStatus, type DispatchRecord, type DispatchTone } from "../assistant-dispatch";
import { relTime } from "../rel-time";
import { useAppStore } from "../store";
import SavePackModal from "./SavePackModal";
import OrderScheduleRow from "./OrderScheduleRow";
import { BUILTIN_TASKS, builtinTaskMethod, findBuiltinTask } from "../builtin-tasks";
import { suggestPackParams, workOrderScheduleIntent, workOrderToStep } from "../work-order-pack";
import { parseOrderPaths, workOrderGoalText, type WorkOrder } from "../project-assistant";
import { branchNameProblem, suggestOrderBranch } from "../coding-team";
import { toast } from "../toast";
import type { SkillDto, TaskPackDto } from "../types";

/** 可省的几栏（派活单 v2）：看的时候没写就不显示，改的时候都给框 */
const TEXT_FIELDS: { key: "deliver" | "done" | "assumptions" | "mustAsk"; label: string }[] = [
  { key: "deliver", label: "交付物" },
  { key: "done", label: "怎样算做完" },
  { key: "assumptions", label: "先定下的假设" },
  { key: "mustAsk", label: "做的时候要停下来问的" },
];

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <p className="whitespace-pre-wrap break-words text-l2">
      <span className="text-l3">{label}：</span>
      {children}
    </p>
  );
}

const TONE_CLASS: Record<DispatchTone, string> = {
  wait: "text-warn-text",
  live: "text-ok-text",
  done: "text-cta",
  fail: "text-err-text",
  idle: "text-l3",
};

/**
 * 项目助手起草的派活单（2026-11-04 用户拍板「它起草、你点一下就派」）：看清交给谁、要做什么、怎样算做完，
 * 能就地改一改，点「派出去」才开工。派过的记在问答记录那一轮上（不再派第二次），卡片每 10 秒看一次进度：
 * 还没送到（对方停在等确认 / 对话关了）/ 在做 / 做完等评审 / 做完等验收 / 已保存进项目。项目助手自己不碰文件。
 * 编程项目的「新目标」是开工单（2026-12-03 用户「都按推荐定」②）：卡片上多一栏能改的新分支名，点「开分支开工」从基准开分支、
 * 在新工作树里开对话；派过以后露出看改动 / 合并到基准 / 开 PR / 接着做，合并和开 PR 交给编程页原来的确认与冲突处理。
 */
export default function WorkOrderCard({
  order,
  record,
  projectPath,
  workMode,
  steps,
  onDispatch,
  onReviewGoal,
  onReviewStep,
  onPreread,
  onResumeGoal,
  onAskWhy,
  onCodingLane,
}: {
  order: WorkOrder;
  /** 派过了的记录；没派为 null */
  record: DispatchRecord | null;
  projectPath: string | null;
  workMode?: string | null;
  steps?: readonly { name: string }[];
  onDispatch: (order: WorkOrder) => Promise<void>;
  onReviewGoal?: (taskId: string) => void;
  onReviewStep?: (step: number) => void;
  onPreread?: (record: DispatchRecord) => void;
  onResumeGoal?: (taskId: string) => void;
  onAskWhy?: (record: DispatchRecord) => void;
  /** 编程开工单派出去以后：看改动 / 合并到基准 / 开 PR / 接着做（回到那条分支的对话） */
  onCodingLane?: (record: DispatchRecord, action: "changes" | "merge" | "pr" | "continue") => void;
}) {
  const [draft, setDraft] = useState<WorkOrder>(order);
  // 依据材料按一行一个改，存回时同一套规则拆（绝对路径、.. 一律去掉）
  const [inputsText, setInputsText] = useState((order.inputs ?? []).join("\n"));
  const [editing, setEditing] = useState(false);
  const [moreEditOpen, setMoreEditOpen] = useState(false);
  // 默认只露标题、要做的前三行和一行「还有哪几栏」，点开看全部（2026-11-08：一条回答里卡片太长，主次看不出）
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<{ text: string; tone: DispatchTone; phase?: string; terminal?: boolean } | null>(null);
  const [savingPack, setSavingPack] = useState(false);
  const [missingPaths, setMissingPaths] = useState<Set<string>>(new Set());
  const [availableSkills, setAvailableSkills] = useState<string[] | null>(null);
  const [availablePacks, setAvailablePacks] = useState<string[] | null>(null);
  // 编程开工单的新分支名：项目助手建议的，或按标题起一个；人能改
  const [branchText, setBranchText] = useState(() => suggestOrderBranch(order));
  const shown = record ? { ...draft, title: record.title } : draft;
  const codingBranch = record ? record.mode === "branch" : workMode === "coding" && draft.target === "goal";
  const branchProblem = codingBranch && !record ? branchNameProblem(branchText) : null;
  const stepName = shown.target === "step" && shown.step ? steps?.[shown.step - 1]?.name : undefined;
  const to =
    shown.target === "step"
      ? stepName
        ? `「${stepName}」负责人`
        : `第 ${shown.step} 步负责人`
      : codingBranch
        ? "新分支（从基准开工作树，在那里开一段对话做）"
        : "新目标（隔离副本里做，做完验收）";

  useEffect(() => {
    if (!editing) setMoreEditOpen(false);
  }, [editing]);

  useEffect(() => {
    if (!editing || !moreEditOpen || record || (availableSkills !== null && availablePacks !== null)) return;
    let stale = false;
    void Promise.all([
      invoke<SkillDto[]>("list_skills").catch(() => [] as SkillDto[]),
      invoke<TaskPackDto[]>("list_task_packs").catch(() => [] as TaskPackDto[]),
    ]).then(([skills, packs]) => {
      if (stale) return;
      setAvailableSkills(skills.map((s) => s.name));
      setAvailablePacks(packs.map((p) => p.name));
    });
    return () => {
      stale = true;
    };
  }, [editing, record, availableSkills, availablePacks]);

  const activeInputsKey = (!record ? (editing ? parseOrderPaths(inputsText) : (shown.inputs ?? [])) : []).join("\n");
  useEffect(() => {
    if (!projectPath || !activeInputsKey || record) {
      setMissingPaths(new Set());
      return;
    }
    let stale = false;
    const paths = activeInputsKey.split("\n").filter(Boolean);
    const timer = window.setTimeout(
      () => {
        void invoke<string[]>("assistant_missing_paths", { projectRoot: projectPath, paths })
          .then((list) => {
            if (!stale) setMissingPaths(new Set(list));
          })
          .catch(() => {
            if (!stale) setMissingPaths(new Set());
          });
      },
      editing ? 250 : 0,
    );
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
  }, [projectPath, activeInputsKey, record, editing]);

  const refreshStatus = useCallback(
    (alive: () => boolean = () => true) => {
      if (!record || !projectPath) return;
      return dispatchStatus(record, projectPath)
        .then((s) => {
          if (alive()) setStatus(s);
        })
        .catch(() => {});
    },
    [record, projectPath],
  );
  useEffect(() => {
    if (!record || !projectPath) {
      setStatus(null);
      return;
    }
    let alive = true;
    void refreshStatus(() => alive);
    return () => {
      alive = false;
    };
  }, [record, projectPath, refreshStatus]);
  const statusTerminal = Boolean(
    !record || !projectPath || record.echoed === "accepted" || status?.phase === "accepted" || status?.terminal,
  );
  usePolling((alive) => refreshStatus(alive), statusTerminal ? null : 10_000);

  async function dispatch() {
    if (!draft.task.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const inputs = parseOrderPaths(inputsText);
      await onDispatch({
        ...draft,
        branch: codingBranch ? branchText.trim() : draft.branch,
        title: draft.title.trim() || draft.task.trim().slice(0, 40),
        inputs: inputs.length ? inputs : undefined,
        deliver: draft.deliver?.trim() || undefined,
        assumptions: draft.assumptions?.trim() || undefined,
        mustAsk: draft.mustAsk?.trim() || undefined,
      });
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  // 按内置科研任务做的：存成我的任务、做成定时时把那份做法一起带上
  const builtin = shown.basedOn ? findBuiltinTask(shown.basedOn) : null;
  const method = builtin ? builtinTaskMethod(builtin) : null;
  const step = workOrderToStep(shown, { method, extraSkills: builtin?.skills ?? [] });
  const accepted = status?.phase === "accepted";

  // 定时（2026-11-08 改一键建成、先不启用，OrderScheduleRow）：「改一改」进这个项目的「定时任务」页签
  function openSchedules() {
    if (!projectPath) return;
    const s = useAppStore.getState();
    s.setSelectProjectReq(projectPath);
    s.setProjectFocusReq({ projectRoot: projectPath, focus: "schedule", token: Date.now() });
    s.setPage("workspaces");
  }

  async function copyGoalText() {
    const inputs = parseOrderPaths(inputsText);
    const text = workOrderGoalText(
      {
        ...draft,
        inputs: inputs.length ? inputs : undefined,
        deliver: draft.deliver?.trim() || undefined,
        assumptions: draft.assumptions?.trim() || undefined,
        mustAsk: draft.mustAsk?.trim() || undefined,
      },
      { method },
    );
    try {
      await navigator.clipboard.writeText(text);
      toast("已复制任务要求", "success");
    } catch {
      toast("复制失败", "error");
    }
  }

  return (
    <section className="mt-3 rounded-xl border border-hairline p-3" aria-label="派活单">
      <div className="mb-2 flex items-center gap-2 text-xs text-l3">
        <span className="h-[3px] w-2.5 shrink-0 rounded-sm bg-cta" aria-hidden="true" />
        <span className="font-medium text-l2">派活单</span>
        <span>· 交给{to}</span>
      </div>
      {editing && !record ? (
        <div className="space-y-2">
          {(steps?.length ?? 0) > 0 && (
            <label className="block">
              <span className="mb-1 block text-xs text-l3">交给</span>
              <select
                className={`${compactFieldClass} w-full`}
                aria-label="交给"
                value={draft.target === "step" && draft.step ? `step:${draft.step}` : "goal"}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v.startsWith("step:")) {
                    setDraft({ ...draft, target: "step", step: Number(v.slice(5)) });
                  } else {
                    setDraft({ ...draft, target: "goal", step: null });
                  }
                }}
              >
                <option value="goal">{workMode === "coding" ? "新分支（从基准开工作树，在那里开一段对话做）" : "新目标（隔离副本里做，做完验收）"}</option>
                {steps!.map((s, idx) => (
                  <option key={`${idx + 1}-${s.name}`} value={`step:${idx + 1}`}>
                    第 {idx + 1} 步「{s.name}」的 AI
                  </option>
                ))}
              </select>
            </label>
          )}
          <input
            className={`${compactFieldClass} w-full`}
            value={draft.title}
            maxLength={80}
            aria-label="标题"
            onChange={(e) => setDraft({ ...draft, title: e.target.value })}
          />
          <label className="block">
            <span className="mb-1 block text-xs text-l3">要做</span>
            <textarea
              className={`${compactFieldClass} min-h-20 w-full resize-y py-1.5`}
              value={draft.task}
              maxLength={4000}
              onChange={(e) => setDraft({ ...draft, task: e.target.value })}
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs text-l3">依据材料（项目里的相对路径，一行一个；空着 = 带整个项目）</span>
            <textarea
              className={`${compactFieldClass} min-h-12 w-full resize-y py-1.5 font-mono`}
              value={inputsText}
              onChange={(e) => setInputsText(e.target.value)}
            />
            {missingPaths.size > 0 && (
              <span className="mt-1 block text-micro text-warn-text">
                项目下还没找到：{Array.from(missingPaths).join("、")}（路径写错了可改掉，开工时才生成的不用管）
              </span>
            )}
          </label>
          {(() => {
            const filledMore =
              TEXT_FIELDS.filter((f) => Boolean(draft[f.key]?.trim())).length +
              (draft.basedOn ? 1 : 0) +
              (draft.skills?.length ? 1 : 0);
            return (
              <div className="pt-0.5">
                <button
                  type="button"
                  className="flex w-full items-center gap-1.5 text-left text-xs text-l3 hover:text-l1"
                  aria-expanded={moreEditOpen}
                  onClick={() => setMoreEditOpen((v) => !v)}
                >
                  <FoldMark open={moreEditOpen} />
                  <span>更多合同项（交付物、验收标准、任务与技能）</span>
                  {filledMore > 0 && <span className="ml-auto text-micro text-l4">已填 {filledMore} 项</span>}
                </button>
                {moreEditOpen && (
                  <div className="mt-2 space-y-2 border-l border-hairline pl-2.5">
                    {TEXT_FIELDS.map((f) => (
                      <label key={f.key} className="block">
                        <span className="mb-1 block text-xs text-l3">{f.label}</span>
                        <textarea
                          className={`${compactFieldClass} min-h-12 w-full resize-y py-1.5`}
                          value={draft[f.key] ?? ""}
                          maxLength={2000}
                          onChange={(e) => setDraft({ ...draft, [f.key]: e.target.value })}
                        />
                      </label>
                    ))}
                    <label className="block">
                      <span className="mb-1 block text-xs text-l3">按任务（可省）</span>
                      <select
                        className={`${compactFieldClass} w-full`}
                        aria-label="按任务"
                        value={draft.basedOn ?? ""}
                        onChange={(e) => setDraft({ ...draft, basedOn: e.target.value || undefined })}
                      >
                        <option value="">不按固定任务（通用做法）</option>
                        {draft.basedOn &&
                          !BUILTIN_TASKS.some((t) => t.name === draft.basedOn) &&
                          !(availablePacks ?? []).includes(draft.basedOn) && (
                            <option value={draft.basedOn}>{draft.basedOn}</option>
                          )}
                        <optgroup label="内置科研任务">
                          {BUILTIN_TASKS.map((t) => (
                            <option key={t.id} value={t.name}>
                              {t.name}
                            </option>
                          ))}
                        </optgroup>
                        {(availablePacks ?? []).length > 0 && (
                          <optgroup label="我的任务">
                            {(availablePacks ?? []).map((name) => (
                              <option key={name} value={name}>
                                {name}
                              </option>
                            ))}
                          </optgroup>
                        )}
                      </select>
                    </label>
                    <div className="block">
                      <span className="mb-1 block text-xs text-l3">用到的技能（可省）</span>
                      {(draft.skills ?? []).length > 0 && (
                        <div className="mb-1.5 flex flex-wrap gap-1.5">
                          {(draft.skills ?? []).map((sk) => (
                            <span
                              key={sk}
                              className="inline-flex items-center gap-1 rounded-full border border-hairline bg-inset px-2 py-0.5 text-micro text-l2"
                            >
                              {sk}
                              <button
                                type="button"
                                className="text-l4 hover:text-l1"
                                aria-label={`移除技能 ${sk}`}
                                onClick={() => {
                                  const next = (draft.skills ?? []).filter((x) => x !== sk);
                                  setDraft({ ...draft, skills: next.length ? next : undefined });
                                }}
                              >
                                <X size={10} strokeWidth={2} aria-hidden="true" />
                              </button>
                            </span>
                          ))}
                        </div>
                      )}
                      <select
                        className={`${compactFieldClass} w-full`}
                        aria-label="添加技能"
                        value=""
                        onChange={(e) => {
                          const picked = e.target.value;
                          if (!picked) return;
                          const cur = draft.skills ?? [];
                          if (!cur.includes(picked)) setDraft({ ...draft, skills: [...cur, picked].slice(0, 8) });
                        }}
                      >
                        <option value="">
                          {availableSkills === null ? "正在读取已装技能…" : "＋ 从已装技能添加…"}
                        </option>
                        {(availableSkills ?? [])
                          .filter((sk) => !(draft.skills ?? []).includes(sk))
                          .map((sk) => (
                            <option key={sk} value={sk}>
                              {sk}
                            </option>
                          ))}
                      </select>
                    </div>
                  </div>
                )}
              </div>
            );
          })()}
        </div>
      ) : !expanded ? (
        <div className="space-y-1 text-sm leading-6">
          <p className="font-medium text-l1">
            {shown.title}
            {(shown.executorLabel || shown.executorSlot) && (
              <span className="ml-2 inline-flex items-center rounded bg-inset px-1.5 py-0.5 text-micro font-normal text-l3">
                执行：{shown.executorLabel || shown.executorSlot}
              </span>
            )}
          </p>
          <p className="line-clamp-3 whitespace-pre-wrap break-words text-l2">{shown.task}</p>
          {(() => {
            const extra = [
              shown.inputs?.length
                ? `依据材料 ${shown.inputs.length} 份${missingPaths.size ? `（${missingPaths.size} 处未找到）` : ""}`
                : "",
              ...TEXT_FIELDS.filter((f) => shown[f.key]).map((f) => f.label),
              shown.basedOn ? `按「${shown.basedOn}」` : "",
              shown.skills?.length ? `技能 ${shown.skills.length} 个` : "",
            ].filter(Boolean);
            const long = shown.task.length > 120 || shown.task.split("\n").length > 3;
            if (!extra.length && !long) return null;
            return (
              <button type="button" className="block max-w-full truncate text-left text-xs text-l3 underline decoration-dotted underline-offset-2 hover:text-l1" onClick={() => setExpanded(true)}>
                <span className="text-xs">{extra.length ? `还有：${extra.join(" · ")} — 看全部` : "看全部"}</span>
              </button>
            );
          })()}
        </div>
      ) : (
        <div className="space-y-1.5 text-sm leading-6">
          <p className="font-medium text-l1">
            {shown.title}
            {(shown.executorLabel || shown.executorSlot) && (
              <span className="ml-2 inline-flex items-center rounded bg-inset px-1.5 py-0.5 text-micro font-normal text-l3">
                执行：{shown.executorLabel || shown.executorSlot}
              </span>
            )}
          </p>
          <p className="whitespace-pre-wrap break-words text-l2">{shown.task}</p>
          {shown.inputs && shown.inputs.length > 0 && (
            <Field label="依据材料">
              {shown.inputs.map((p) => (
                <span key={p} className={`mr-2 font-mono text-xs ${missingPaths.has(p) ? "text-warn-text" : ""}`}>
                  {p}
                  {missingPaths.has(p) ? "（未找到）" : ""}
                </span>
              ))}
            </Field>
          )}
          {TEXT_FIELDS.map((f) => (shown[f.key] ? <Field key={f.key} label={f.label}>{shown[f.key]}</Field> : null))}
          {(shown.basedOn || (shown.skills && shown.skills.length > 0)) && (
            <p className="text-xs text-l3">
              {shown.basedOn && <>按「{shown.basedOn}」的做法</>}
              {shown.basedOn && shown.skills?.length ? " · " : ""}
              {shown.skills?.length ? <>用技能 {shown.skills.join("、")}</> : null}
            </p>
          )}
          <button type="button" className="text-xs text-l3 underline decoration-dotted underline-offset-2 hover:text-l1" onClick={() => setExpanded(false)}>
            <span className="text-xs">收起</span>
          </button>
        </div>
      )}
      {shown.schedule && !record && <p className="mt-1.5 text-xs text-l3">想定期做：{shown.schedule}。先派这一次，满意了再点「建成定时任务（先不启用）」。</p>}
      {codingBranch && !record && (
        <div className="mt-2">
          <label className="flex min-w-0 items-center gap-2 text-xs text-l3">
            <GitBranch size={13} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
            <span className="shrink-0">新分支</span>
            <input
              className={`${compactFieldClass} min-w-0 flex-1 font-mono`}
              value={branchText}
              maxLength={80}
              aria-label="新分支名"
              spellCheck={false}
              onChange={(e) => setBranchText(e.target.value)}
            />
            <span className="shrink-0 text-l4">从基准拉出</span>
          </label>
          {branchProblem && <p className="mt-1 text-micro text-err-text">{branchProblem}</p>}
        </div>
      )}
      {error && <p className="mt-2 break-words text-xs text-err-text">没派出去：{error}</p>}
      <div className="mt-3 flex min-w-0 items-center gap-2">
        {record ? (
          <div className="min-w-0 text-xs leading-5">
            <p className="text-l3">
              {relTime(record.at)}派出 ·{" "}
              {record.mode === "mail"
                ? "留话给开着的 AI"
                : record.mode === "resume"
                  ? "接回那一步的对话开跑"
                  : record.mode === "branch"
                    ? "开了新分支，在它的工作树里开对话"
                    : "记成目标开工"}
            </p>
            <p className={status ? TONE_CLASS[status.tone] : "text-l3"}>现在：{status?.text ?? "正在看…"}</p>
            {record.mode === "branch" && record.worktreePath && onCodingLane && status && status.phase !== "accepted" && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                <button
                  type="button"
                  className={status.phase === "review" ? secondaryActionClass : ghostActionClass}
                  onClick={() => onCodingLane(record, "changes")}
                  title="切到这条分支的对话，右栏打开 Git 看改了什么"
                >
                  看改动
                </button>
                {status.phase === "review" && (
                  <>
                    {onPreread && (
                      <button type="button" className={ghostActionClass} onClick={() => onPreread(record)} title="由项目统筹只读预审这条分支工作树里的改动与结论">
                        先帮我过一遍
                      </button>
                    )}
                    <button type="button" className={ghostActionClass} onClick={() => onCodingLane(record, "merge")} title="到编程页确认后合并进基准分支">
                      合并到基准
                    </button>
                    <button type="button" className={ghostActionClass} onClick={() => onCodingLane(record, "pr")} title="推送这条分支并开 PR（到编程页做）">
                      开 PR
                    </button>
                  </>
                )}
                <button type="button" className={ghostActionClass} onClick={() => onCodingLane(record, "continue")} title="回到这条分支的对话接着说">
                  接着做
                </button>
              </div>
            )}
            {status?.phase === "review" && record.mode !== "branch" && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {record.mode === "goal" && record.taskId && onReviewGoal && (
                  <button type="button" className={secondaryActionClass} onClick={() => onReviewGoal(record.taskId!)}>
                    去验收
                  </button>
                )}
                {record.target === "step" && record.step && onReviewStep && (
                  <button type="button" className={secondaryActionClass} onClick={() => onReviewStep(record.step!)}>
                    去评审第 {record.step} 步
                  </button>
                )}
                {onPreread && (
                  <button type="button" className={ghostActionClass} onClick={() => onPreread(record)}>
                    先帮我过一遍
                  </button>
                )}
              </div>
            )}
            {(status?.phase === "failed" || status?.phase === "stopped") && record.mode !== "branch" && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {record.mode === "goal" && record.taskId && onResumeGoal && (
                  <button type="button" className={secondaryActionClass} onClick={() => onResumeGoal(record.taskId!)}>
                    接着做
                  </button>
                )}
                {onAskWhy && (
                  <button type="button" className={ghostActionClass} onClick={() => onAskWhy(record)}>
                    问问为什么
                  </button>
                )}
              </div>
            )}
            {(accepted || shown.schedule) && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {accepted && (
                  <button type="button" className={ghostActionClass} onClick={() => setSavingPack(true)} title="以后同类的事按这一次的做法来：存进「我的任务」，项目助手起草时也会用上">
                    存成我的任务…
                  </button>
                )}
                {shown.schedule && projectPath && (
                  <OrderScheduleRow
                    projectPath={projectPath}
                    title={shown.title}
                    intent={workOrderScheduleIntent(shown, method)}
                    scheduleText={shown.schedule}
                    storageKey={`ccode.orderSchedule:${projectPath}|${record.at}`}
                    onOpenSchedules={openSchedules}
                  />
                )}
              </div>
            )}
          </div>
        ) : codingBranch ? (
          <>
            <button
              type="button"
              className={`${primaryActionClass} gap-1.5`}
              disabled={busy || !draft.task.trim() || !!branchProblem}
              onClick={() => void dispatch()}
            >
              <GitBranch size={13} strokeWidth={1.8} aria-hidden="true" />
              {busy ? "开分支中…" : "开分支开工"}
            </button>
            <button type="button" className={ghostActionClass} disabled={busy} onClick={() => setEditing((v) => !v)}>
              {editing ? "改好了" : "改一改"}
            </button>
            <button type="button" className={ghostActionClass} disabled={busy} onClick={() => void copyGoalText()}>
              复制要求
            </button>
            <span className="min-w-0 truncate text-micro text-l4">点了才开分支；做完你看改动，合并由你点</span>
          </>
        ) : (
          <>
            <button type="button" className={`${primaryActionClass} gap-1.5`} disabled={busy || !draft.task.trim()} onClick={() => void dispatch()}>
              <Send size={13} strokeWidth={1.8} aria-hidden="true" />
              {busy ? "派出中…" : "派出去"}
            </button>
            <button type="button" className={ghostActionClass} disabled={busy} onClick={() => setEditing((v) => !v)}>
              {editing ? "改好了" : "改一改"}
            </button>
            <span className="min-w-0 truncate text-micro text-l4">点了才开工；做完照常评审 / 验收</span>
          </>
        )}
      </div>
      <SavePackModal
        open={savingPack}
        title="存成我的任务"
        steps={[step]}
        initialName={shown.title}
        initialDescription={builtin ? `基于内置科研任务「${builtin.name}」，按这次验收过的做法改` : ""}
        initialParams={suggestPackParams(step, shown.inputs ?? [])}
        intro="把这次验收过的做法存进「我的任务」：以后在别的项目里加进流程、新建目标时当模板，项目助手起草时也会用上。下面预填了每次会变的值（日期、时长、这次用的文件），不需要的删掉。"
        onClose={() => setSavingPack(false)}
      />
    </section>
  );
}
