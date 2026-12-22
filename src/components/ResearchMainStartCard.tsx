import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ChevronDown, ChevronRight } from "lucide-react";
import { discussOpeningPrompt } from "../discuss-prompt";
import { packDeskPaneCount } from "../expert-teams";
import { IS_WINDOWS } from "../hotkeys";
import { addPackToProject } from "../pack-add";
import { samePath } from "../path-utils";
import { isSettingPlaceholder } from "../project-context";
import {
  conflictingTemplateSteps,
  isTemplateAlreadyApplied,
  renameConflictingSteps,
} from "../pipeline-append";
import {
  PIPELINE_TEMPLATES,
  UNTESTED_TEMPLATE_BADGE,
  UNTESTED_TEMPLATE_HINT,
  pipelineStepsForTemplate,
  settingsForTemplateApply,
  type PipelineTemplateDef,
  type SubmissionMode,
} from "../pipeline-presets";
import { isProjectMainKeyFor } from "../quick-chat";
import {
  DEFAULT_RESEARCH_TOOLS,
  researchToolsFromSettings,
  settingsWithResearchTools,
  withResearchTools,
} from "../research-tools";
import {
  LIT_SOURCE_CHOICES,
  MAIN_CHAT_PRIMARY_STARTERS,
  answerWithFollowUp,
  isSettingOptionHidden,
  parseSettingLine,
  partitionMainChatSettings,
} from "../setting-choices";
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
import {
  NoticeBar,
  fieldClass,
  primaryActionClass,
  quietActionClass,
  secondaryActionClass,
} from "./PageFrame";
import TaskDraftInlineModal from "./TaskDraftInlineModal";
import TemplateSettingFieldRow, { settingChoiceClass } from "./TemplateSettingFieldRow";
import ZoteroImportPanel from "./ZoteroImportPanel";
import KickoffHost from "./KickoffHost";
import { useStepKickoff } from "../use-step-kickoff";
import { planReviewEntry } from "../review-entry-routing";
import { readReviewEntryProject } from "../review-entry-project";
import { onboardingInvitation, restoreOnboarding, saveOnboarding, type PostApplyInviteState } from "../research-onboarding";
import ReviewEntryStart from "./ReviewEntryStart";

const PRIMARY_TEMPLATE_ID_SET = new Set<string>(
  MAIN_CHAT_PRIMARY_STARTERS.map((item) => item.templateId),
);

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
  resumeOnly = false,
}: {
  cwd?: string | null;
  tabId?: string | null;
  reuseKey?: string | null;
  onSeedInsert: (seed: string | ComposerSeed | null) => void;
  /** 通知父级空态区当前是否由科研设定卡/邀请卡接管（接管时替换用量概览卡并开启滚动） */
  onActiveChange?: (active: boolean) => void;
  resumeOnly?: boolean;
}) {
  const projectsVersion = useAppStore((s) => s.projectsVersion);
  const storeReuseKey = useAppStore((s) =>
    tabId ? (s.terminalRunInputs.find((r) => r.tabId === tabId)?.reuseKey ?? null) : null,
  );
  const effectiveReuseKey = reuseKey ?? storeReuseKey;

  const [eligibleProject, setEligibleProject] = useState<ProjectDto | null>(null);
  const [hasExistingSteps, setHasExistingSteps] = useState<boolean | null>(null);
  const [checkDone, setCheckDone] = useState(false);
  const [reviewEntry, setReviewEntry] = useState<{ path: string; inventory: Awaited<ReturnType<typeof readReviewEntryProject>> } | null>(null);
  const [reviewTaskId, setReviewTaskId] = useState("");
  const [reviewProbe, setReviewProbe] = useState(0);
  const [reviewProbeError, setReviewProbeError] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [moreTemplatesOpen, setMoreTemplatesOpen] = useState(false);
  const [packs, setPacks] = useState<TaskPackDto[]>([]);
  // S02 展开的模板与设定填写状态
  const [selectedTpl, setSelectedTpl] = useState<PipelineTemplateDef | null>(null);
  const [submissionMode, setSubmissionMode] = useState<SubmissionMode>("initial");
  const [submissionRound, setSubmissionRound] = useState(1);
  const [topic, setTopic] = useState("");
  const topicEditedRef = useRef(false);
  const [chosenLitSource, setChosenLitSource] = useState<string>("");
  const [extraLanguage, setExtraLanguage] = useState<string>("");
  const [answers, setAnswers] = useState<string[]>([]);
  const [customOpen, setCustomOpen] = useState<Record<number, boolean>>({});
  const [followUps, setFollowUps] = useState<Record<number, string>>({});
  const [moreSettingsOpen, setMoreSettingsOpen] = useState(false);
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
    setSelectedTpl(null);
    setReviewEntry(null);
    setReviewTaskId("");
    setReviewProbeError(null);
    setCollapsed(false);
    setMoreTemplatesOpen(false);
    setMoreSettingsOpen(false);
    setTopic("");
    topicEditedRef.current = false;
    setChosenLitSource("");
    setExtraLanguage("");
    setAnswers([]);
    setCustomOpen({});
    setFollowUps({});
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
        setTools(researchToolsFromSettings(read?.config?.settings ?? []));
        const savedTopic = read?.config?.topic?.trim() ?? "";
        if (savedTopic && !topicEditedRef.current) {
          setTopic(savedTopic);
        }
        const savedLit = (read?.config?.litSource ?? "").trim();
        if (savedLit && savedLit !== "search") {
          setChosenLitSource((prev) => prev || savedLit);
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
        const onboarding = await restoreOnboarding(hit, read.config, { inventory: probedInventory, probeFailed: Boolean(probeErr) });
        if (loadSeqRef.current !== seq) return;
        if (onboarding) {
          if (onboarding.importStage) setImportStage(onboarding.importStage);
          setInvitation(onboarding.invitation);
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

  const isPendingMainCheck =
    Boolean(cwd && effectiveReuseKey?.startsWith("project-main:")) && !checkDone;
  const inventory = reviewEntry && cwd && samePath(reviewEntry.path, cwd, IS_WINDOWS) ? reviewEntry.inventory : null;
  const reviewTasks = inventory ? [...inventory.activeTasks, ...inventory.otherTasks].filter((task) => task.stage) : [];
  const selectedTask = reviewTasks.find((task) => task.id === reviewTaskId);
  const plannedReview = inventory ? planReviewEntry({ ...inventory, selectedTask, intent: "write-review" }) : null;
  const showCard = Boolean(eligibleProject && cwd && samePath(eligibleProject.path, cwd, IS_WINDOWS)) && !finished &&
    (Boolean(importStage) || Boolean(invitation) || Boolean(reviewProbeError) || (!resumeOnly && (hasExistingSteps === false || plannedReview?.kind === "resume-evidence")));

  useEffect(() => {
    onActiveChange?.(showCard || isPendingMainCheck);
  }, [onActiveChange, showCard, isPendingMainCheck]);

  useEffect(() => {
    return () => {
      onActiveChange?.(false);
    };
  }, [onActiveChange]);

  const parsedSettings = useMemo(
    () => selectedTpl?.projectSettings?.map(parseSettingLine) ?? [],
    [selectedTpl],
  );
  const partition = useMemo(
    () =>
      selectedTpl
        ? partitionMainChatSettings(selectedTpl.id, parsedSettings)
        : { purposeIndex: -1, languageIndex: -1, moreIndices: [], fixedEnglish: false },
    [selectedTpl, parsedSettings],
  );

  const answersByQ = useMemo(() => {
    const map: Record<string, string> = {};
    for (let i = 0; i < parsedSettings.length; i += 1) {
      map[parsedSettings[i].q] = answers[i] ?? "";
    }
    return map;
  }, [parsedSettings, answers]);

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
  const reviewStart = (plannedReview || reviewProbeError) && (
    <ReviewEntryStart plan={plannedReview} root={eligibleProject.path} onSeed={onSeedInsert}
      reviewTasks={reviewTasks} selectedTaskId={reviewTaskId} onSelectTask={setReviewTaskId}
      probeError={reviewProbeError}
      onRetryProbe={() => { setReviewProbeError(null); setReviewProbe((n) => n + 1); }} />
  );

  function openTemplateSettings(templateId: string) {
    if (applyingRef.current || busy !== null) return;
    const tpl = PIPELINE_TEMPLATES.find((t) => t.id === templateId);
    if (!tpl) return;
    setSelectedTpl(tpl);
    setSubmissionMode("initial");
    setSubmissionRound(1);
    setAnswers((tpl.projectSettings ?? []).map(() => ""));
    setCustomOpen({});
    setFollowUps({});
    setExtraLanguage("");
    setMoreSettingsOpen(false);
    setError(null);
    setAlreadyAppliedMsg(null);
    setCollapsed(false);
  }

  function cancelWithoutWrite() {
    if (applyingRef.current || busy !== null) return;
    setSelectedTpl(null);
    setMoreSettingsOpen(false);
    setError(null);
    setAlreadyAppliedMsg(null);
    setCollapsed(true);
  }

  function updateSettingAnswer(index: number, nextValue: string) {
    setAnswers((prev) => {
      const next = prev.map((a, j) => (j === index ? nextValue : a));
      const nextByQ: Record<string, string> = {};
      for (let k = 0; k < parsedSettings.length; k += 1) {
        nextByQ[parsedSettings[k].q] = next[k] ?? "";
      }
      return next.map((val, k) => {
        const field = parsedSettings[k];
        if (!field?.options || !val) return val;
        return isSettingOptionHidden(field.q, val, nextByQ) ? "" : val;
      });
    });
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

      const filled = answers.map((a, i) =>
        answerWithFollowUp(parsedSettings[i].q, a, followUps[i] ?? ""),
      );
      const baseSettings = settingsForTemplateApply(tpl, filled);
      if (!partition.fixedEnglish && partition.languageIndex < 0 && extraLanguage.trim()) {
        baseSettings.push(`写作语言：${extraLanguage.trim()}`);
      }
      const projectSettings = settingsWithResearchTools(baseSettings, savedTools);
      const existingSavedTopic = current.config.topic?.trim() ?? "";
      const topicArg = topicEditedRef.current
        ? topic.trim() || (existingSavedTopic ? existingSavedTopic : null)
        : null;
      const litSourceArg = chosenLitSource || null;

      await invoke<AppendStepsResultDto>("apply_pipeline_template", {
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
      saveOnboarding(eligibleProject, steps[0], tpl.name, nextImportStage ?? "discussion");
      setSelectedTpl(null);
      setImportStage(nextImportStage);
      setImportCompleted(false);
      setInvitation(onboardingInvitation(tpl.name, steps[0], effectiveTopic));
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
      await addPackToProject({
        projectPath,
        pack,
        tools,
        topic: effectiveTopic,
        scriptsReviewed: Boolean(note),
      });
      saveOnboarding(eligibleProject, pack.steps[0], pack.name, "discussion");
      setInvitation(onboardingInvitation(pack.name, pack.steps[0], effectiveTopic));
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
      saveOnboarding(eligibleProject, inv.firstStep, inv.templateName, "done");
    } catch (reason) {
      setInviteError(`任务书准备失败：${String(reason)}`);
      discussingRef.current = false;
      setDiscussBusy(false);
    }
  }

  // S03 + S04：选 Zotero 或本地资料时先出 S03 原地导入，导入完成或点击跳过后再展示 S04 讨论邀请
  if (importStage || invitation) {
    const showInviteNow = Boolean(invitation) && (!importStage || importCompleted);
    const inviteStepName = invitation?.firstStep?.name?.trim() || "第一步";
    return (
      <div className="mx-auto w-full max-w-[40rem] space-y-3">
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
          <section
            data-research-main-invite="1"
            aria-label="研究任务讨论邀请"
            className="w-full rounded-2xl ccode-well px-4 py-3.5"
          >
            <div className="flex flex-col gap-2.5">
              <div>
                <p className="text-sm font-medium text-l1">{invitation.question}</p>
                <p className="mt-0.5 text-xs leading-5 text-l3">
                  已按「{invitation.templateName}」准备好研究步骤。可以先只读预览任务书（不生成草稿文件），点「一起讨论」时才初始化任务书草稿并把开场白填入下方输入框。
                </p>
              </div>
              {inviteError && (
                <NoticeBar tone="err">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>{inviteError}</span>
                    <button
                      type="button"
                      disabled={discussBusy}
                      onClick={() => void startDiscussInMainChat(invitation)}
                      className={quietActionClass}
                    >
                      重试
                    </button>
                  </div>
                </NoticeBar>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={discussBusy}
                  onClick={() => void startDiscussInMainChat(invitation)}
                  className={primaryActionClass}
                >
                  {discussBusy ? "准备中…" : "一起讨论"}
                </button>
                <button
                  type="button"
                  disabled={discussBusy}
                  onClick={() => setPreviewOpen(true)}
                  className={secondaryActionClass}
                >
                  预览任务书
                </button>
                <button
                  type="button"
                  disabled={discussBusy || kickoff.startingIndex !== null}
                  onClick={() =>
                    void kickoff.openS07Choice({
                      stepIndex: 0,
                      stepName: invitation.firstStep?.name,
                    })
                  }
                  className={secondaryActionClass}
                >
                  直接开始
                </button>
                <button
                  type="button"
                  disabled={discussBusy}
                  onClick={() => {
                    if (invitation) saveOnboarding(eligibleProject, invitation.firstStep, invitation.templateName, "done");
                    setPreviewOpen(false);
                    setImportStage(null);
                    setImportCompleted(false);
                    setInvitation(null);
                    setFinished(true);
                  }}
                  className={secondaryActionClass}
                >
                  稍后
                </button>
              </div>
              <KickoffHost controller={kickoff} />
            </div>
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
          </section>
        )}
      </div>
    );
  }

  // 已收起态：不占大块空间，不落盘，保留一键重新展开入口
  if (collapsed && !selectedTpl) {
    return (
      <div
        data-research-main-collapsed="1"
        className="mx-auto flex w-full max-w-[40rem] items-center justify-between gap-2 px-1"
      >
        <span className="text-xs text-l3">未选择研究流程模板，可直接在下方对话</span>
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
  if ((hasExistingSteps || resumeOnly) && !selectedTpl) return <div className="mx-auto w-full max-w-[40rem]">{reviewStart}</div>;
  if (selectedTpl) {
    const activeSteps = pipelineStepsForTemplate(
      selectedTpl,
      selectedTpl.id === "submission-rebuttal" ? submissionMode : "initial",
      Math.max(1, Math.floor(submissionRound)),
    );
    const moreFilledCount = partition.moreIndices.filter(
      (idx) => (answers[idx] ?? "").trim().length > 0,
    ).length;

    return (
      <section
        data-research-main-settings={selectedTpl.id}
        aria-label={`「${selectedTpl.name}」设定`}
        className="mx-auto w-full max-w-[40rem] rounded-2xl ccode-well p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-l1">{selectedTpl.name}</h2>
            <span className="rounded-full bg-inset px-2 py-0.5 text-micro font-medium text-l3">
              {activeSteps.length} 步
            </span>
            {partition.fixedEnglish && (
              <span className="rounded-full border border-cta-bd/60 bg-cta/10 px-2 py-0.5 text-micro font-medium text-l1">
                英文写作
              </span>
            )}
            {!selectedTpl.fieldTested && (
              <span
                className="rounded-full bg-inset px-2 py-0.5 text-micro text-l3"
                title={UNTESTED_TEMPLATE_HINT}
              >
                {UNTESTED_TEMPLATE_BADGE}
              </span>
            )}
          </div>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => {
              setSelectedTpl(null);
              setError(null);
              setAlreadyAppliedMsg(null);
            }}
            className={quietActionClass}
          >
            ‹ 换个模板
          </button>
        </div>

        <p className="mt-1 text-xs leading-5 text-l3">
          拿不准的选项可以留空（保持待定），后续讨论或项目设置里随时可补。
        </p>
        {selectedTpl.id === "review" && reviewStart}
        {selectedTpl.id === "review" && <details className="mt-1 text-xs text-l3" open>
          <summary className="cursor-pointer">预览新增步骤与影响</summary>
          <p>确认后追加步骤及设定，保留现有文件。</p>
          <ol className="list-decimal pl-5">{activeSteps.map((step) => <li key={step.workspaceName}>{step.name}</li>)}</ol>
        </details>}

        {selectedTpl.id === "submission-rebuttal" && (
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl ccode-well px-3 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-l1">稿件阶段</span>
              <div className="inline-flex items-center gap-1" role="group" aria-label="稿件阶段">
                <button
                  type="button"
                  aria-pressed={submissionMode === "initial"}
                  onClick={() => setSubmissionMode("initial")}
                  className={`${settingChoiceClass(submissionMode === "initial")} h-7 px-2.5 text-xs ${
                    submissionMode === "initial" ? "font-medium text-l1" : "text-l2"
                  }`}
                >
                  首投
                </button>
                <button
                  type="button"
                  aria-pressed={submissionMode === "revision"}
                  onClick={() => setSubmissionMode("revision")}
                  className={`${settingChoiceClass(submissionMode === "revision")} h-7 px-2.5 text-xs ${
                    submissionMode === "revision" ? "font-medium text-l1" : "text-l2"
                  }`}
                >
                  返修
                </button>
              </div>
              {submissionMode === "revision" && (
                <label className="inline-flex items-center gap-1.5 text-xs text-l2">
                  <span>第</span>
                  <input
                    type="number"
                    min={1}
                    step={1}
                    value={submissionRound}
                    onChange={(e) =>
                      setSubmissionRound(Math.max(1, Number.parseInt(e.target.value, 10) || 1))
                    }
                    className={`${fieldClass} w-16`}
                  />
                  <span>轮</span>
                </label>
              )}
            </div>
            <button
              type="button"
              onClick={() => openTemplateSettings("latex-paper")}
              className="text-micro text-l3 underline decoration-dashed underline-offset-2 hover:text-l1"
            >
              已有稿件转 LaTeX 排版 →
            </button>
          </div>
        )}

        <div className="mt-3 space-y-2">
          {/* 1. 主题 */}
          <label className="block rounded-xl ccode-well px-3 py-2.5">
            <span className="mb-1.5 flex items-baseline justify-between gap-2">
              <span className="text-xs font-medium text-l1">主题</span>
              <span className="text-micro text-l4">可留空保持待定</span>
            </span>
            <input
              className={fieldClass}
              value={topic}
              onChange={(e) => {
                topicEditedRef.current = true;
                setTopic(e.target.value);
              }}
              placeholder={
                selectedTpl.id === "review"
                  ? "这篇综述主要回答什么问题？（如 碱性电解水非贵金属催化剂的工业电流密度稳定性）"
                  : "这项研究主要回答什么问题？（可留空待定）"
              }
            />
          </label>

          {/* 2. 用途 */}
          {partition.purposeIndex >= 0 && parsedSettings[partition.purposeIndex] && (
            <TemplateSettingFieldRow
              field={parsedSettings[partition.purposeIndex]}
              displayLabel={`用途（${parsedSettings[partition.purposeIndex].q}）`}
              value={answers[partition.purposeIndex] ?? ""}
              answersByQ={answersByQ}
              customOpen={Boolean(customOpen[partition.purposeIndex])}
              followUpValue={followUps[partition.purposeIndex] ?? ""}
              onToggleCustom={(nextOpen) =>
                setCustomOpen((prev) => ({ ...prev, [partition.purposeIndex]: nextOpen }))
              }
              onChangeValue={(nextVal) => updateSettingAnswer(partition.purposeIndex, nextVal)}
              onChangeFollowUp={(nextFu) =>
                setFollowUps((prev) => ({ ...prev, [partition.purposeIndex]: nextFu }))
              }
            />
          )}

          {/* 3. 写作语言 */}
          {partition.fixedEnglish ? (
            <div className="rounded-xl ccode-well px-3 py-2.5">
              <span className="mb-1.5 block text-xs font-medium text-l1">写作语言</span>
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="写作语言">
                <span
                  aria-current="true"
                  className="inline-flex h-8 items-center rounded-lg border border-cta-bd bg-cta/15 px-3 text-sm font-medium text-l1"
                >
                  英文（固定）
                </span>
                <button
                  type="button"
                  disabled
                  aria-disabled="true"
                  title="当前内置英文综述模板的任务书、写作与引文核验均按英文设计，不支持选中文伪装"
                  className="h-8 cursor-not-allowed rounded-lg border border-field px-3 text-sm text-l4 opacity-55"
                >
                  中文（暂不支持）
                </button>
              </div>
              <p className="mt-1.5 text-micro leading-4 text-l3">
                内置英文综述模板的任务书、正文生成与引文核验均按英文学术综述执行，不能选中文伪装。
              </p>
            </div>
          ) : partition.languageIndex >= 0 && parsedSettings[partition.languageIndex] ? (
            <TemplateSettingFieldRow
              field={parsedSettings[partition.languageIndex]}
              displayLabel={`写作语言（${parsedSettings[partition.languageIndex].q}）`}
              value={answers[partition.languageIndex] ?? ""}
              answersByQ={answersByQ}
              customOpen={Boolean(customOpen[partition.languageIndex])}
              followUpValue={followUps[partition.languageIndex] ?? ""}
              onToggleCustom={(nextOpen) =>
                setCustomOpen((prev) => ({ ...prev, [partition.languageIndex]: nextOpen }))
              }
              onChangeValue={(nextVal) => updateSettingAnswer(partition.languageIndex, nextVal)}
              onChangeFollowUp={(nextFu) =>
                setFollowUps((prev) => ({ ...prev, [partition.languageIndex]: nextFu }))
              }
            />
          ) : (
            <div className="rounded-xl ccode-well px-3 py-2.5">
              <span className="mb-1.5 block text-xs font-medium text-l1">写作语言</span>
              <div className="flex flex-wrap gap-1.5" role="group" aria-label="写作语言">
                {(["中文", "英文"] as const).map((lang) => {
                  const on = extraLanguage === lang;
                  return (
                    <button
                      key={lang}
                      type="button"
                      aria-pressed={on}
                      onClick={() => setExtraLanguage(on ? "" : lang)}
                      className={`${settingChoiceClass(on)} h-8 px-3 text-sm ${
                        on ? "font-medium text-l1" : "text-l2 hover:text-l1"
                      }`}
                    >
                      {lang}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* 4. 文献来源 */}
          <div className="rounded-xl ccode-well px-3 py-2.5">
            <span className="mb-1.5 flex items-baseline justify-between gap-2">
              <span className="text-xs font-medium text-l1">文献来源</span>
              <span className="text-micro text-l4">未选则保持待定</span>
            </span>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="文献来源">
              {LIT_SOURCE_CHOICES.map((choice) => {
                const on = chosenLitSource === choice.id;
                return (
                  <button
                    key={choice.id}
                    type="button"
                    aria-pressed={on}
                    title={choice.note}
                    onClick={() => setChosenLitSource(on ? "" : choice.id)}
                    className={`${settingChoiceClass(on)} h-8 px-3 text-sm whitespace-nowrap ${
                      on ? "font-medium text-l1" : "text-l2 hover:text-l1"
                    }`}
                  >
                    {choice.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 5. 其余 projectSettings 折叠在「更多设定」 */}
          {partition.moreIndices.length > 0 && (
            <div className="pt-0.5">
              <button
                type="button"
                aria-expanded={moreSettingsOpen}
                onClick={() => setMoreSettingsOpen((v) => !v)}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
              >
                {moreSettingsOpen ? (
                  <ChevronDown size={14} strokeWidth={1.8} aria-hidden="true" />
                ) : (
                  <ChevronRight size={14} strokeWidth={1.8} aria-hidden="true" />
                )}
                <span>更多设定</span>
                <span className="text-micro text-l4">
                  （
                  {moreFilledCount > 0
                    ? `已选 ${moreFilledCount}/${partition.moreIndices.length}`
                    : `${partition.moreIndices.length} 项可选`}
                  ）
                </span>
              </button>
              {moreSettingsOpen && (
                <div className="mt-2 space-y-2">
                  {partition.moreIndices.map((idx) => {
                    const field = parsedSettings[idx];
                    if (!field) return null;
                    return (
                      <TemplateSettingFieldRow
                        key={field.q}
                        field={field}
                        value={answers[idx] ?? ""}
                        answersByQ={answersByQ}
                        customOpen={Boolean(customOpen[idx])}
                        followUpValue={followUps[idx] ?? ""}
                        onToggleCustom={(nextOpen) =>
                          setCustomOpen((prev) => ({ ...prev, [idx]: nextOpen }))
                        }
                        onChangeValue={(nextVal) => updateSettingAnswer(idx, nextVal)}
                        onChangeFollowUp={(nextFu) =>
                          setFollowUps((prev) => ({ ...prev, [idx]: nextFu }))
                        }
                      />
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {alreadyAppliedMsg && (
          <NoticeBar tone="warn" className="mt-3">
            {alreadyAppliedMsg}
          </NoticeBar>
        )}
        {error && (
          <NoticeBar tone="err" className="mt-3">
            {error}
          </NoticeBar>
        )}

        <div className="mt-3.5 flex flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            disabled={busy !== null}
            onClick={cancelWithoutWrite}
            className={secondaryActionClass}
          >
            取消
          </button>
          <button
            type="button"
            disabled={busy !== null || (selectedTpl.id === "review" && !plannedReview)}
            onClick={() => void applySelectedTemplate()}
            className={`${primaryActionClass} disabled:opacity-50`}
          >
            {busy === selectedTpl.id ? "写入中…" : "保存设定并应用"}
          </button>
        </div>
      </section>
    );
  }

  // S01：主对话空态「想从哪里开始？」
  const remainingTemplates = PIPELINE_TEMPLATES.filter(
    (t) => !PRIMARY_TEMPLATE_ID_SET.has(t.id),
  );

  return (
    <section
      data-research-main-starter="1"
      aria-label="新项目研究设定"
      className="mx-auto w-full max-w-[40rem] rounded-2xl ccode-well p-4"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-l1">想从哪里开始？</h2>
          <p className="mt-0.5 text-xs text-l3">
            选一个研究模板配置流程，或直接在下方输入框开始对话（不选模板不会改动项目文件）。
          </p>
        </div>
        <button
          type="button"
          onClick={cancelWithoutWrite}
          className={quietActionClass}
        >
          先不设
        </button>
      </div>

      <div className="mt-3 grid grid-cols-2 gap-2 max-sm:grid-cols-1">
        {MAIN_CHAT_PRIMARY_STARTERS.map((item) => {
          const tpl = PIPELINE_TEMPLATES.find((t) => t.id === item.templateId);
          return (
            <button
              key={item.key}
              type="button"
              disabled={busy !== null}
              onClick={() => openTemplateSettings(item.templateId)}
              className="group flex flex-col items-start rounded-xl border border-field px-3.5 py-2.5 text-left transition-colors hover:bg-hover disabled:opacity-50"
            >
              <div className="flex w-full items-center gap-1.5">
                <span className="text-sm font-medium text-l1">{item.label}</span>
                {item.badge && (
                  <span className="rounded-full border border-cta-bd/60 bg-cta/10 px-1.5 py-0.5 text-micro font-medium text-l1">
                    {item.badge}
                  </span>
                )}
                {tpl && (
                  <span className="ml-auto text-micro text-l4 group-hover:text-l2">
                    {tpl.steps.length} 步
                  </span>
                )}
              </div>
              <span className="mt-1 text-xs leading-5 text-l3">{item.summary}</span>
            </button>
          );
        })}
      </div>

      <div className="mt-2.5">
        <button
          type="button"
          aria-expanded={moreTemplatesOpen}
          onClick={() => setMoreTemplatesOpen((v) => !v)}
          className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
        >
          {moreTemplatesOpen ? (
            <ChevronDown size={14} strokeWidth={1.8} aria-hidden="true" />
          ) : (
            <ChevronRight size={14} strokeWidth={1.8} aria-hidden="true" />
          )}
          <span>更多</span>
        </button>

        {moreTemplatesOpen && (
          <div className="mt-2 space-y-1.5">
            {remainingTemplates.map((t) => (
              <button
                key={t.id}
                type="button"
                disabled={busy !== null}
                onClick={() => openTemplateSettings(t.id)}
                className="group flex w-full items-start justify-between gap-2 rounded-xl border border-field px-3 py-2 text-left transition-colors hover:bg-hover disabled:opacity-50"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs font-medium text-l1">{t.name}</span>
                    <span className="rounded-full bg-inset px-1.5 py-0.5 text-micro text-l3">
                      {t.steps.length} 步
                    </span>
                    {!t.fieldTested && (
                      <span
                        className="rounded-full bg-inset px-1.5 py-0.5 text-micro text-l3"
                        title={UNTESTED_TEMPLATE_HINT}
                      >
                        {UNTESTED_TEMPLATE_BADGE}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 truncate text-micro text-l3">{t.description}</p>
                </div>
                <span className="shrink-0 text-xs text-l4 group-hover:text-l1">设定 →</span>
              </button>
            ))}

            {packs.map((pack) => (
              <button
                key={pack.id}
                type="button"
                disabled={busy !== null}
                onClick={() => void applyCustomPack(pack)}
                className="group flex w-full items-start justify-between gap-2 rounded-xl border border-field px-3 py-2 text-left transition-colors hover:bg-hover disabled:opacity-50"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs font-medium text-l1">{pack.name}</span>
                    <span className="rounded-full bg-inset px-1.5 py-0.5 text-micro text-l3">
                      {packDeskPaneCount(pack)
                        ? `协作桌 · ${packDeskPaneCount(pack)} 栏`
                        : `${pack.steps.length} 步`}
                    </span>
                  </div>
                  {pack.description && (
                    <p className="mt-0.5 truncate text-micro text-l3">{pack.description}</p>
                  )}
                </div>
                <span className="shrink-0 text-xs text-l4 group-hover:text-l1">
                  {busy === pack.id ? "写入中…" : "应用 →"}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>

      {alreadyAppliedMsg && (
        <NoticeBar tone="warn" className="mt-2.5">
          {alreadyAppliedMsg}
        </NoticeBar>
      )}
      {error && (
        <NoticeBar tone="err" className="mt-2.5">
          {error}
        </NoticeBar>
      )}
    </section>
  );
}
