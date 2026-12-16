/**
 * 科研主对话 S11 下一步研究邀请卡（T13，验收 A29、A30）：
 * - 仅在采纳三态为 `succeeded` 且项目流程存在后续步骤时出现；部分成功与失败绝不弹出；
 * - 展示正式版本（T12 `v<n>` + 短哈希 + 保存时间）、本步成果计数（检索步：纳入 / 有全文 / 仅摘要；其他步骤：可核对产物事实）、
 *   仅摘要文献引用边界（「以下 N 篇只有摘要，只能引用摘要层面的结论」+ 可折叠题名列表）；
 * - 持久化于项目根 `.ccode/local/adoption-invites.json`：关窗重开后卡片与保存快照不变；重开时重读项目根计数，
 *   不一致时显式提示「保存后清单有变化」而不篡改保存快照数字；
 * - 三个动作：
 *   1. 「讨论下一步任务书」：经 T08a `seedTaskDraftIfEmpty` 原地播种（把正式版本接入 `appendUpstreamAcceptance` 的 `resultVersion` 并写入仅摘要边界），同时将主对话开场白填入输入框；
 *   2. 「确认开工」：经 T09 / T10 `useStepKickoff` + `KickoffHost` 进入 S07，不绕过任何决策/预检/上游门槛；
 *   3. 「稍后」：仅标记已处理并收起，不写任务书或工作区；任一动作点击后均标记为已处理，关窗重开不再弹出。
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
  const [factsDrift, setFactsDrift] = useState<AdoptionFactsDriftCheck>({
    changed: false,
    notice: "",
  });
  const [titlesExpanded, setTitlesExpanded] = useState(true);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [kickoffSessionInviteId, setKickoffSessionInviteId] = useState<string | null>(null);

  const currentRootRef = useRef<string | null>(null);
  currentRootRef.current = researchRoot;
  const loadSeqRef = useRef(0);
  const busyRef = useRef(false);

  const kickoff = useStepKickoff({
    projectPath: researchRoot ?? cwd ?? "",
  });

  const kickoffFlowOpen = Boolean(
    kickoff.s07State ||
      kickoff.dialogState ||
      kickoff.taskWriteFailure ||
      kickoff.kickoffError ||
      kickoff.startingIndex !== null,
  );

  // 当通过「确认开工」进入的 S07 / 确认弹层完全结束或关闭后，释放本挂载内的宿主占位
  useEffect(() => {
    if (kickoffSessionInviteId && !kickoffFlowOpen && !actionBusy) {
      setKickoffSessionInviteId(null);
    }
  }, [kickoffSessionInviteId, kickoffFlowOpen, actionBusy]);

  // 校验当前主对话属于已登记科研项目
  useEffect(() => {
    let alive = true;
    if (!isMainChatKey || !cwd) {
      setResearchRoot(null);
      setInvite(null);
      setFactsDrift({ changed: false, notice: "" });
      setKickoffSessionInviteId(null);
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

    if (!activeInv || !activeInv.nextStepName || activeInv.handledAction) {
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
  }, [researchRoot, active, humanTasksTick, reloadActiveInvite]);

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

  const showCard = Boolean(researchRoot && (invite || (kickoffSessionInviteId && kickoffFlowOpen)));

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
    const targetRoot = researchRoot;
    const targetInvite = invite;
    try {
      setKickoffSessionInviteId(targetInvite.inviteId);
      await invoke("resolve_adoption_invite", {
        projectRoot: targetRoot,
        inviteId: targetInvite.inviteId,
        action: "kickoff",
      });
      await kickoff.openS07Choice({
        stepName: targetInvite.nextStepName ?? undefined,
      });
      if (currentRootRef.current && samePath(currentRootRef.current, targetRoot, IS_WINDOWS)) {
        setInvite(null);
      }
      notifyAdoptionInviteChanged(targetRoot);
    } catch (reason) {
      setKickoffSessionInviteId(null);
      setActionError(`打开开工确认失败：${String(reason)}`);
    } finally {
      busyRef.current = false;
      setActionBusy(false);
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

  if (!invite && kickoffSessionInviteId && kickoffFlowOpen) {
    return (
      <div
        data-adoption-kickoff-host="1"
        className="relative z-10 shrink-0 px-4 pt-2"
      >
        <div className="ccode-chat-column mx-auto w-full">
          <KickoffHost controller={kickoff} />
        </div>
      </div>
    );
  }

  if (!invite) return null;

  const headline = formatAdoptionInviteHeadline(invite);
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
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="shrink-0 rounded bg-inset px-1.5 py-0.5 text-micro font-medium text-l3">
                  Mesa
                </span>
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-ok-bg/40 px-2 py-0.5 text-micro font-medium text-ok-text">
                  <CheckCircle2 size={11} aria-hidden="true" />
                  已保存
                </span>
                <span
                  data-adoption-formal-version="1"
                  className="font-mono text-micro text-l3"
                >
                  正式版本：{versionBadge || invite.versionId}
                </span>
              </div>
              <p data-adoption-invite-headline="1" className="text-sm font-medium text-l1">
                {headline}
              </p>
            </div>
          </div>

          {isSearchFacts ? (
            <div
              data-adoption-saved-counts="1"
              className="flex flex-wrap items-center gap-2 text-micro text-l2"
            >
              <span className="rounded-md border border-hairline bg-canvas/80 px-2 py-0.5 tabular-nums">
                纳入 <strong className="font-medium text-l1">{invite.facts.includedCount ?? 0}</strong> 篇
              </span>
              <span className="rounded-md border border-hairline bg-canvas/80 px-2 py-0.5 tabular-nums">
                有全文 <strong className="font-medium text-l1">{invite.facts.fulltextCount ?? 0}</strong> 篇
              </span>
              <span className="rounded-md border border-hairline bg-canvas/80 px-2 py-0.5 tabular-nums">
                仅摘要 <strong className="font-medium text-l1">{abstractCount}</strong> 篇
              </span>
            </div>
          ) : invite.facts.artifactFacts.length > 0 ? (
            <div
              data-adoption-saved-counts="1"
              className="flex flex-wrap items-center gap-2 text-micro text-l2"
            >
              {invite.facts.artifactFacts.map((fact, idx) => (
                <span
                  key={idx}
                  className="rounded-md border border-hairline bg-canvas/80 px-2 py-0.5"
                >
                  {fact}
                </span>
              ))}
            </div>
          ) : null}

          {factsDrift.changed && (
            <div
              data-adoption-counts-drift="1"
              role="status"
              className="flex items-start gap-1.5 rounded-lg border border-warn-border bg-warn-bg/30 px-2.5 py-1.5 text-micro text-warn-text"
            >
              <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span>{factsDrift.notice}</span>
            </div>
          )}

          {abstractCount > 0 && (
            <div
              data-adoption-abstract-boundary="1"
              className="rounded-lg border border-hairline bg-inset/50 px-2.5 py-2 text-micro text-l2 space-y-1.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-warn-text">
                  {formatAbstractOnlyBoundaryLead(abstractCount)}
                </span>
                {abstractTitles.length > 0 && (
                  <button
                    type="button"
                    data-adoption-abstract-toggle="1"
                    aria-expanded={titlesExpanded}
                    onClick={() => setTitlesExpanded((v) => !v)}
                    className={quietActionClass}
                  >
                    {titlesExpanded ? (
                      <ChevronDown size={12} className="mr-0.5 inline" aria-hidden="true" />
                    ) : (
                      <ChevronRight size={12} className="mr-0.5 inline" aria-hidden="true" />
                    )}
                    {titlesExpanded ? "收起题名" : `展开题名（${abstractTitles.length} 篇）`}
                  </button>
                )}
              </div>
              {titlesExpanded && abstractTitles.length > 0 && (
                <ul
                  data-adoption-abstract-titles="1"
                  className="list-disc space-y-0.5 pl-4 text-l2"
                >
                  {abstractTitles.map((title, idx) => (
                    <li key={`${idx}-${title}`} className="break-words">
                      {title}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {actionError && <NoticeBar tone="err">{actionError}</NoticeBar>}

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-adoption-action="discuss"
              disabled={actionBusy}
              onClick={() => void handleDiscussNextStep()}
              className={primaryActionClass}
            >
              {actionBusy ? "准备中…" : "讨论下一步任务书"}
            </button>
            <button
              type="button"
              data-adoption-action="kickoff"
              disabled={actionBusy || kickoff.startingIndex !== null}
              onClick={() => void handleConfirmKickoff()}
              className={secondaryActionClass}
            >
              确认开工
            </button>
            <button
              type="button"
              data-adoption-action="later"
              disabled={actionBusy}
              onClick={() => void handleLater()}
              className={secondaryActionClass}
            >
              稍后
            </button>
          </div>

          <KickoffHost controller={kickoff} />
        </section>
      </div>
    </div>
  );
}
