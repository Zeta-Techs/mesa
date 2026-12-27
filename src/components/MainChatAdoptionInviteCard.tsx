/**
 * 科研主对话 S11 下一步研究邀请卡（T13，验收 A29、A30）：
 * - 仅在采纳三态为 `succeeded` 且项目流程存在后续步骤时出现；部分成功与失败绝不弹出；
 * - 展示正式版本（T12 `v<n>` + 短哈希 + 保存时间）、本步成果计数（检索步：纳入 / 有全文 / 仅摘要；其他步骤：可核对产物事实）、
 *   仅摘要文献引用边界（「以下 N 篇只有摘要，只能引用摘要层面的结论」+ 可折叠题名列表）；
 * - 持久化于项目根 `.ccode/local/adoption-invites.json`：关窗重开后卡片与保存快照不变；重开时重读项目根计数，
 *   不一致时显式提示「保存后清单有变化」而不篡改保存快照数字；
 * - 流程最后一步存好、交的是稿件时，同一张卡改问要不要接着投稿或返修（2026-12-27，followUpAfterLast）；点了打开模板设定卡，填完才接步骤；
 * - 三个动作：
 *   1. 「一起讨论」：经 T08a `seedTaskDraftIfEmpty` 原地播种（把正式版本接入 `appendUpstreamAcceptance` 的 `resultVersion` 并写入仅摘要边界），同时将主对话开场白填入输入框；
 *   2. 「直接开始」：经 T09 / T10 `useStepKickoff` + `KickoffHost` 进入 S07，不绕过任何决策/预检/上游门槛；对话真的开起来才标记已处理，
 *      读取失败、步骤改名或在开工面板里点「稍后」都保留邀请；
 *   3. 「稍后」：仅标记已处理并收起，不写任务书或工作区，关窗重开不再弹出。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight } from "lucide-react";
import {
  buildAdoptionUpstreamAcceptance,
  compareAdoptionLiveFacts,
  formatAbstractOnlyBoundaryLead,
  formatAdoptionInviteHeadline,
  formatFormalVersionBadge,
  injectUpstreamAdoptionSection,
  notifyAdoptionInviteChanged,
  readSearchFactsFromRoots,
  subscribeAdoptionInviteChanged,
  type AdoptionFactsDriftCheck,
  type AdoptionInviteDto,
} from "../adoption-outcome";
import { discussOpeningPrompt } from "../discuss-prompt";
import { IS_WINDOWS } from "../hotkeys";
import { samePath } from "../path-utils";
import { isProjectMainKeyFor } from "../quick-chat";
import { safeListen } from "../safe-listen";
import { isSettingPlaceholder } from "../project-context";
import { useAppStore } from "../store";
import { followUpAfterLast, type FlowFollowUp } from "../template-flow";
import { requestTemplateStart } from "../template-start-request";
import { fallbackDraftRelPath, seedTaskDraftIfEmpty } from "../task-draft-ops";
import type { ProjectConfigDto, ProjectConfigReadDto, ProjectDto } from "../types";
import { useStepKickoff } from "../use-step-kickoff";
import { resolveProjectEntryRoute } from "../workspace-flow";
import type { ComposerSeed } from "./ChatComposer";
import KickoffHost from "./KickoffHost";
import {
  NoticeBar,
  primaryActionClass,
  quietActionClass,
  secondaryActionClass,
} from "./PageFrame";

export default function MainChatAdoptionInviteCard({
  cwd,
  tabId = null,
  reuseKey = null,
  active = true,
  onSeedInsert,
  onActiveChange,
}: {
  cwd?: string | null;
  tabId?: string | null;
  reuseKey?: string | null;
  active?: boolean;
  onSeedInsert?: (seed: string | ComposerSeed | null) => void;
  onActiveChange?: (hasActiveCard: boolean) => void;
}) {
  const terminalRunInputs = useAppStore((s) => s.terminalRunInputs);
  const projectsVersion = useAppStore((s) => s.projectsVersion);
  const humanTasksTick = useAppStore((s) => s.humanTasksTick);

  const storeReuseKey = useMemo(
    () => (tabId ? (terminalRunInputs.find((r) => r.tabId === tabId)?.reuseKey ?? null) : null),
    [tabId, terminalRunInputs],
  );
  const effectiveReuseKey = reuseKey ?? storeReuseKey;
  const isMainChatKey = Boolean(
    cwd &&
      effectiveReuseKey &&
      effectiveReuseKey.startsWith("project-main:") &&
      isProjectMainKeyFor(effectiveReuseKey, cwd, IS_WINDOWS),
  );

  const [researchRoot, setResearchRoot] = useState<string | null>(null);
  const [invite, setInvite] = useState<AdoptionInviteDto | null>(null);
  const [followUp, setFollowUp] = useState<FlowFollowUp | null>(null);
  const [factsDrift, setFactsDrift] = useState<AdoptionFactsDriftCheck>({
    changed: false,
    notice: "",
  });
  const [titlesExpanded, setTitlesExpanded] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const currentRootRef = useRef<string | null>(null);
  currentRootRef.current = researchRoot;
  const loadSeqRef = useRef(0);
  const busyRef = useRef(false);

  // 从哪张邀请点进开工的：对话真的开起来后才把它标记为已处理
  const kickoffInviteRef = useRef<{ root: string; inviteId: string } | null>(null);
  const kickoff = useStepKickoff({
    projectPath: researchRoot ?? cwd ?? "",
    onKickoffSucceeded: () => void settleKickedOffInvite(),
  });

  // 校验当前主对话属于已登记科研项目
  useEffect(() => {
    let alive = true;
    if (!isMainChatKey || !cwd) {
      setResearchRoot(null);
      setInvite(null);
      setFactsDrift({ changed: false, notice: "" });
      return;
    }
    void invoke<ProjectDto[] | null>("list_projects")
      .then((list) => {
        if (!alive) return;
        const safe = Array.isArray(list) ? list : [];
        const hit = safe.find((p) => samePath(p.path, cwd, IS_WINDOWS)) ?? null;
        if (hit && resolveProjectEntryRoute(hit).workKind === "research") {
          setResearchRoot(hit.path);
        } else {
          setResearchRoot(null);
          setInvite(null);
          setFactsDrift({ changed: false, notice: "" });
        }
      })
      .catch(() => {
        if (alive) setResearchRoot(null);
      });
    return () => {
      alive = false;
    };
  }, [isMainChatKey, cwd, projectsVersion]);

  const reloadActiveInvite = useCallback(async (targetRoot: string) => {
    const seq = ++loadSeqRef.current;
    const isStale = () =>
      seq !== loadSeqRef.current ||
      !currentRootRef.current ||
      !samePath(currentRootRef.current, targetRoot, IS_WINDOWS);

    const activeInv = await invoke<AdoptionInviteDto | null>("get_active_adoption_invite", {
      projectRoot: targetRoot,
    }).catch(() => null);
    if (isStale()) return;

    // 没有下一步 = 存的是流程最后一步；接上投稿后它就不再是最后一步，卡片自己收起
    let nextUp: FlowFollowUp | null = null;
    if (activeInv && !activeInv.nextStepName && !activeInv.handledAction) {
      const read = await invoke<ProjectConfigReadDto | null>("read_project_config", { path: targetRoot }).catch(() => null);
      if (isStale()) return;
      nextUp = followUpAfterLast(read?.config?.steps ?? [], { name: activeInv.savedStepName, workspaceName: activeInv.savedWorkspaceName });
    }
    setFollowUp(nextUp);
    if (!activeInv || activeInv.handledAction || (!activeInv.nextStepName && !nextUp)) {
      setInvite(null);
      setFactsDrift({ changed: false, notice: "" });
      return;
    }

    setInvite(activeInv);

    if (activeInv.facts.kind === "search") {
      const liveFacts = await readSearchFactsFromRoots(targetRoot, [targetRoot]).catch(() => null);
      if (isStale()) return;
      setFactsDrift(compareAdoptionLiveFacts(activeInv.facts, liveFacts));
    } else {
      setFactsDrift({ changed: false, notice: "" });
    }
  }, []);

  useEffect(() => {
    if (!researchRoot || !active) return;
    setActionError(null);
    void reloadActiveInvite(researchRoot);
  }, [researchRoot, active, humanTasksTick, projectsVersion, reloadActiveInvite]);

  useEffect(() => {
    if (!researchRoot) return;
    const unsubBus = subscribeAdoptionInviteChanged((changedRoot) => {
      if (samePath(changedRoot, researchRoot, IS_WINDOWS)) {
        void reloadActiveInvite(researchRoot);
      }
    });
    const offPapers = safeListen<{ projectRoot?: string }>("inst-papers-changed", (e) => {
      if (!e.payload?.projectRoot || samePath(e.payload.projectRoot, researchRoot, IS_WINDOWS)) {
        void reloadActiveInvite(researchRoot);
      }
    });
    const offRelay = safeListen<{ projectRoot?: string }>("inst-pdf-relayed", (e) => {
      if (!e.payload?.projectRoot || samePath(e.payload.projectRoot, researchRoot, IS_WINDOWS)) {
        void reloadActiveInvite(researchRoot);
      }
    });
    return () => {
      unsubBus();
      offPapers();
      offRelay();
    };
  }, [researchRoot, reloadActiveInvite]);

  const showCard = Boolean(researchRoot && invite);

  useEffect(() => {
    onActiveChange?.(showCard);
  }, [onActiveChange, showCard]);

  useEffect(() => {
    return () => {
      onActiveChange?.(false);
    };
  }, [onActiveChange]);

  async function handleDiscussNextStep() {
    if (!researchRoot || !invite || busyRef.current) return;
    busyRef.current = true;
    setActionBusy(true);
    setActionError(null);
    const targetRoot = researchRoot;
    const targetInvite = invite;
    try {
      const latest = await invoke<ProjectConfigReadDto | null>("read_project_config", {
        path: targetRoot,
      });
      const cfg: ProjectConfigDto = latest?.config ?? {
        settings: [],
        artifactDir: "artifacts",
        resources: [],
        steps: [],
        workMode: "research",
      };
      const nextStep =
        (targetInvite.nextWorkspaceName
          ? cfg.steps.find((s) => s.workspaceName === targetInvite.nextWorkspaceName)
          : undefined) ??
        cfg.steps.find((s) => s.name === targetInvite.nextStepName);
      if (!nextStep) {
        throw new Error(`未在项目流程中找到下一步「${targetInvite.nextStepName ?? ""}」`);
      }

      let relPath = fallbackDraftRelPath(nextStep);
      await seedTaskDraftIfEmpty(targetRoot, nextStep, cfg, {
        extraUpstream: [buildAdoptionUpstreamAcceptance(targetInvite)],
        postAssemble: (md) => injectUpstreamAdoptionSection(md, targetInvite),
        onResolvedRelPath: (p) => {
          if (p) relPath = p;
        },
      });

      const versionBadge = formatFormalVersionBadge({
        versionId: targetInvite.versionId,
        versionNumber: targetInvite.versionNumber,
        savedAt: targetInvite.savedAt,
      });
      const basePrompt = discussOpeningPrompt({
        stepName: nextStep.name,
        relPath,
        workspaceName: nextStep.workspaceName,
        openSettings: (cfg.settings ?? []).filter((line) => isSettingPlaceholder(line)),
        projectSettings: cfg.settings ?? [],
        seeds: nextStep.discussionSeeds,
        surface: "main-chat",
        topic: cfg.topic?.trim() || null,
      });
      const upstreamContextParts: string[] = [
        `上一步「${targetInvite.savedStepName}」已保存正式版本（${versionBadge || targetInvite.versionId}）`,
      ];
      if (targetInvite.facts.kind === "search" && (targetInvite.facts.includedCount ?? 0) > 0) {
        const inc = targetInvite.facts.includedCount ?? 0;
        const ft = targetInvite.facts.fulltextCount ?? 0;
        const abs = targetInvite.facts.abstractOnlyCount ?? 0;
        upstreamContextParts.push(`共纳入 ${inc} 篇，其中 ${ft} 篇有全文`);
        if (abs > 0) {
          upstreamContextParts.push(
            `${formatAbstractOnlyBoundaryLead(abs)}${
              targetInvite.facts.abstractOnlyTitles.length > 0
                ? `（${targetInvite.facts.abstractOnlyTitles.join("；")}）`
                : ""
            }`,
          );
        }
      }
      const prompt = `${upstreamContextParts.join("；")}。\n${basePrompt}`;

      await invoke("resolve_adoption_invite", {
        projectRoot: targetRoot,
        inviteId: targetInvite.inviteId,
        action: "discuss",
      });
      if (currentRootRef.current && samePath(currentRootRef.current, targetRoot, IS_WINDOWS)) {
        setInvite(null);
      }
      notifyAdoptionInviteChanged(targetRoot);
      onSeedInsert?.(prompt);
    } catch (reason) {
      setActionError(`准备下一步任务书失败：${String(reason)}`);
    } finally {
      busyRef.current = false;
      setActionBusy(false);
    }
  }

  async function handleConfirmKickoff() {
    if (!researchRoot || !invite || busyRef.current) return;
    busyRef.current = true;
    setActionBusy(true);
    setActionError(null);
    kickoffInviteRef.current = { root: researchRoot, inviteId: invite.inviteId };
    try {
      // 没打开时原因由 KickoffHost 显示，邀请留着可以再点
      await kickoff.openS07Choice({ stepName: invite.nextStepName ?? undefined });
    } finally {
      busyRef.current = false;
      setActionBusy(false);
    }
  }

  async function settleKickedOffInvite() {
    const from = kickoffInviteRef.current;
    if (!from) return;
    kickoffInviteRef.current = null;
    try {
      await invoke("resolve_adoption_invite", {
        projectRoot: from.root,
        inviteId: from.inviteId,
        action: "kickoff",
      });
      notifyAdoptionInviteChanged(from.root);
    } catch (reason) {
      setActionError(`下一步已经开工，但这张邀请没能收起：${String(reason)}`);
    }
  }

  async function handleLater() {
    if (!researchRoot || !invite || busyRef.current) return;
    busyRef.current = true;
    setActionBusy(true);
    setActionError(null);
    const targetRoot = researchRoot;
    const targetInvite = invite;
    try {
      await invoke("resolve_adoption_invite", {
        projectRoot: targetRoot,
        inviteId: targetInvite.inviteId,
        action: "later",
      });
      if (currentRootRef.current && samePath(currentRootRef.current, targetRoot, IS_WINDOWS)) {
        setInvite(null);
      }
      notifyAdoptionInviteChanged(targetRoot);
    } catch (reason) {
      setActionError(`收起邀请失败：${String(reason)}`);
    } finally {
      busyRef.current = false;
      setActionBusy(false);
    }
  }

  if (!showCard) return null;

  if (!invite) return null;

  const headline = followUp?.headline ?? formatAdoptionInviteHeadline(invite);
  const versionBadge = formatFormalVersionBadge({
    versionId: invite.versionId,
    versionNumber: invite.versionNumber,
    savedAt: invite.savedAt,
  });
  const isSearchFacts = invite.facts.kind === "search" && (invite.facts.includedCount ?? 0) > 0;
  const abstractCount = invite.facts.abstractOnlyCount ?? 0;
  const abstractTitles = invite.facts.abstractOnlyTitles;

  return (
    <div
      data-adoption-invite-wrap="1"
      className="relative z-10 shrink-0 px-4 pt-2"
    >
      <div className="ccode-chat-column mx-auto w-full">
        <section
          data-adoption-invite-card="1"
          data-invite-id={invite.inviteId}
          aria-label="下一步研究邀请"
          className="rounded-xl border border-hairline ccode-well px-3.5 py-3 text-xs text-l2 space-y-2.5"
        >
          <div className="space-y-1">
            <p className="flex items-center gap-1 text-micro text-l3">
              <CheckCircle2 size={12} className="shrink-0 text-ok-text" aria-hidden="true" />
              <span data-adoption-formal-version="1" title={versionBadge || invite.versionId}>
                「{invite.savedStepName}」已保存{invite.versionNumber ? ` · v${invite.versionNumber}` : ""}
              </span>
            </p>
            <p data-adoption-invite-headline="1" className="text-sm font-medium text-l1">
              {headline}
            </p>
            {isSearchFacts ? (
              <p data-adoption-saved-counts="1" className="flex flex-wrap items-center gap-x-2 text-xs tabular-nums text-l3">
                <span>纳入 {invite.facts.includedCount ?? 0} 篇</span>
                <span>有全文 {invite.facts.fulltextCount ?? 0} 篇</span>
                {abstractCount > 0 && (
                  <button
                    type="button"
                    data-adoption-abstract-toggle="1"
                    aria-expanded={titlesExpanded}
                    disabled={abstractTitles.length === 0}
                    title="这些只能写到摘要说的程度；下载全文放进 papers/ 就会用上"
                    onClick={() => setTitlesExpanded((v) => !v)}
                    className="inline-flex items-center gap-0.5 rounded text-warn-text transition-colors enabled:hover:brightness-110"
                  >
                    只有摘要 {abstractCount} 篇
                    {abstractTitles.length > 0 && (titlesExpanded
                      ? <ChevronDown size={12} aria-hidden="true" />
                      : <ChevronRight size={12} aria-hidden="true" />)}
                  </button>
                )}
              </p>
            ) : invite.facts.artifactFacts.length > 0 ? (
              <p data-adoption-saved-counts="1" className="text-xs text-l3">{invite.facts.artifactFacts.join(" · ")}</p>
            ) : null}
            {titlesExpanded && abstractTitles.length > 0 && (
              <ul data-adoption-abstract-titles="1" className="max-h-32 list-disc space-y-0.5 overflow-auto pl-4 text-micro text-l2">
                {abstractTitles.map((title, idx) => (
                  <li key={`${idx}-${title}`} className="break-words">{title}</li>
                ))}
              </ul>
            )}
          </div>

          {factsDrift.changed && (
            <div
              data-adoption-counts-drift="1"
              role="status"
              className="flex items-start gap-1.5 rounded-lg border border-warn-text/30 bg-warn/30 px-2.5 py-1.5 text-micro text-warn-text"
            >
              <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span>{factsDrift.notice}</span>
            </div>
          )}

          {actionError && <NoticeBar tone="err">{actionError}</NoticeBar>}

          {!kickoff.s07State && (
            <div className="flex flex-wrap items-center gap-2">
              {followUp ? (
                followUp.options.map((option, i) => (
                  <button
                    key={option.mode}
                    type="button"
                    data-adoption-followup={option.mode}
                    disabled={actionBusy}
                    title="接在现有流程后面，已经做好的步骤不动；先打开设定，填完才接上"
                    onClick={() => researchRoot && requestTemplateStart(researchRoot, { templateId: "submission-rebuttal", submissionMode: option.mode }, IS_WINDOWS)}
                    className={i === 0 ? primaryActionClass : secondaryActionClass}
                  >
                    {option.label}
                  </button>
                ))
              ) : (
                <>
                  <button
                    type="button"
                    data-adoption-action="discuss"
                    disabled={actionBusy}
                    onClick={() => void handleDiscussNextStep()}
                    className={primaryActionClass}
                  >
                    {actionBusy ? "准备中…" : "一起讨论"}
                  </button>
                  <button
                    type="button"
                    data-adoption-action="kickoff"
                    disabled={actionBusy || kickoff.startingIndex !== null}
                    onClick={() => void handleConfirmKickoff()}
                    className={secondaryActionClass}
                  >
                    直接开始
                  </button>
                </>
              )}
              <button
                type="button"
                data-adoption-action="later"
                disabled={actionBusy}
                title={followUp ? "以后在输入框打 /模板 也能接" : undefined}
                onClick={() => void handleLater()}
                className={`${quietActionClass} ml-auto`}
              >
                {followUp ? "先不用" : "稍后"}
              </button>
            </div>
          )}

          <KickoffHost controller={kickoff} embedded />
        </section>
      </div>
    </div>
  );
}
