import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AlertTriangle, FileText, Lock, Scale, UserPlus, Users } from "lucide-react";
import { Modal } from "./Modal";
import { IS_WINDOWS } from "../hotkeys";
import { consumeIndependentReviewSeed } from "../independent-review-seed";
import { useAppStore } from "../store";
import { pickFocusTaskDraftStep } from "../task-draft-ops";
import { AGENTS, type ProjectConfigReadDto, type ProjectStepDto, type TaskDraftDto, type WorkspaceDto } from "../types";
import {
  clampIndependentReviewRounds,
  DEFAULT_INDEPENDENT_REVIEW_ROUNDS,
  eligibleIndependentReviewProfiles,
  filterProjectCandidateTabs,
  isSingleVendorReviewers,
  MAX_INDEPENDENT_REVIEW_ROUNDS,
  pickDefaultIndependentReviewers,
  type CollabCandidateTabRow,
  type PickedReviewerDraft,
} from "../independent-review";
import {
  chatEligibleModelsForProfile,
  explainNoChatCandidate,
} from "../chat-model-eligibility";
import Select from "./Select";

export type CollabPrimaryAction = "join-existing" | "invite-model" | "independent-review";

export interface JoinExistingPlan {
  anchorTabId: string;
  selectedTabIds: string[];
}

export interface InviteModelPlan {
  anchorTabId: string;
  question: string;
  sharedFiles: string[];
  alias: string;
  agentId: string;
  profileId: string;
  model: string;
  readonly: boolean;
  maxRounds: number;
  budgetUsd: number | null;
  stopCondition: string;
  backgroundListMode: boolean;
}

export interface StartIndependentReviewPlan {
  hostTabId: string;
  question: string;
  sharedFiles: string[];
  targetStep: string | null;
  reviewerA: PickedReviewerDraft;
  reviewerB: PickedReviewerDraft;
  maxRounds: number;
  budgetUsd: number | null;
  backgroundListMode: boolean;
}

interface DirEntryLite {
  name: string;
  path: string;
  isDir: boolean;
}

function agentLabel(agentId: string): string {
  return AGENTS.find((a) => a.id === agentId)?.label ?? agentId;
}

async function discoverShareableProjectFiles(projectRoot: string): Promise<string[]> {
  const cleanRoot = projectRoot.trim();
  if (!cleanRoot || cleanRoot === "~") return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const pushRel = (rel: string) => {
    const norm = rel.replace(/\\/g, "/").replace(/^\.\//, "").trim();
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    out.push(norm);
  };

  try {
    const top = await invoke<DirEntryLite[]>("list_dir", {
      path: cleanRoot,
      showHidden: false,
    });
    if (Array.isArray(top)) {
      for (const e of top) {
        if (!e.isDir && /\.(md|toml|json|bib|tex|qmd|txt|csv)$/i.test(e.name)) {
          pushRel(e.name);
        }
      }
      const subTargets = ["papers", "notes", "manuscript", "docs", "analysis"];
      for (const sub of subTargets) {
        const dirEntry = top.find((e) => e.isDir && e.name.toLowerCase() === sub);
        if (!dirEntry) continue;
        const subItems = await invoke<DirEntryLite[]>("list_dir", {
          path: dirEntry.path || `${cleanRoot}/${sub}`,
          showHidden: false,
        }).catch(() => []);
        if (Array.isArray(subItems)) {
          for (const item of subItems.slice(0, 12)) {
            if (!item.isDir && /\.(md|json|bib|tex|qmd|txt|csv)$/i.test(item.name)) {
              pushRel(`${dirEntry.name}/${item.name}`);
            }
          }
        }
      }
    }
  } catch {
    // 目录枚举失败时保底为空，不阻塞发起会审
  }
  return out.slice(0, 32);
}

/**
 * 「协作」菜单三个主动作对应的发起弹窗：
 * 1. 加入已有对话（默认锚定当前主对话，候选只列本项目对话，不预勾其他项目）；
 * 2. 邀请新模型（列明问题、可共享材料、模型、读写范围、轮数与停止条件，不强制编程角色）；
 * 3. 独立会审（默认一位主持 + 两位固定只读评审，受 20 轮与花费上限约束，同厂商弹降级提醒）。
 */
export default function IndependentReviewModal({
  open,
  action,
  projectRoot,
  anchorTabId,
  openTabs,
  currentDeskMemberIds,
  onChangeAction,
  onClose,
  onSubmitJoinExisting,
  onSubmitInviteModel,
  onSubmitIndependentReview,
}: {
  open: boolean;
  action: CollabPrimaryAction;
  projectRoot: string | null;
  anchorTabId: string;
  openTabs: readonly CollabCandidateTabRow[];
  currentDeskMemberIds: readonly string[];
  onChangeAction: (next: CollabPrimaryAction) => void;
  onClose: () => void;
  onSubmitJoinExisting: (plan: JoinExistingPlan) => Promise<void> | void;
  onSubmitInviteModel: (plan: InviteModelPlan) => Promise<void> | void;
  onSubmitIndependentReview: (plan: StartIndependentReviewPlan) => Promise<void> | void;
}) {
  const profiles = useAppStore((s) => s.profiles);
  const hiddenProfiles = useAppStore((s) => s.settings?.hiddenProfiles);
  const agents = useAppStore((s) => s.agents);
  const officialProbe = useAppStore((s) => s.onboardingOfficial);
  const installedAgentIds = useMemo(
    () =>
      Array.isArray(agents) && agents.length > 0
        ? agents.filter((a) => Boolean(a.binaryPath)).map((a) => a.id)
        : null,
    [agents],
  );
  const usableProfiles = useMemo(
    () =>
      eligibleIndependentReviewProfiles(profiles, {
        hiddenProfileIds: hiddenProfiles ?? [],
        installedAgentIds,
        officialProbe,
      }),
    [profiles, hiddenProfiles, installedAgentIds, officialProbe],
  );
  const noCandidateReason = useMemo(
    () =>
      usableProfiles.length === 0
        ? explainNoChatCandidate(profiles, {
            hiddenProfileIds: hiddenProfiles ?? [],
            installedAgentIds,
            officialProbe,
          })
        : null,
    [usableProfiles.length, profiles, hiddenProfiles, installedAgentIds, officialProbe],
  );

  const projectTabs = useMemo(
    () => filterProjectCandidateTabs(openTabs, projectRoot, anchorTabId, IS_WINDOWS),
    [openTabs, projectRoot, anchorTabId],
  );

  const defaultAnchorId = useMemo(
    () => projectTabs[0]?.id ?? anchorTabId,
    [projectTabs, anchorTabId],
  );

  const [hostTabId, setHostTabId] = useState(defaultAnchorId);
  const [pickedExistingIds, setPickedExistingIds] = useState<string[]>([]);
  const [availableFiles, setAvailableFiles] = useState<string[]>([]);
  const [sharedFiles, setSharedFiles] = useState<string[]>([]);
  const [question, setQuestion] = useState("");
  const [maxRounds, setMaxRounds] = useState<number>(DEFAULT_INDEPENDENT_REVIEW_ROUNDS);
  const [budgetUsd, setBudgetUsd] = useState<number | null>(5);
  const [backgroundListMode, setBackgroundListMode] = useState(false);

  // 邀请新模型字段
  const [inviteAlias, setInviteAlias] = useState("协作顾问");
  const [inviteProfileId, setInviteProfileId] = useState("");
  const [inviteAgentId, setInviteAgentId] = useState("claude-code");
  const [inviteModel, setInviteModel] = useState("");
  const [inviteReadonly, setInviteReadonly] = useState(true);
  const [stopCondition, setStopCondition] = useState("给出核查结论与具体文件依据后停下汇报");

  // 独立会审两位只读评审字段
  const [reviewerA, setReviewerA] = useState<PickedReviewerDraft>({
    alias: "评审 A",
    agentId: "claude-code",
    profileId: "",
    model: "",
  });
  const [reviewerB, setReviewerB] = useState<PickedReviewerDraft>({
    alias: "评审 B",
    agentId: "codex",
    profileId: "",
    model: "",
  });
  const [projectSteps, setProjectSteps] = useState<ProjectStepDto[]>([]);
  const [targetStep, setTargetStep] = useState<string>("");

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    const nextAnchor = projectTabs[0]?.id ?? anchorTabId;
    setHostTabId(nextAnchor);
    // 默认只锚定当前主对话（及已在当前协作桌内的本项目对话），绝不预勾其他项目
    const projectTabSet = new Set(projectTabs.map((t) => t.id));
    const seedExisting = [
      nextAnchor,
      ...currentDeskMemberIds.filter((id) => id !== nextAnchor && projectTabSet.has(id)),
    ].filter(Boolean);
    setPickedExistingIds(seedExisting);

    const anchorRow = projectTabs.find((t) => t.id === nextAnchor);
    const defaults = pickDefaultIndependentReviewers(usableProfiles, anchorRow?.agentId);
    setReviewerA(defaults.reviewerA);
    setReviewerB(defaults.reviewerB);

    const inviteProf =
      usableProfiles.find((p) => p.agent !== anchorRow?.agentId) ?? usableProfiles[0] ?? null;
    setInviteProfileId(inviteProf?.id ?? "");
    setInviteAgentId(inviteProf?.agent ?? "claude-code");
    setInviteModel(inviteProf ? (chatEligibleModelsForProfile(inviteProf).models[0] ?? "") : "");
    setInviteReadonly(true);
    setMaxRounds(DEFAULT_INDEPENDENT_REVIEW_ROUNDS);
    setBudgetUsd(5);
    setBackgroundListMode(false);
    const launchSeed = consumeIndependentReviewSeed(projectRoot, IS_WINDOWS);
    if (launchSeed?.question) {
      setQuestion(launchSeed.question);
    }
    const [seedA, seedB] = launchSeed?.reviewers ?? [];
    if (launchSeed && seedA && seedB) {
      setReviewerA(seedA);
      setReviewerB(seedB);
      setMaxRounds(1 + launchSeed.defaultCrossRounds);
    }

    let alive = true;
    if (projectRoot && projectRoot !== "~") {
      void Promise.all([
        discoverShareableProjectFiles(projectRoot),
        invoke<ProjectConfigReadDto | null>("read_project_config", { path: projectRoot }).catch(
          () => null,
        ),
        invoke<WorkspaceDto[]>("list_workspaces").catch(() => []),
      ]).then(async ([files, cfgRead, wsList]) => {
        if (!alive) return;
        const steps = Array.isArray(cfgRead?.config?.steps) ? cfgRead!.config.steps : [];
        const workspaces = Array.isArray(wsList) ? wsList : [];
        setProjectSteps(steps);
        const focus = pickFocusTaskDraftStep(steps, workspaces, projectRoot, IS_WINDOWS, cfgRead?.config?.settings);
        const seededStep =
          launchSeed?.step && steps.some((s) => s.name === launchSeed.step)
            ? launchSeed.step
            : null;
        const initialStep = seededStep ?? focus?.name ?? steps[0]?.name ?? "";
        setTargetStep(initialStep);

        let nextFiles = [...files];
        for (const sf of launchSeed?.sharedFiles ?? []) {
          if (!nextFiles.includes(sf)) nextFiles.unshift(sf);
        }
        let draftRelToCheck: string | null = null;
        if (initialStep) {
          const draft = await invoke<TaskDraftDto | null>("read_task_draft", {
            projectRoot,
            stepName: initialStep,
          }).catch(() => null);
          if (!alive) return;
          if (draft?.relPath && draft.text != null) {
            const rel = draft.relPath.replace(/\\/g, "/");
            if (!nextFiles.includes(rel)) {
              nextFiles = [rel, ...nextFiles];
            }
            draftRelToCheck = rel;
          }
        }
        setAvailableFiles(nextFiles);
        const defaultChecked =
          launchSeed && launchSeed.sharedFiles.length > 0
            ? launchSeed.sharedFiles
            : nextFiles.filter(
                (f) =>
                  f === draftRelToCheck ||
                  /^(TASK\.md|papers\/included\.md|papers\/screening\.md)$/i.test(f),
              );
        setSharedFiles(defaultChecked);
      });
    } else {
      setProjectSteps([]);
      setTargetStep("");
      setAvailableFiles(launchSeed?.sharedFiles ?? []);
      setSharedFiles(launchSeed?.sharedFiles ?? []);
    }
    return () => {
      alive = false;
    };
    // 仅在弹窗打开时初始化草稿
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const singleVendorWarning = isSingleVendorReviewers(reviewerA.agentId, reviewerB.agentId);

  function toggleSharedFile(rel: string) {
    setSharedFiles((prev) =>
      prev.includes(rel) ? prev.filter((x) => x !== rel) : [...prev, rel],
    );
  }

  function toggleExistingTab(tabId: string) {
    if (tabId === defaultAnchorId) return; // 锚定当前主对话不可取消
    setPickedExistingIds((prev) =>
      prev.includes(tabId) ? prev.filter((x) => x !== tabId) : [...prev, tabId],
    );
  }

  function applyReviewerProfile(which: "A" | "B", profileId: string) {
    const prof = usableProfiles.find((p) => p.id === profileId);
    if (!prof) return;
    const patch = {
      profileId: prof.id,
      agentId: prof.agent,
      model: chatEligibleModelsForProfile(prof).models[0] ?? "",
    };
    if (which === "A") setReviewerA((prev) => ({ ...prev, ...patch }));
    else setReviewerB((prev) => ({ ...prev, ...patch }));
  }

  async function handleSubmit() {
    if (submitting) return;
    setError(null);

    if (action === "join-existing") {
      if (pickedExistingIds.length < 2) {
        setError("请至少勾选 1 段本项目的其他已开对话与当前对话组成协作");
        return;
      }
      setSubmitting(true);
      try {
        await onSubmitJoinExisting({
          anchorTabId: defaultAnchorId,
          selectedTabIds: pickedExistingIds,
        });
        onClose();
      } catch (e) {
        setError(String(e));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    const cleanQ = question.trim();
    if (!cleanQ) {
      setError(
        action === "independent-review"
          ? "请填写本次独立会审要评估的问题"
          : "请填写希望新模型协助讨论的问题",
      );
      return;
    }
    if (!Number.isFinite(maxRounds) || maxRounds < 1 || maxRounds > MAX_INDEPENDENT_REVIEW_ROUNDS) {
      setError(`协作轮数须在 1～${MAX_INDEPENDENT_REVIEW_ROUNDS} 轮以内`);
      return;
    }

    if (action === "invite-model") {
      setSubmitting(true);
      try {
        await onSubmitInviteModel({
          anchorTabId: hostTabId || defaultAnchorId,
          question: cleanQ,
          sharedFiles,
          alias: inviteAlias.trim() || "协作顾问",
          agentId: inviteAgentId,
          profileId: inviteProfileId,
          model: inviteModel.trim(),
          readonly: inviteReadonly,
          maxRounds: clampIndependentReviewRounds(maxRounds),
          budgetUsd,
          stopCondition: stopCondition.trim(),
          backgroundListMode,
        });
        onClose();
      } catch (e) {
        setError(String(e));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (!projectRoot || projectRoot === "~") {
      setError("请先在科研项目对话中发起独立会审，以便将意见台账保存到本项目");
      return;
    }
    if (reviewerA.alias.trim().toLowerCase() === reviewerB.alias.trim().toLowerCase()) {
      setError("两位评审席位的称呼不能相同");
      return;
    }

    setSubmitting(true);
    try {
      await onSubmitIndependentReview({
        hostTabId: hostTabId || defaultAnchorId,
        question: cleanQ,
        sharedFiles,
        targetStep: targetStep.trim() ? targetStep.trim() : null,
        reviewerA: { ...reviewerA, alias: reviewerA.alias.trim() || "评审 A" },
        reviewerB: { ...reviewerB, alias: reviewerB.alias.trim() || "评审 B" },
        maxRounds: clampIndependentReviewRounds(maxRounds),
        budgetUsd,
        backgroundListMode,
      });
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title={
        <span className="inline-flex items-center gap-2">
          <Scale size={15} strokeWidth={1.8} aria-hidden="true" className="text-cta" />
          <span>
            {action === "independent-review"
              ? "发起独立会审（一位主持 + 两位只读盲审）"
              : action === "invite-model"
                ? "邀请新模型协作"
                : "加入本项目已有对话"}
          </span>
        </span>
      }
      description={
        action === "independent-review"
          ? "首轮两位只读评审相互不可见，主持在首轮结束前也不能互转意见；收齐意见后由你点击授权进入质疑或汇总。"
          : action === "invite-model"
            ? "默认锚定当前主对话，列明讨论问题、共享材料、读写范围与停止条件后在本项目开启协作对话。"
            : "默认锚定当前主对话，仅列出当前项目已打开的对话（不预勾其他项目）。"
      }
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-micro text-l4">
            上限护栏：最多 {MAX_INDEPENDENT_REVIEW_ROUNDS} 轮，独立会审评审席固定只读
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-hairline px-3 py-1.5 text-xs text-l2 hover:bg-hover hover:text-l1"
            >
              取消
            </button>
            <button
              type="button"
              data-collab-modal-submit="1"
              disabled={submitting}
              onClick={() => void handleSubmit()}
              className="rounded-md border border-cta-bd bg-cta px-3.5 py-1.5 text-xs font-medium text-cta-text hover:brightness-105 disabled:opacity-45"
            >
              {submitting
                ? "正在启动…"
                : action === "independent-review"
                  ? "启动独立会审"
                  : action === "invite-model"
                    ? "发送邀请并协作"
                    : "加入协作"}
            </button>
          </div>
        </div>
      }
    >
      <div className="space-y-4" data-independent-review-modal={action}>
        {/* 三个主动作切换标签 */}
        <div
          role="tablist"
          aria-label="协作主动作"
          className="grid grid-cols-3 gap-1.5 rounded-lg bg-inset p-1"
        >
          <button
            type="button"
            role="tab"
            data-collab-tab="join-existing"
            aria-selected={action === "join-existing"}
            onClick={() => {
              setError(null);
              onChangeAction("join-existing");
            }}
            className={`inline-flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors ${
              action === "join-existing"
                ? "bg-canvas text-l1 shadow-xs"
                : "text-l3 hover:text-l1"
            }`}
          >
            <Users size={13} strokeWidth={1.8} aria-hidden="true" />
            <span>加入已有对话</span>
          </button>
          <button
            type="button"
            role="tab"
            data-collab-tab="invite-model"
            aria-selected={action === "invite-model"}
            onClick={() => {
              setError(null);
              onChangeAction("invite-model");
            }}
            className={`inline-flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors ${
              action === "invite-model"
                ? "bg-canvas text-l1 shadow-xs"
                : "text-l3 hover:text-l1"
            }`}
          >
            <UserPlus size={13} strokeWidth={1.8} aria-hidden="true" />
            <span>邀请新模型</span>
          </button>
          <button
            type="button"
            role="tab"
            data-collab-tab="independent-review"
            aria-selected={action === "independent-review"}
            onClick={() => {
              setError(null);
              onChangeAction("independent-review");
            }}
            className={`inline-flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors ${
              action === "independent-review"
                ? "bg-canvas text-l1 shadow-xs"
                : "text-l3 hover:text-l1"
            }`}
          >
            <Scale size={13} strokeWidth={1.8} aria-hidden="true" />
            <span>独立会审</span>
          </button>
        </div>

        {action === "join-existing" ? (
          <div className="space-y-2">
            <p className="text-xs text-l3">
              候选仅包含当前项目的对话（第 1 项为当前锚定主对话，已为你固定选中）：
            </p>
            <div
              data-collab-project-candidates="1"
              className="max-h-60 space-y-1 overflow-y-auto rounded-lg border border-hairline bg-canvas/60 p-1.5"
            >
              {projectTabs.length < 2 ? (
                <p className="py-6 text-center text-xs text-l4">
                  当前项目只有 1 段已打开的对话；你可以切换到「邀请新模型」或「独立会审」在本项目新开模型参与。
                </p>
              ) : (
                projectTabs.map((t) => {
                  const isAnchor = t.id === defaultAnchorId;
                  const checked = isAnchor || pickedExistingIds.includes(t.id);
                  return (
                    <button
                      key={t.id}
                      type="button"
                      data-collab-candidate-tab={t.id}
                      onClick={() => toggleExistingTab(t.id)}
                      className={`flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-xs transition-colors ${
                        checked ? "bg-cta/12 text-l1" : "text-l2 hover:bg-hover"
                      }`}
                    >
                      <input
                        type="checkbox"
                        readOnly
                        checked={checked}
                        disabled={isAnchor}
                        className="accent-cta"
                      />
                      <span className="min-w-0 flex-1 truncate font-medium">{t.title}</span>
                      {t.agentId && (
                        <span className="shrink-0 rounded bg-inset px-1.5 py-0.5 font-mono text-micro text-l4">
                          {agentLabel(t.agentId)}
                        </span>
                      )}
                      {isAnchor && (
                        <span className="shrink-0 rounded bg-cta/15 px-1.5 py-0.5 text-micro text-cta">
                          当前主对话（锚定）
                        </span>
                      )}
                    </button>
                  );
                })
              )}
            </div>
          </div>
        ) : (
          <>
            {/* 主持 / 锚定对话选择（只列本项目） */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="space-y-1">
                <span className="block text-xs font-medium text-l1">
                  {action === "independent-review" ? "主持对话（默认当前主对话）" : "锚定对话"}
                </span>
                <Select
                  data-review-host-select="1"
                  value={hostTabId}
                  onChange={(e) => setHostTabId(e.target.value)}
                  className="h-8 w-full rounded-lg border border-field bg-canvas px-2.5 text-xs text-l1 outline-none focus:border-cta"
                >
                  {projectTabs.map((t, idx) => (
                    <option key={t.id} value={t.id}>
                      {t.title}
                      {idx === 0 ? "（当前主对话）" : ""}
                    </option>
                  ))}
                </Select>
              </label>

              <label className="space-y-1">
                <span className="block text-xs font-medium text-l1">呈现方式</span>
                <Select
                  data-review-layout-select="1"
                  value={backgroundListMode ? "background" : "multi"}
                  onChange={(e) => setBackgroundListMode(e.target.value === "background")}
                  className="h-8 w-full rounded-lg border border-field bg-canvas px-2.5 text-xs text-l1 outline-none focus:border-cta"
                >
                  <option value="multi">并排查看（多栏同屏）</option>
                  <option value="background">后台运行（留在主对话列表视图）</option>
                </Select>
              </label>
            </div>

            {/* 独立会审绑定目标任务书（可选「不针对任务书」） */}
            {action === "independent-review" && (
              <label className="block space-y-1">
                <span className="block text-xs font-medium text-l1">
                  针对任务书（默认取当前步骤，也可改为不针对任务书）
                </span>
                <Select
                  data-review-target-step-select="1"
                  value={targetStep}
                  onChange={(e) => {
                    const nextStep = e.target.value;
                    setTargetStep(nextStep);
                    if (nextStep && projectRoot && projectRoot !== "~") {
                      void invoke<TaskDraftDto | null>("read_task_draft", {
                        projectRoot,
                        stepName: nextStep,
                      })
                        .then((draft) => {
                          if (!draft?.relPath || draft.text == null) return;
                          const rel = draft.relPath.replace(/\\/g, "/");
                          setAvailableFiles((prev) => (prev.includes(rel) ? prev : [rel, ...prev]));
                          setSharedFiles((prev) => (prev.includes(rel) ? prev : [rel, ...prev]));
                        })
                        .catch(() => {});
                    }
                  }}
                  className="h-8 w-full rounded-lg border border-field bg-canvas px-2.5 text-xs text-l1 outline-none focus:border-cta"
                >
                  <option value="">不针对任务书（建议仅支持放进主对话输入框）</option>
                  {projectSteps.map((step) => (
                    <option key={step.name} value={step.name}>
                      {step.name} 任务书
                    </option>
                  ))}
                </Select>
              </label>
            )}

            {/* 问题输入 */}
            <label className="block space-y-1">
              <span className="text-xs font-medium text-l1">
                {action === "independent-review" ? "会审问题" : "讨论问题"}
              </span>
              <textarea
                rows={2}
                data-review-question-input="1"
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                placeholder={
                  action === "independent-review"
                    ? "例如：独立评估这份综述的检索纳入标准与工业电流密度长期稳定性边界是否严密"
                    : "例如：请核对第 2 节机理推导与已纳入文献证据是否一致"
                }
                className="w-full rounded-lg border border-field bg-canvas px-2.5 py-1.5 text-xs text-l1 outline-none focus:border-cta"
              />
            </label>

            {/* 可共享材料（项目内文件勾选） */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1 text-xs font-medium text-l1">
                  <FileText size={12.5} strokeWidth={1.8} aria-hidden="true" />
                  <span>可共享材料（勾选允许对方只读核查的本项目文件）</span>
                </span>
                <span className="text-micro text-l4">已选 {sharedFiles.length} 份</span>
              </div>
              {availableFiles.length === 0 ? (
                <p className="rounded-lg border border-hairline bg-inset/35 px-2.5 py-2 text-micro text-l4">
                  当前项目根目录下暂无可勾选的文稿或任务书文件，将仅按问题文本发起评估。
                </p>
              ) : (
                <div
                  data-review-shared-files="1"
                  className="grid max-h-28 grid-cols-1 gap-1 overflow-y-auto rounded-lg border border-hairline bg-canvas/60 p-2 sm:grid-cols-2"
                >
                  {availableFiles.map((rel) => {
                    const checked = sharedFiles.includes(rel);
                    return (
                      <label
                        key={rel}
                        className="flex cursor-pointer items-center gap-1.5 rounded px-1.5 py-1 text-micro text-l2 hover:bg-hover hover:text-l1"
                      >
                        <input
                          type="checkbox"
                          data-review-file-check={rel}
                          checked={checked}
                          onChange={() => toggleSharedFile(rel)}
                          className="accent-cta"
                        />
                        <span className="truncate font-mono">{rel}</span>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>

            {noCandidateReason && (
              <div
                role="alert"
                data-review-no-candidate="1"
                className="rounded-lg border border-warn-text/30 bg-warn/35 px-3 py-2 text-micro text-warn-text"
              >
                {noCandidateReason}
              </div>
            )}

            {action === "independent-review" ? (
              <div className="space-y-2.5">
                {singleVendorWarning && (
                  <div
                    role="status"
                    data-review-single-vendor-warn="1"
                    className="flex items-center gap-2 rounded-lg border border-warn-text/30 bg-warn/35 px-3 py-1.5 text-micro text-warn-text"
                  >
                    <AlertTriangle size={12.5} strokeWidth={1.9} className="shrink-0" />
                    <span>
                      单模型降级提醒：两席盲审当前使用同一家 CLI，建议尽量选用不同厂商模型以降低同源盲区。
                    </span>
                  </div>
                )}

                {(
                  [
                    { key: "A", label: "第一位只读评审", state: reviewerA, setState: setReviewerA },
                    { key: "B", label: "第二位只读评审", state: reviewerB, setState: setReviewerB },
                  ] as const
                ).map(({ key, label, state, setState }) => {
                  const prof = usableProfiles.find((p) => p.id === state.profileId) ?? null;
                  const models = prof ? chatEligibleModelsForProfile(prof).models : [];
                  return (
                    <div
                      key={key}
                      data-review-slot={key}
                      className="rounded-xl border border-hairline bg-inset/45 p-2.5"
                    >
                      <div className="mb-1.5 flex items-center justify-between text-micro">
                        <span className="font-medium text-l2">{label}（首轮盲审隔离）</span>
                        <span
                          data-review-readonly-lock={key}
                          className="inline-flex items-center gap-1 rounded bg-canvas px-2 py-0.5 font-medium text-l3"
                        >
                          <Lock size={10.5} strokeWidth={1.9} aria-hidden="true" />
                          <span>读写范围：固定只读（不可改为可写）</span>
                        </span>
                      </div>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
                        <label className="space-y-0.5 sm:col-span-3">
                          <span className="block text-micro text-l4">评审称呼</span>
                          <input
                            type="text"
                            value={state.alias}
                            onChange={(e) =>
                              setState((prev) => ({ ...prev, alias: e.target.value }))
                            }
                            className="h-7 w-full rounded-md border border-field bg-canvas px-2 text-xs text-l1 outline-none focus:border-cta"
                          />
                        </label>
                        <label className="space-y-0.5 sm:col-span-5">
                          <span className="block text-micro text-l4">Agent 与连接</span>
                          <Select
                            data-review-profile-select={key}
                            value={state.profileId}
                            onChange={(e) => applyReviewerProfile(key, e.target.value)}
                            className="h-7 w-full rounded-md border border-field bg-canvas px-2 text-xs text-l1 outline-none focus:border-cta"
                          >
                            {usableProfiles.length === 0 && (
                              <option value="">{agentLabel(state.agentId)}</option>
                            )}
                            {usableProfiles.map((p) => (
                              <option key={p.id} value={p.id}>
                                {agentLabel(p.agent)} · {p.name}
                              </option>
                            ))}
                          </Select>
                        </label>
                        <label className="space-y-0.5 sm:col-span-4">
                          <span className="block text-micro text-l4">评审模型</span>
                          <input
                            type="text"
                            list={`ind-rev-models-${key}`}
                            data-review-model-input={key}
                            value={state.model}
                            onChange={(e) =>
                              setState((prev) => ({ ...prev, model: e.target.value }))
                            }
                            placeholder="默认连接模型"
                            className="h-7 w-full rounded-md border border-field bg-canvas px-2 font-mono text-micro text-l1 outline-none focus:border-cta"
                          />
                          {models.length > 0 && (
                            <datalist id={`ind-rev-models-${key}`}>
                              {models.map((m) => (
                                <option key={m} value={m} />
                              ))}
                            </datalist>
                          )}
                        </label>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="space-y-2 rounded-xl border border-hairline bg-inset/45 p-3">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
                  <label className="space-y-1 sm:col-span-3">
                    <span className="block text-micro text-l3">受邀称呼</span>
                    <input
                      type="text"
                      value={inviteAlias}
                      onChange={(e) => setInviteAlias(e.target.value)}
                      className="h-7 w-full rounded-md border border-field bg-canvas px-2 text-xs text-l1 outline-none focus:border-cta"
                    />
                  </label>
                  <label className="space-y-1 sm:col-span-5">
                    <span className="block text-micro text-l3">模型连接</span>
                    <Select
                      value={inviteProfileId}
                      onChange={(e) => {
                        const prof = usableProfiles.find((p) => p.id === e.target.value);
                        if (!prof) return;
                        setInviteProfileId(prof.id);
                        setInviteAgentId(prof.agent);
                        setInviteModel(chatEligibleModelsForProfile(prof).models[0] ?? "");
                      }}
                      className="h-7 w-full rounded-md border border-field bg-canvas px-2 text-xs text-l1 outline-none focus:border-cta"
                    >
                      {usableProfiles.map((p) => (
                        <option key={p.id} value={p.id}>
                          {agentLabel(p.agent)} · {p.name}
                        </option>
                      ))}
                    </Select>
                  </label>
                  <label className="space-y-1 sm:col-span-4">
                    <span className="block text-micro text-l3">读写范围</span>
                    <Select
                      data-invite-permission-select="1"
                      value={inviteReadonly ? "readonly" : "writable"}
                      onChange={(e) => setInviteReadonly(e.target.value === "readonly")}
                      className="h-7 w-full rounded-md border border-field bg-canvas px-2 text-xs text-l1 outline-none focus:border-cta"
                    >
                      <option value="readonly">只读审阅（不改项目文件）</option>
                      <option value="writable">请求批准后可协助修改</option>
                    </Select>
                  </label>
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
                  <label className="space-y-1 sm:col-span-5">
                    <span className="block text-micro text-l3">指定模型名</span>
                    <input
                      type="text"
                      value={inviteModel}
                      onChange={(e) => setInviteModel(e.target.value)}
                      placeholder="留空使用连接默认模型"
                      className="h-7 w-full rounded-md border border-field bg-canvas px-2 font-mono text-micro text-l1 outline-none focus:border-cta"
                    />
                  </label>
                  <label className="space-y-1 sm:col-span-7">
                    <span className="block text-micro text-l3">停止条件</span>
                    <input
                      type="text"
                      value={stopCondition}
                      onChange={(e) => setStopCondition(e.target.value)}
                      className="h-7 w-full rounded-md border border-field bg-canvas px-2 text-xs text-l1 outline-none focus:border-cta"
                    />
                  </label>
                </div>
              </div>
            )}

            {/* 轮数与花费上限（硬守 20 轮上限与花费上限） */}
            <div className="grid grid-cols-1 gap-3 rounded-xl border border-hairline bg-inset/35 p-3 sm:grid-cols-2">
              <label className="space-y-1">
                <span className="block text-micro font-medium text-l2">
                  最大轮数（1～{MAX_INDEPENDENT_REVIEW_ROUNDS} 轮上限）
                </span>
                <input
                  type="number"
                  min={1}
                  max={MAX_INDEPENDENT_REVIEW_ROUNDS}
                  data-review-max-rounds="1"
                  value={maxRounds}
                  onChange={(e) => setMaxRounds(Number(e.target.value))}
                  className="h-7 w-full rounded-md border border-field bg-canvas px-2 text-xs text-l1 outline-none focus:border-cta"
                />
              </label>

              <label className="space-y-1">
                <span className="block text-micro font-medium text-l2">花费上限（美元）</span>
                <Select
                  data-review-budget-select="1"
                  value={budgetUsd ?? 0}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    setBudgetUsd(v > 0 ? v : null);
                  }}
                  className="h-7 w-full rounded-md border border-field bg-canvas px-2 text-xs text-l1 outline-none focus:border-cta"
                >
                  <option value={2}>$2 上限</option>
                  <option value={5}>$5 上限</option>
                  <option value={10}>$10 上限</option>
                  <option value={0}>不限花费（仍受 20 轮约束）</option>
                </Select>
              </label>
            </div>
          </>
        )}

        {error && (
          <p
            role="alert"
            className="rounded-lg border border-warn-text/30 bg-warn/40 px-3 py-2 text-xs text-warn-text"
          >
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}
