import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { discussOpeningPrompt } from "../discuss-prompt";
import { packDeskPaneCount } from "../expert-teams";
import { IS_WINDOWS } from "../hotkeys";
import { addPackToProject } from "../pack-add";
import { samePath } from "../path-utils";
import { isSettingPlaceholder } from "../project-context";
import {
  conflictingTemplateSteps,
  firstAppendedStep,
  isTemplateAlreadyApplied,
  renameConflictingSteps,
} from "../pipeline-append";
import { pipelineStepsForTemplate } from "../pipeline-presets";
import { isProjectMainKeyFor } from "../quick-chat";
import {
  DEFAULT_RESEARCH_TOOLS,
  researchToolsFromSettings,
  settingsWithResearchTools,
  withResearchTools,
} from "../research-tools";
import { useAppStore } from "../store";
import {
  fallbackDraftRelPath,
  previewTaskDraft,
  seedTaskDraftIfEmpty,
} from "../task-draft-ops";
import { importedScriptsNote } from "../task-packs";
import { openPackDesk } from "../team-apply";
import type {
  AppendStepsResultDto,
  ProjectConfigDto,
  ProjectConfigReadDto,
  ProjectDto,
  ProjectStepDto,
  TaskPackDto,
} from "../types";
import { resolveProjectEntryRoute } from "../workspace-flow";
import type { ComposerSeed } from "./ChatComposer";
import { confirmDialog } from "./ConfirmDialog";
import { NoticeBar, quietActionClass } from "./PageFrame";
import TaskDraftInlineModal from "./TaskDraftInlineModal";
import ZoteroImportPanel from "./ZoteroImportPanel";
import KickoffHost from "./KickoffHost";
import { useStepKickoff } from "../use-step-kickoff";
import { appliedTemplateIds, nextSubmission, templateNameOfStep } from "../template-flow";
import { startPointOfStep, startStepIndex } from "../start-points";
import { consumeTemplateStart, subscribeTemplateStart, type PendingTemplateStart } from "../template-start-request";
import { useFoldAfterReply } from "../use-fold-after-reply";
import { useTemplateSettingsForm } from "../use-template-settings-form";
import { planReviewEntry } from "../review-entry-routing";
import { readReviewEntryProject } from "../review-entry-project";
import { onboardingInvitation, restoreOnboarding, saveOnboarding, type PostApplyInviteState } from "../research-onboarding";
import { flowPosition, isReviewOnlyFlow, type FlowStepRef } from "../flow-resume";
import FlowResumeRow from "./FlowResumeRow";
import ReviewEntryStart from "./ReviewEntryStart";
import ResearchInviteCard from "./ResearchInviteCard";
import ResearchTemplateSettingsCard from "./ResearchTemplateSettingsCard";
import ResearchTemplateStarter from "./ResearchTemplateStarter";


/**
 * 科研项目主对话空态设定卡与讨论邀请（T06，对应 docs/design-research-main-chat.md §04 S01/S02/S04、§06.A，验收 A12、A13）：
 * - 在已登记科研项目的空白 `project-main:` 主对话渲染；已有综述材料时优先给续接入口；
 * - 用户直接打字聊天不受阻断；点击「取消」或「先不设」只收起卡片，绝不写入 project.toml 或 TASK.md（A12）；
 * - 内置英文综述模板在首屏卡片与设定屏均明确标注「英文」，禁止选中文伪装；
 * - 应用使用同步 ref 锁防连击，检查已套用模板避免重复追加，保留既有课题主题，同一次后端调用原子落盘（A13）；
 * - 应用成功后原地切换为讨论邀请卡：「一起讨论」仅把开场白预填进主对话输入框（不自动发送），「稍后」收起。
 */
export default function ResearchMainStartCard({
  cwd,
  tabId = null,
  reuseKey = null,
  onSeedInsert,
  onActiveChange,
  started = false,
  quiet = false,
  lastUserKey = null,
}: {
  cwd?: string | null;
  tabId?: string | null;
  reuseKey?: string | null;
  onSeedInsert: (seed: string | ComposerSeed | null) => void;
  /** 通知父级空态区当前是否由科研设定卡/邀请卡接管（接管时替换用量概览卡并开启滚动） */
  onActiveChange?: (active: boolean) => void;
  /** 已经聊开：卡片挂在对话末尾，只在有事要接着办时出现 */
  started?: boolean;
  /** 上方已有「下一步」邀请：这张先让位 */
  quiet?: boolean;
  /** 最后一条你说的话；消息还没读出来给 undefined */
  lastUserKey?: string | null;
}) {
  const projectsVersion = useAppStore((s) => s.projectsVersion);
  const storeReuseKey = useAppStore((s) =>
    tabId ? (s.terminalRunInputs.find((r) => r.tabId === tabId)?.reuseKey ?? null) : null,
  );
  const effectiveReuseKey = reuseKey ?? storeReuseKey;

  const [eligibleProject, setEligibleProject] = useState<ProjectDto | null>(null);
  const [hasExistingSteps, setHasExistingSteps] = useState<boolean | null>(null);
  const [steps, setSteps] = useState<ProjectStepDto[]>([]);
  const stepNames = steps.map((step) => step.name);
  const [projectLines, setProjectLines] = useState<string[]>([]);
  /** 步骤已经在别处套好：设定屏只补填设定，不再追加步骤 */
  const [settingsOnly, setSettingsOnly] = useState(false);
  /** 补完设定接着邀请哪一步（接在后面的一段不是从第 1 步起） */
  const settingsStepRef = useRef<ProjectStepDto | undefined>(undefined);
  /** 人主动要的卡（/模板、AI 模板卡、接着投稿）：不让位、不管原来有没有别的引导，取消后回到原来那张 */
  const [request, setRequestState] = useState<PendingTemplateStart | null>(null);
  const requestRef = useRef<PendingTemplateStart | null>(null);
  const setRequest = (next: PendingTemplateStart | null) => {
    requestRef.current = next;
    setRequestState(next);
  };
  const savedTopicRef = useRef("");
  const rootRef = useRef<HTMLDivElement>(null);
  const [checkDone, setCheckDone] = useState(false);
  const [reviewEntry, setReviewEntry] = useState<{ path: string; inventory: Awaited<ReturnType<typeof readReviewEntryProject>> } | null>(null);
  const [reviewTaskId, setReviewTaskId] = useState("");
  const [reviewProbe, setReviewProbe] = useState(0);
  const [reviewProbeError, setReviewProbeError] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [moreTemplatesOpen, setMoreTemplatesOpen] = useState(false);
  const [packs, setPacks] = useState<TaskPackDto[]>([]);
  // S02 展开的模板与设定填写状态
  const form = useTemplateSettingsForm();
  const { selectedTpl, submissionMode, submissionRound, topic, topicEditedRef } = form;
  const [tools, setTools] = useState({ ...DEFAULT_RESEARCH_TOOLS });

  // 应用锁、错误与已套用提示、S04 邀请态
  const [busy, setBusy] = useState<string | null>(null);
  const applyingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [alreadyAppliedMsg, setAlreadyAppliedMsg] = useState<string | null>(null);
  const [importStage, setImportStage] = useState<"zotero" | "local" | null>(null);
  const [importCompleted, setImportCompleted] = useState(false);
  const [invitation, setInvitation] = useState<PostApplyInviteState | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [discussBusy, setDiscussBusy] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const discussingRef = useRef(false);
  const [finished, setFinished] = useState(false);
  const loadSeqRef = useRef(0);
  const currentCwd = useRef(cwd);
  currentCwd.current = cwd;

  // 切换目录时重置局部状态，防止上个项目的表单或迟到响应串入
  useEffect(() => {
    form.reset();
    setSettingsOnly(false);
    settingsStepRef.current = undefined;
    setRequest(null);
    setReviewEntry(null);
    setReviewTaskId("");
    setReviewProbeError(null);
    setCollapsed(false);
    setMoreTemplatesOpen(false);
    setError(null);
    setAlreadyAppliedMsg(null);
    setImportStage(null);
    setImportCompleted(false);
    setInvitation(null);
    setPreviewOpen(false);
    setDiscussBusy(false);
    setInviteError(null);
    discussingRef.current = false;
    setFinished(false);
    setBusy(null);
    applyingRef.current = false;
  }, [cwd]);

  // 识别科研主对话并预填已有课题设定
  useEffect(() => {
    const seq = ++loadSeqRef.current;
    if (!cwd || !effectiveReuseKey || !effectiveReuseKey.startsWith("project-main:")) {
      setEligibleProject(null);
      setHasExistingSteps(null);
      setCheckDone(true);
      return;
    }
    setCheckDone(false);
    void (async () => {
      try {
        const rawList = await invoke<ProjectDto[] | null>("list_projects");
        if (loadSeqRef.current !== seq) return;
        const list = Array.isArray(rawList) ? rawList : [];
        const hit = list.find((p) => samePath(p.path, cwd, IS_WINDOWS)) ?? null;
        if (
          !hit ||
          resolveProjectEntryRoute(hit).workKind !== "research" ||
          !isProjectMainKeyFor(effectiveReuseKey, hit.path, IS_WINDOWS)
        ) {
          setEligibleProject(null);
          setHasExistingSteps(null);
          setCheckDone(true);
          return;
        }
        const read = await invoke<ProjectConfigReadDto>("read_project_config", {
          path: hit.path,
        });
        if (loadSeqRef.current !== seq) return;
        setEligibleProject(hit);
        setHasExistingSteps((read?.config?.steps?.length ?? 0) > 0);
        setSteps(read?.config?.steps ?? []);
        setProjectLines(read?.config?.settings ?? []);
        setTools(researchToolsFromSettings(read?.config?.settings ?? []));
        const savedTopic = read?.config?.topic?.trim() ?? "";
        savedTopicRef.current = savedTopic;
        if (savedTopic && !topicEditedRef.current) {
          form.setTopic(savedTopic);
        }
        const savedLit = (read?.config?.litSource ?? "").trim();
        if (savedLit && savedLit !== "search") {
          form.setChosenLitSource((prev) => prev || savedLit);
        }
        let probedInventory: Awaited<ReturnType<typeof readReviewEntryProject>> | null = null;
        let probeErr: string | null = null;
        try {
          probedInventory = await readReviewEntryProject(hit.path, IS_WINDOWS, read.config);
        } catch (reason) {
          probeErr = `读取综述材料失败：${String(reason)}`;
        }
        if (loadSeqRef.current !== seq) return;
        setReviewEntry(probedInventory ? { path: hit.path, inventory: probedInventory } : null);
        setReviewProbeError(probeErr);
        const onboarding = await restoreOnboarding(hit, read.config, { inventory: probedInventory, probeFailed: Boolean(probeErr), chatStarted: started });
        if (loadSeqRef.current !== seq) return;
        if (onboarding && !requestRef.current) {
          // 收起过的邀请不因项目刷新又弹出来；别处新套的一段要接着出
          if (!onboarding.parked) setFinished(false);
          if (onboarding.importStage) setImportStage(onboarding.importStage);
          if (onboarding.settingsTemplateId) {
            const step = onboarding.invitation.firstStep;
            // 正在填的这张不因项目刷新被清空
            if (settingsStepRef.current?.name !== step?.name) {
              settingsStepRef.current = step;
              openTemplateSettings(onboarding.settingsTemplateId, read.config.settings ?? []);
            }
            setSettingsOnly(true);
          } else setInvitation(onboarding.invitation);
        }
        setCheckDone(true);
      } catch {
        if (loadSeqRef.current !== seq) return;
        setEligibleProject(null);
        setHasExistingSteps(null);
        setCheckDone(true);
      }
    })();
  }, [cwd, effectiveReuseKey, projectsVersion, reviewProbe]);

  // 展开「更多」时懒加载自定义任务包
  useEffect(() => {
    if (!moreTemplatesOpen || !eligibleProject) return;
    let stale = false;
    invoke<TaskPackDto[]>("list_task_packs")
      .then((list) => {
        if (!stale && Array.isArray(list)) setPacks(list);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [moreTemplatesOpen, eligibleProject]);

  // 接住「打开模板设定」：项目认出来以后再开，免得主题和已定设定还没读到
  useEffect(() => {
    if (!eligibleProject || !checkDone || !cwd || !samePath(eligibleProject.path, cwd, IS_WINDOWS)) return;
    const take = () => {
      if (applyingRef.current) return;
      const next = consumeTemplateStart(eligibleProject.path, IS_WINDOWS);
      if (!next) return;
      setRequest(next);
      setSettingsOnly(false);
      settingsStepRef.current = undefined;
      setCollapsed(false);
      setError(null);
      setAlreadyAppliedMsg(null);
      form.closeTemplate();
      if (next.templateId) {
        form.openTemplate(next.templateId, projectLines, nextSubmission(steps, next.submissionMode));
      }
      const topicFromTalk = next.topic?.trim();
      if (topicFromTalk && (next.topicTyped || !savedTopicRef.current)) form.editTopic(topicFromTalk);
    };
    take();
    return subscribeTemplateStart(take);
  });
  useEffect(() => {
    if (request) rootRef.current?.scrollIntoView?.({ block: "start" });
  }, [request]);

  const isPendingMainCheck =
    Boolean(cwd && effectiveReuseKey?.startsWith("project-main:")) && !checkDone;
  const inventory = reviewEntry && cwd && samePath(reviewEntry.path, cwd, IS_WINDOWS) ? reviewEntry.inventory : null;
  const reviewTasks = inventory ? [...inventory.activeTasks, ...inventory.otherTasks].filter((task) => task.stage) : [];
  const selectedTask = reviewTasks.find((task) => task.id === reviewTaskId);
  const plannedReview = inventory ? planReviewEntry({ ...inventory, selectedTask, intent: "write-review" }) : null;
  // 综述按阶段和材料接续；别的流程按自己的步骤走到哪接续
  const position = inventory && !isReviewOnlyFlow(steps)
    ? flowPosition({ steps, settings: projectLines, workspaces: inventory.projectWorkspaces, projectRoot: reviewEntry!.path, isWindows: IS_WINDOWS })
    : null;
  const flowToResume = position && (position.active.length > 0 || (position.saved > 0 && position.next)) ? position : null;
  const canResume = isReviewOnlyFlow(steps) ? plannedReview?.kind === "resume-evidence" : Boolean(flowToResume);
  const showCard = Boolean(eligibleProject && cwd && samePath(eligibleProject.path, cwd, IS_WINDOWS)) && (Boolean(request) || !finished && !quiet) &&
    (Boolean(request) || Boolean(importStage) || Boolean(invitation) || settingsOnly || (!started && (Boolean(reviewProbeError) || hasExistingSteps === false || canResume)));
  const guideStep = settingsOnly ? settingsStepRef.current : invitation?.firstStep;
  const guideKey = request ? `request-${request.seq}` : guideStep && `${guideStep.name}|${settingsOnly ? "settings" : "invite"}`;
  const { folded, unfold } = useFoldAfterReply(
    showCard && eligibleProject && guideKey ? `${eligibleProject.path}|${guideKey}` : null,
    lastUserKey,
  );

  useEffect(() => {
    onActiveChange?.(showCard || (isPendingMainCheck && !quiet));
  }, [onActiveChange, showCard, isPendingMainCheck, quiet]);

  useEffect(() => {
    return () => {
      onActiveChange?.(false);
    };
  }, [onActiveChange]);

  const kickoff = useStepKickoff({
    projectPath: eligibleProject?.path ?? cwd ?? "",
    project: eligibleProject,
    background: true,
    onKickoffSucceeded: () => {
      if (eligibleProject && invitation) saveOnboarding(eligibleProject, invitation.firstStep, invitation.templateName, "done");
      setPreviewOpen(false);
      setImportStage(null);
      setImportCompleted(false);
      setInvitation(null);
      setFinished(true);
    },
  });

  if (!showCard || !eligibleProject) return null;
  // 空项目没有东西可接续：设定屏自己就是起点
  const resumePlan = plannedReview?.kind === "new-template" ? null : plannedReview;
  const reviewStart = (resumePlan || reviewProbeError) && (
    <ReviewEntryStart plan={resumePlan} root={eligibleProject.path} onSeed={onSeedInsert}
      reviewTasks={reviewTasks} selectedTaskId={reviewTaskId} onSelectTask={setReviewTaskId}
      probeError={reviewProbeError}
      onRetryProbe={() => { setReviewProbeError(null); setReviewProbe((n) => n + 1); }} />
  );

  function openTemplateSettings(templateId: string, settled: readonly string[] = projectLines) {
    if (applyingRef.current || busy !== null || !form.openTemplate(templateId, settled, nextSubmission(steps))) return;
    setError(null);
    setAlreadyAppliedMsg(null);
    setCollapsed(false);
  }

  function cancelWithoutWrite() {
    if (applyingRef.current || busy !== null) return;
    if (settingsOnly) {
      void showInvitationAfterSettings(topic.trim());
      return;
    }
    form.closeTemplate();
    setError(null);
    setAlreadyAppliedMsg(null);
    if (request && (started || hasExistingSteps)) {
      // 原来还有没办完的引导就接着出
      setRequest(null);
      setReviewProbe((n) => n + 1);
      return;
    }
    setRequest(null);
    setCollapsed(true);
  }


  async function showInvitationAfterSettings(savedTopic: string, importNext: "zotero" | "local" | null = null) {
    if (!eligibleProject || !selectedTpl) return;
    const { step } = await resolveInviteConfigAndStep(eligibleProject.path, onboardingInvitation(selectedTpl.name, settingsStepRef.current, savedTopic));
    saveOnboarding(eligibleProject, step, selectedTpl.name, importNext ?? "discussion");
    setInvitation(onboardingInvitation(selectedTpl.name, step, savedTopic));
    setImportStage(importNext);
    setImportCompleted(false);
    setSettingsOnly(false);
    settingsStepRef.current = undefined;
    form.closeTemplate();
    setError(null);
    setInviteError(null);
  }

  /** 步骤已经在项目里：只补设定、主题和文献来源；步骤原样写回，仅按所选来源换挂工具 */
  async function saveSettingsForAppliedSteps(config: ProjectConfigDto) {
    if (!eligibleProject || !selectedTpl) return;
    const savedTools = researchToolsFromSettings(config.settings);
    const startStep = form.startPoint ? config.steps[startStepIndex(config.steps, form.startPoint)] : undefined;
    if (startStep) settingsStepRef.current = startStep;
    const chosenLitSource = startStep ? "" : form.chosenLitSource;
    const source = chosenLitSource || (config.litSource ?? "").trim() || "search";
    const nextTopic = topicEditedRef.current ? topic.trim() : "";
    await invoke<AppendStepsResultDto>("apply_pipeline_template", {
      projectRoot: eligibleProject.path,
      steps: config.steps.map((s) => withResearchTools(s, savedTools, config.artifactDir, source)),
      projectSettings: settingsWithResearchTools(form.filledSettings(selectedTpl, startStep?.name), savedTools),
      strategy: "replace",
      topic: nextTopic || null,
      submissionMode: config.submissionMode ?? null,
      submissionRound: config.submissionRound ?? null,
      litSource: chosenLitSource || null,
    });
    await showInvitationAfterSettings(
      nextTopic || (config.topic ?? "").trim(),
      chosenLitSource === "zotero" ? "zotero" : chosenLitSource === "folder" ? "local" : null,
    );
    applyingRef.current = false;
    setBusy(null);
    useAppStore.getState().bumpProjectsVersion();
  }

  async function applySelectedTemplate() {
    if (!selectedTpl || !eligibleProject || applyingRef.current || busy !== null) return;
    applyingRef.current = true;
    setBusy(selectedTpl.id);
    setError(null);
    setAlreadyAppliedMsg(null);
    const projectPath = eligibleProject.path;
    const tpl = selectedTpl;
    try {
      const submission = tpl.id === "submission-rebuttal";
      const mode = submission ? submissionMode : undefined;
      const round = Math.max(1, Math.floor(submissionRound));
      const current = await invoke<ProjectConfigReadDto>("read_project_config", {
        path: projectPath,
      });
      if (settingsOnly) {
        await saveSettingsForAppliedSteps(current.config);
        return;
      }
      const rawSteps = pipelineStepsForTemplate(tpl, mode ?? "initial", round);
      if (isTemplateAlreadyApplied(current.config.steps, rawSteps)) {
        setAlreadyAppliedMsg(`该项目已套用「${tpl.name}」，无需重复添加步骤。`);
        applyingRef.current = false;
        setBusy(null);
        return;
      }
      const savedTools = current.config.steps.length
        ? researchToolsFromSettings(current.config.settings)
        : tools;
      const startAt = form.startPoint ? Math.max(0, startStepIndex(rawSteps, form.startPoint)) : 0;
      // 从中间做起就不再检索，文献来源不问也不记
      const chosenLitSource = startAt > 0 ? "" : form.chosenLitSource;
      const effectiveLitSource =
        chosenLitSource || (current.config.litSource ?? "").trim() || "search";
      let steps = rawSteps.map((s) =>
        withResearchTools(s, savedTools, current.config.artifactDir, effectiveLitSource),
      );
      const conflicts = conflictingTemplateSteps(current.config.steps, steps);
      if (conflicts.length) {
        if (
          !(await confirmDialog(
            `已有同名步骤：${conflicts.join("、")}。保留旧的，新的改名追加？`,
            { confirmText: "改名追加" },
          ))
        ) {
          applyingRef.current = false;
          setBusy(null);
          return;
        }
        steps = renameConflictingSteps(current.config.steps, steps, tpl.name);
      }

      const projectSettings = settingsWithResearchTools(form.filledSettings(tpl, startAt > 0 ? steps[startAt]?.name : undefined), savedTools);
      const existingSavedTopic = current.config.topic?.trim() ?? "";
      const topicArg = topicEditedRef.current
        ? topic.trim() || (existingSavedTopic ? existingSavedTopic : null)
        : null;
      const litSourceArg = chosenLitSource || null;

      const applied = await invoke<AppendStepsResultDto>("apply_pipeline_template", {
        projectRoot: projectPath,
        steps,
        projectSettings,
        strategy: "append",
        topic: topicArg,
        submissionMode: submission ? mode ?? "initial" : null,
        submissionRound: submission && mode === "revision" ? round : null,
        litSource: litSourceArg,
      });

      const effectiveTopic = (topicArg ?? existingSavedTopic).trim();
      const nextImportStage: "zotero" | "local" | null =
        chosenLitSource === "zotero"
          ? "zotero"
          : chosenLitSource === "folder"
            ? "local"
            : null;
      const firstStep = firstAppendedStep(steps.slice(startAt), applied) ?? steps[startAt];
      setProjectLines((lines) => [...lines, ...projectSettings]);
      saveOnboarding(eligibleProject, firstStep, tpl.name, nextImportStage ?? "discussion");
      setRequest(null);
      setFinished(false);
      form.closeTemplate();
      setImportStage(nextImportStage);
      setImportCompleted(false);
      setInvitation(onboardingInvitation(tpl.name, firstStep, effectiveTopic));
      setInviteError(null);
      setHasExistingSteps(true);
      setSteps([...current.config.steps, ...steps]);
      applyingRef.current = false;
      setBusy(null);
      useAppStore.getState().bumpProjectsVersion();
    } catch (reason) {
      setError(String(reason));
      applyingRef.current = false;
      setBusy(null);
    }
  }

  async function applyCustomPack(pack: TaskPackDto) {
    if (!eligibleProject || applyingRef.current || busy !== null) return;
    const projectPath = eligibleProject.path;
    if (packDeskPaneCount(pack)) {
      try {
        await openPackDesk(pack, projectPath);
      } catch (reason) {
        setError(String(reason));
      }
      return;
    }
    const note = importedScriptsNote(pack);
    if (note && !(await confirmDialog(note, { confirmText: "看过了，继续" }))) return;
    applyingRef.current = true;
    setBusy(pack.id);
    setError(null);
    setAlreadyAppliedMsg(null);
    try {
      const current = await invoke<ProjectConfigReadDto>("read_project_config", {
        path: projectPath,
      });
      if (isTemplateAlreadyApplied(current.config.steps, pack.steps)) {
        setAlreadyAppliedMsg(`该项目已套用「${pack.name}」，无需重复添加步骤。`);
        applyingRef.current = false;
        setBusy(null);
        return;
      }
      const existingSavedTopic = current.config.topic?.trim() ?? "";
      const effectiveTopic = topicEditedRef.current
        ? topic.trim() || existingSavedTopic
        : existingSavedTopic;
      const added = await addPackToProject({
        projectPath,
        pack,
        tools,
        topic: effectiveTopic,
        scriptsReviewed: Boolean(note),
      });
      const firstStep = firstAppendedStep(pack.steps, added) ?? pack.steps[0];
      saveOnboarding(eligibleProject, firstStep, pack.name, "discussion");
      setRequest(null);
      setFinished(false);
      setInvitation(onboardingInvitation(pack.name, firstStep, effectiveTopic));
      setSteps([...current.config.steps, ...pack.steps]);
      setInviteError(null);
      setHasExistingSteps(true);
      applyingRef.current = false;
      setBusy(null);
      useAppStore.getState().bumpProjectsVersion();
    } catch (reason) {
      setError(String(reason));
      applyingRef.current = false;
      setBusy(null);
    }
  }

  async function resolveInviteConfigAndStep(
    projectPath: string,
    inv: PostApplyInviteState,
  ): Promise<{ cfg: ProjectConfigDto; step: ProjectStepDto | undefined }> {
    const latest = await invoke<ProjectConfigReadDto | null>("read_project_config", {
      path: projectPath,
    });
    const cfg: ProjectConfigDto = latest?.config ?? {
      topic: inv.topic || undefined,
      settings: [],
      artifactDir: "artifacts",
      resources: [],
      steps: inv.firstStep ? [inv.firstStep] : [],
      litSource: "search",
      workMode: "research",
    };
    const step =
      (inv.firstStep?.name
        ? cfg.steps.find((s) => s.name === inv.firstStep?.name)
        : undefined) ??
      cfg.steps[0] ??
      inv.firstStep;
    return { cfg, step };
  }

  /** 收起邀请但不当作办完：下次打开空的主对话还会出现 */
  function closeInvitation(inv: PostApplyInviteState) {
    if (eligibleProject) saveOnboarding(eligibleProject, inv.firstStep, inv.templateName, "parked");
    setPreviewOpen(false);
    setImportStage(null);
    setImportCompleted(false);
    setInvitation(null);
    setFinished(true);
  }

  async function startDiscussInMainChat(inv: PostApplyInviteState) {
    if (!eligibleProject || discussingRef.current || discussBusy) return;
    discussingRef.current = true;
    setDiscussBusy(true);
    setInviteError(null);
    const projectPath = eligibleProject.path;
    try {
      const { cfg, step } = await resolveInviteConfigAndStep(projectPath, inv);
      if (!currentCwd.current || !samePath(currentCwd.current, projectPath, IS_WINDOWS)) return;
      let prompt = inv.fallbackPrompt;
      if (step) {
        let relPath = fallbackDraftRelPath(step);
        await seedTaskDraftIfEmpty(projectPath, step, cfg, {
          onResolvedRelPath: (p) => {
            if (p) relPath = p;
          },
        });
        const effectiveTopic = (cfg.topic ?? inv.topic ?? "").trim();
        prompt = discussOpeningPrompt({
          stepName: step.name,
          relPath,
          workspaceName: step.workspaceName,
          openSettings: (cfg.settings ?? []).filter((line) => isSettingPlaceholder(line)),
          projectSettings: cfg.settings ?? [],
          seeds: step.discussionSeeds,
          surface: "main-chat",
          topic: effectiveTopic || null,
        });
      }
      if (!currentCwd.current || !samePath(currentCwd.current, projectPath, IS_WINDOWS)) return;
      setPreviewOpen(false);
      setImportStage(null);
      setImportCompleted(false);
      setInvitation(null);
      setFinished(true);
      discussingRef.current = false;
      setDiscussBusy(false);
      onSeedInsert(prompt);
      saveOnboarding(eligibleProject, inv.firstStep, inv.templateName, "parked");
    } catch (reason) {
      setInviteError(`任务书准备失败：${String(reason)}`);
      discussingRef.current = false;
      setDiscussBusy(false);
    }
  }

  // 人没理卡片、接着聊了：收成一行挂在末尾，点「继续」再展开
  if (started && folded && guideKey && !kickoff.s07State && !discussBusy && busy === null) {
    return (
      <div data-research-main-folded="1" className="mt-4 flex w-full items-center gap-2 px-1 text-xs text-l3">
        <span className="min-w-0 flex-1 truncate">
          {form.selectedTpl ? `「${form.selectedTpl.name}」的设定还没填` : request ? "模板还没选" : `下一步「${guideStep?.name}」还没开始`}
        </span>
        <button type="button" onClick={unfold} className={quietActionClass}>继续</button>
        <button
          type="button"
          onClick={() => {
            if (request) return cancelWithoutWrite();
            const templateName = settingsOnly ? form.selectedTpl?.name : invitation?.templateName;
            saveOnboarding(eligibleProject, guideStep, templateName ?? "", "parked");
            setFinished(true);
          }}
          className={quietActionClass}
        >
          收起
        </button>
      </div>
    );
  }

  // S03 + S04：选 Zotero 或本地资料时先出 S03 原地导入，导入完成或点击跳过后再展示 S04 讨论邀请
  if (!request && (importStage || invitation)) {
    const showInviteNow = Boolean(invitation) && (!importStage || importCompleted);
    const inviteStepName = invitation?.firstStep?.name?.trim() || "第一步";
    return (
      <div className={`mx-auto w-full space-y-3 ${started ? "mt-5" : ""}`}>
        {importStage && (
          <ZoteroImportPanel
            projectPath={eligibleProject.path}
            initialMode={importStage}
            onSkip={() => {
              if (invitation) saveOnboarding(eligibleProject, invitation.firstStep, invitation.templateName, "discussion");
              setImportStage(null);
              setImportCompleted(false);
            }}
            onImported={() => {
              if (invitation) saveOnboarding(eligibleProject, invitation.firstStep, invitation.templateName, "discussion");
              setImportCompleted(true);
            }}
          />
        )}
        {showInviteNow && invitation && (
          <ResearchInviteCard
            invitation={invitation}
            stepIndex={stepNames.indexOf(inviteStepName)}
            stepCount={stepNames.length}
            startPoint={startPointOfStep(projectLines, invitation.firstStep)}
            busy={discussBusy}
            starting={kickoff.startingIndex !== null}
            choosing={kickoff.s07State !== null}
            error={inviteError}
            onDiscuss={() => void startDiscussInMainChat(invitation)}
            onStart={() => void kickoff.openS07Choice({ stepIndex: 0, stepName: invitation.firstStep?.name })}
            onPreview={() => setPreviewOpen(true)}
            onLater={() => closeInvitation(invitation)}
          >
            <KickoffHost controller={kickoff} embedded />
            <TaskDraftInlineModal
              open={previewOpen}
              readOnly
              projectPath={eligibleProject.path}
              stepName={inviteStepName}
              onLoadTaskMd={async () => {
                const { cfg, step } = await resolveInviteConfigAndStep(
                  eligibleProject.path,
                  invitation,
                );
                if (!step) return { text: "", revision: null };
                const loaded = await previewTaskDraft(eligibleProject.path, step, cfg);
                return { text: loaded.text, revision: loaded.revision };
              }}
              onClose={() => setPreviewOpen(false)}
            />
          </ResearchInviteCard>
        )}
      </div>
    );
  }

  // 已收起态：不占大块空间，不落盘，保留一键重新展开入口
  if (collapsed && !selectedTpl) {
    return (
      <div
        data-research-main-collapsed="1"
        className="mx-auto flex w-full items-center justify-between gap-2 px-1"
      >
        <span className="text-xs text-l3">没选模板，直接在下方聊</span>
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          className="rounded-md border border-hairline/75 bg-l1/[0.03] px-2.5 py-1 text-micro text-l2 transition-colors hover:border-hairline hover:bg-hover hover:text-l1"
        >
          选择研究模板
        </button>
      </div>
    );
  }

  // S02：原地展开所选模板的设定（主题、用途、写作语言、文献来源在前，其余折叠在「更多设定」）
  // 宽度由外层定（空态 45rem、开聊后对话列宽），与输入框对齐
  if (!request && (hasExistingSteps || started) && !selectedTpl) {
    if (isReviewOnlyFlow(steps) || !flowToResume) return <div className="mx-auto w-full">{reviewStart}</div>;
    const invite = ({ step }: FlowStepRef) =>
      setInvitation(onboardingInvitation(templateNameOfStep(step), step, savedTopicRef.current));
    return (
      <div className="mx-auto w-full">
        <FlowResumeRow
          position={flowToResume}
          busy={kickoff.startingIndex !== null || kickoff.s07State !== null}
          onContinue={({ step }) => void kickoff.openS07Choice({ stepName: step.name })}
          onNext={invite}
        >
          <KickoffHost controller={kickoff} embedded />
        </FlowResumeRow>
      </div>
    );
  }
  const card = form.selectedTpl ? (
      <ResearchTemplateSettingsCard
        form={form}
        settingsOnly={settingsOnly}
        busyId={busy}
        canApply={settingsOnly || form.selectedTpl.id !== "review" || Boolean(plannedReview)}
        alreadyAppliedMsg={alreadyAppliedMsg}
        error={error}
        resumeSlot={form.selectedTpl.id === "review" ? reviewStart : null}
        onBack={() => {
          form.closeTemplate();
          setError(null);
          setAlreadyAppliedMsg(null);
        }}
        onSwitchTemplate={(id) => openTemplateSettings(id)}
        onCancel={cancelWithoutWrite}
        onApply={() => void applySelectedTemplate()}
      />
  ) : (
    <ResearchTemplateStarter
      adding={Boolean(hasExistingSteps)}
      appliedIds={appliedTemplateIds(steps)}
      packs={packs}
      busyId={busy}
      moreOpen={moreTemplatesOpen}
      onToggleMore={() => setMoreTemplatesOpen((v) => !v)}
      onPick={(id) => openTemplateSettings(id)}
      onApplyPack={(pack) => void applyCustomPack(pack)}
      onPickJob={(job) => {
        onSeedInsert({ text: job.prompt, paths: [] });
        cancelWithoutWrite();
      }}
      onDismiss={cancelWithoutWrite}
      notice={<>
        {alreadyAppliedMsg && <NoticeBar tone="warn" className="mt-2.5">{alreadyAppliedMsg}</NoticeBar>}
        {error && <NoticeBar tone="err" className="mt-2.5">{error}</NoticeBar>}
      </>}
    />
  );
  return <div ref={rootRef} className={`mx-auto w-full ${started ? "mt-5" : ""}`}>{card}</div>;
}
