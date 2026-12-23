/**
 * 主对话补料跟进链执行状态、逐项授权展示与上游输入冻结/变更决策面板（T17b / R4，验收 A39）：
 * - 复用 `step_loop` 补料单与补料链状态（`deriveChainProgression` 调用 `chainNext` / `chainWhere`）；
 * - 逐项展示授权范围（如「检查大纲」只产出 `outline-check.md` 检查结果，禁止改写正文或外发）；
 * - 开工时冻结输入版本快照；执行期间上游更新时保留原快照，显式提供「继续旧目标」与「按新版重开」二选一；
 * - 绝不自动合并或保存候选，前一项正式审阅验收后才解锁下一项。
 */
import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  CheckCircle2,
  Lock,
  Play,
  RefreshCw,
  ShieldCheck,
  Square,
} from "lucide-react";
import { shortVersionId } from "../acceptance-log";
import { IS_WINDOWS } from "../hotkeys";
import { samePath } from "../path-utils";
import { buildWorkspaceTerminalRequest } from "../pipeline-start";
import {
  buildAuthorizedFollowupPrompt,
  completeResearchFollowupCheckStep,
  deriveChainProgression,
  notifyResearchFollowupChanged,
  resolveResearchFollowupDrift,
  startResearchFollowupStep,
  stopResearchFollowupChain,
  validateResearchFollowupAction,
  type FollowupChainStatusDto,
  type FollowupStepStatusDto,
} from "../research-followup";
import type { ResearchImpactReportDto } from "../research-impact";
import { useAppStore } from "../store";
import type { WorkspaceDto } from "../types";
import { requestResearchSignoff } from "../research-signoff-request";
import {
  compactPrimaryActionClass,
  quietActionClass,
  secondaryActionClass,
} from "./PageFrame";

function scopeDescriptionText(step: FollowupStepStatusDto): string {
  switch (step.scopeMode) {
    case "outline_check_only":
      return "仅授权产出大纲检查结果（outline-check.md），禁止改写 outline.md 原文或初稿全文，禁止外发";
    case "draft_citation_check_only":
      return "仅授权产出引用检查报告（manuscript/citation-check.md），禁止改写初稿正文，禁止外发";
    case "draft_local_revision":
      return `只改下面 ${step.revisionPassages?.length ?? 0} 段，改到别处会标出来；改完由你审阅，不自动保存，禁止外发`;
    default:
      return `仅授权写入 ${step.allowedWritePrefixes.join("、")}，禁止改写大纲或初稿正文，禁止外发`;
  }
}

function defaultTargetPathsForScope(step: FollowupStepStatusDto): string[] {
  switch (step.scopeMode) {
    case "outline_check_only":
      return ["outline-check.md"];
    case "draft_citation_check_only":
      return ["manuscript/citation-check.md"];
    case "draft_local_revision":
      return [...new Set((step.revisionPassages ?? []).map((p) => p.file))];
    default:
      return ["notes/index.json", "references.bib"];
  }
}

function stepStatusBadge(status: string): { label: string; tone: string } {
  switch (status) {
    case "done":
      return { label: "已验收完成", tone: "bg-ok/45 text-ok-text" };
    case "running":
      return { label: "进行中 / 待审阅（候选不自动保存）", tone: "bg-cta-pill/75 text-cta-pill-text" };
    case "ready":
      return { label: "轮到本项（待冻结输入开工）", tone: "bg-warn/45 text-warn-text" };
    case "stopped":
      return { label: "已停止", tone: "bg-inset text-l3" };
    default:
      return { label: "等待前一项验收后解锁", tone: "bg-inset text-l3" };
  }
}

async function ensureStepIsolatedWorkspace(
  projectRoot: string,
  workspaceName: string,
): Promise<WorkspaceDto> {
  const all = (await invoke<WorkspaceDto[] | null>("list_workspaces").catch(() => null)) ?? [];
  const existing = all.find(
    (w) => samePath(w.repoPath, projectRoot, IS_WINDOWS) && w.name === workspaceName,
  );
  if (existing) {
    if (existing.status === "active") return existing;
    return await invoke<WorkspaceDto>("restore_workspace", { id: existing.id });
  }
  return await invoke<WorkspaceDto>("create_workspace", {
    repoPath: projectRoot,
    name: workspaceName,
  });
}

export default function FollowupChainStatusPanel({
  projectRoot,
  chain,
  impact,
  onChainUpdated,
}: {
  projectRoot: string;
  chain: FollowupChainStatusDto;
  impact: ResearchImpactReportDto;
  onChainUpdated: (next: FollowupChainStatusDto) => void;
}) {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lastDispatchedPromptByStep, setLastDispatchedPromptByStep] = useState<
    Record<string, string>
  >({});

  const progression = deriveChainProgression(chain);

  async function dispatchWorkspaceFollowupSession(
    ws: WorkspaceDto,
    updatedChain: FollowupChainStatusDto,
    stepDto: FollowupStepStatusDto,
  ) {
    const prompt = buildAuthorizedFollowupPrompt(updatedChain, stepDto, impact);
    const roundKind =
      stepDto.scopeMode === "notes_incremental" &&
      !stepDto.approvedOptionIds.includes("read_added") &&
      stepDto.approvedOptionIds.includes("reread_completed")
        ? "catchup"
        : "followup";
    await invoke("step_round_record", {
      root: projectRoot,
      entry: {
        workspaceId: ws.id,
        step: stepDto.stepName,
        kind: roundKind,
        reworkId: updatedChain.reworkId,
        inboxItemIds: [],
        at: "",
      },
    }).catch(() => {});
    const req = await buildWorkspaceTerminalRequest(ws, prompt).catch(() => null);
    if (!req) {
      setErrorMsg(`「${stepDto.stepName}」已开工，但没能打开工作区对话，指令没有交过去。请从步骤里打开这个工作区再继续。`);
      return;
    }
    useAppStore.getState().setPendingTerminal({ ...req, background: true });
    setLastDispatchedPromptByStep((prev) => ({ ...prev, [stepDto.stepName]: prompt }));
  }

  async function handleStartStep(step: FollowupStepStatusDto) {
    setBusyKey(`start:${step.stepName}`);
    setErrorMsg(null);
    try {
      const check = await validateResearchFollowupAction(
        projectRoot,
        chain.reworkId,
        step.stepName,
        "write",
        defaultTargetPathsForScope(step),
      );
      if (!check.allowed) {
        setErrorMsg(check.reason);
        return;
      }
      const ws = await ensureStepIsolatedWorkspace(projectRoot, step.workspaceName);
      const nextChain = await startResearchFollowupStep(
        projectRoot,
        chain.reworkId,
        step.stepName,
        { worktreePath: ws.worktreePath },
      );
      const nextStep =
        nextChain.steps.find((s) => s.stepName === step.stepName) ?? step;
      await dispatchWorkspaceFollowupSession(ws, nextChain, nextStep);
      onChainUpdated(nextChain);
      notifyResearchFollowupChanged(projectRoot);
    } catch (err) {
      setErrorMsg(String(err instanceof Error ? err.message : err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleResolveDrift(
    step: FollowupStepStatusDto,
    decision: "keep_frozen" | "restart_with_latest",
  ) {
    setBusyKey(`drift:${step.stepName}:${decision}`);
    setErrorMsg(null);
    try {
      const ws =
        decision === "restart_with_latest"
          ? await ensureStepIsolatedWorkspace(projectRoot, step.workspaceName)
          : null;
      const nextChain = await resolveResearchFollowupDrift(
        projectRoot,
        chain.reworkId,
        step.stepName,
        decision,
        { worktreePath: ws?.worktreePath ?? step.boundWorktreePath ?? null },
      );
      if (decision === "restart_with_latest" && ws) {
        const nextStep =
          nextChain.steps.find((s) => s.stepName === step.stepName) ?? step;
        await dispatchWorkspaceFollowupSession(ws, nextChain, nextStep);
      }
      onChainUpdated(nextChain);
      notifyResearchFollowupChanged(projectRoot);
    } catch (err) {
      setErrorMsg(String(err instanceof Error ? err.message : err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCompleteCheckOnlyStep(step: FollowupStepStatusDto) {
    setBusyKey(`complete-check:${step.stepName}`);
    setErrorMsg(null);
    try {
      const check = await validateResearchFollowupAction(
        projectRoot,
        chain.reworkId,
        step.stepName,
        "write",
        defaultTargetPathsForScope(step),
      );
      if (!check.allowed) {
        setErrorMsg(check.reason);
        return;
      }
      const nextChain = await completeResearchFollowupCheckStep(
        projectRoot,
        chain.reworkId,
        step.stepName,
        { worktreePath: step.boundWorktreePath ?? null },
      );
      onChainUpdated(nextChain);
      notifyResearchFollowupChanged(projectRoot);
    } catch (err) {
      setErrorMsg(String(err instanceof Error ? err.message : err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleStopChain() {
    setBusyKey("stop-chain");
    setErrorMsg(null);
    try {
      const nextChain = await stopResearchFollowupChain(projectRoot, chain.reworkId);
      onChainUpdated(nextChain);
      notifyResearchFollowupChanged(projectRoot);
    } catch (err) {
      setErrorMsg(String(err instanceof Error ? err.message : err));
    } finally {
      setBusyKey(null);
    }
  }

  const whereSummary =
    progression.where.kind === "done"
      ? "已批准跟进项全部完成验收"
      : progression.where.kind === "stopped"
        ? "已手动停止后续自动推进（已开展工作保留）"
        : progression.next
          ? `当前可执行：${progression.next.step}`
          : progression.where.kind === "waiting"
            ? `等待「${progression.where.step}」审阅验收后继续下一项`
            : "跟进链进行中";

  return (
    <div
      data-followup-chain-panel="1"
      data-followup-rework-id={chain.reworkId}
      data-followup-chain-status={chain.chainStatus}
      className="space-y-2.5 rounded-lg border border-hairline bg-inset/45 p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 rounded bg-ok/45 px-1.5 py-0.5 text-micro font-medium text-ok-text">
            <ShieldCheck size={11} aria-hidden="true" />
            已按批准范围建立跟进链（{chain.steps.length} 项）
          </span>
          <span data-followup-where="1" className="text-micro text-l3">
            · {whereSummary}
          </span>
        </div>
        {chain.chainStatus === "active" && (
          <button
            type="button"
            data-followup-stop-chain="1"
            disabled={busyKey !== null}
            onClick={() => void handleStopChain()}
            className={quietActionClass}
          >
            <Square size={10} className="mr-1 inline" aria-hidden="true" />
            停止跟进链
          </button>
        )}
      </div>

      {errorMsg && (
        <div
          data-followup-error="1"
          className="flex items-start gap-1.5 rounded border border-err-text/30 bg-err/30 px-2.5 py-1.5 text-micro text-err-text"
        >
          <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>{errorMsg}</span>
        </div>
      )}

      <ol className="space-y-2">
        {chain.steps.map((step, idx) => {
          const badge = stepStatusBadge(step.status);
          const snap = step.frozenSnapshot ?? null;
          const drift = step.upstreamDrift;
          const isCheckOnly =
            step.scopeMode === "outline_check_only" ||
            step.scopeMode === "draft_citation_check_only";
          const dispatchedPrompt = lastDispatchedPromptByStep[step.stepName];

          return (
            <li
              key={step.stepName}
              data-followup-step={step.stepName}
              data-followup-step-status={step.status}
              data-followup-scope-mode={step.scopeMode}
              className="space-y-2 rounded-lg border border-hairline bg-canvas/85 p-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-micro text-l3">#{idx + 1}</span>
                  <span className="font-medium text-l1">{step.stepName}</span>
                  <span className="text-micro text-l3">
                    （{step.approvedLabels.join(" + ")}）
                  </span>
                </div>
                <span className={`rounded px-1.5 py-0.5 text-micro font-medium ${badge.tone}`}>
                  {badge.label}
                </span>
              </div>

              <p data-followup-scope-note={step.stepName} className="text-micro text-l3">
                <Lock size={10} className="mr-1 inline text-l3" aria-hidden="true" />
                {scopeDescriptionText(step)}
              </p>

              {(step.revisionPassages?.length ?? 0) > 0 && (
                <ul data-followup-passages={step.stepName} className="space-y-0.5 pl-3.5 text-micro text-l3">
                  {step.revisionPassages!.map((p) => (
                    <li key={`${p.file}:${p.line}`}>
                      {p.file} 第 {p.line} 行起：{p.excerpt}
                    </li>
                  ))}
                </ul>
              )}

              {(step.scopeViolations?.length ?? 0) > 0 && (
                <div
                  data-followup-scope-violations={step.stepName}
                  className="rounded-md border border-warn-text/30 bg-warn/30 px-2.5 py-1.5 text-micro text-warn-text"
                >
                  <p className="flex items-start gap-1.5 font-medium">
                    <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
                    <span>改到了选定范围之外，审阅时请重点看</span>
                  </p>
                  <ul className="pl-4">
                    {step.scopeViolations!.map((text) => (
                      <li key={text}>{text}</li>
                    ))}
                  </ul>
                </div>
              )}

              {snap && (
                <div
                  data-followup-frozen-snapshot={step.stepName}
                  data-followup-frozen-attempt={String(snap.attempt)}
                  className="rounded border border-hairline bg-inset/50 px-2.5 py-1.5 text-micro text-l2"
                >
                  <span className="font-medium text-l1">
                    已冻结输入快照（第 {snap.attempt} 次尝试
                    {snap.gitHead ? ` · ${shortVersionId(snap.gitHead)}` : ""}）：
                  </span>{" "}
                  <span>
                    {snap.files
                      .filter((f) => f.existedAtFreeze)
                      .map((f) =>
                        f.includedCount != null
                          ? `${f.path}（${f.includedCount} 篇）`
                          : `${f.path}（${f.lineCount} 行）`,
                      )
                      .join("、") || "已登记基准状态"}
                  </span>
                </div>
              )}

              {drift.detected && (
                <div
                  data-followup-upstream-drift="1"
                  data-followup-drift-step={step.stepName}
                  data-followup-drift-resolution={drift.resolution}
                  className="space-y-2 rounded-md border border-warn-text/30 bg-warn/30 p-2.5"
                >
                  <p className="flex items-start gap-1.5 text-micro font-medium text-warn-text">
                    <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
                    <span>{drift.summary}</span>
                  </p>
                  <ul className="space-y-1 pl-4 text-micro text-l2">
                    {drift.changes.map((ch) => (
                      <li key={ch.path} data-followup-drift-change={ch.path}>
                        {ch.diffSummary}
                      </li>
                    ))}
                    {(drift.verdictChanges ?? []).map((text) => (
                      <li key={text} data-followup-verdict-change="1">
                        {text}
                      </li>
                    ))}
                  </ul>
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <button
                      type="button"
                      data-followup-keep-frozen={step.stepName}
                      disabled={busyKey !== null || drift.resolution === "keep_frozen"}
                      onClick={() => void handleResolveDrift(step, "keep_frozen")}
                      className={secondaryActionClass}
                    >
                      {drift.resolution === "keep_frozen" ? "已选择继续旧目标" : "继续旧目标"}
                    </button>
                    <button
                      type="button"
                      data-followup-restart-latest={step.stepName}
                      disabled={busyKey !== null}
                      onClick={() => void handleResolveDrift(step, "restart_with_latest")}
                      className={compactPrimaryActionClass}
                    >
                      <RefreshCw size={11} className="mr-1 inline" aria-hidden="true" />
                      按新版重开
                    </button>
                  </div>
                </div>
              )}

              {drift.verdictNote && (
                <p data-followup-verdict-note={step.stepName} className="text-micro text-l3">
                  上游裁决：{drift.verdictNote}
                </p>
              )}

              {dispatchedPrompt && (
                <p
                  data-followup-dispatched={step.stepName}
                  className="text-micro text-l3"
                  title={dispatchedPrompt}
                >
                  指令已放到「{step.stepName}」的对话里。AI 没有开始的话，去那边点发送。
                </p>
              )}

              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                {step.status === "ready" && (
                  <button
                    type="button"
                    data-followup-start-step={step.stepName}
                    disabled={busyKey !== null}
                    onClick={() => void handleStartStep(step)}
                    className={compactPrimaryActionClass}
                  >
                    <Play size={11} className="mr-1 inline" aria-hidden="true" />
                    冻结输入并开始本项
                  </button>
                )}

                {step.status === "waiting_prev" && (
                  <span
                    data-followup-waiting-prev={step.stepName}
                    className="text-micro text-l3"
                  >
                    需前一项经你审阅并正式验收后，才会开放此项开工
                  </span>
                )}

                {step.status === "running" && (
                  <>
                    <button
                      type="button"
                      data-followup-open-review={step.stepName}
                      onClick={() =>
                        requestResearchSignoff({
                          projectRoot,
                          stepName: step.stepName,
                          workspaceName: step.workspaceName,
                          worktreePath: step.boundWorktreePath,
                        })
                      }
                      className={secondaryActionClass}
                    >
                      去审阅候选
                    </button>
                    {isCheckOnly && (
                      <button
                        type="button"
                        data-followup-complete-check={step.stepName}
                        disabled={busyKey !== null}
                        onClick={() => void handleCompleteCheckOnlyStep(step)}
                        className={compactPrimaryActionClass}
                      >
                        <CheckCircle2 size={11} className="mr-1 inline" aria-hidden="true" />
                        核验检查结果并结案
                      </button>
                    )}
                  </>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
