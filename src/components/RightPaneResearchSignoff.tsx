import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  ClipboardCheck, ExternalLink, ListChecks,
  Maximize2, RefreshCw, ShieldAlert, Sparkles,
} from "lucide-react";
import {
  finalizeResearchAdoption,
  retryResearchAdoptionLedger,
} from "../adoption-outcome";
import { openFileInWindow, resolveFileWindowTarget } from "../file-window-open";
import { pathWithin, samePath } from "../path-utils";
import type { CheckpointEntry } from "../turn-checkpoints";
import { IS_WINDOWS } from "../hotkeys";
import type { CheckItem } from "../research-checks";
import { commitProjectLedger } from "../ledger-commit";
import {
  findLiteratureSearchStep,
  resolveSearchStepReadRoots,
  resolveSearchStepWorkspace,
  type ChecklistToFetchEntry,
} from "../research-checklist";
import {
  acquireResearchPaneMount,
  bindCandidateToLock,
  buildBatchReworkOrder,
  deriveStepAdoptionDisplay,
  extractDeliverableHashes,
  listAsideCarryNotes,
  removeAsideCarryNote,
  subscribeAsideCarryNotes,
  createSignoffTargetLock,
  isStepSavedToRoot,
  releaseResearchPaneMount,
  stepAdoptionDisplayLabel,
  type CandidateReceiptDto,
  type SignoffTargetLock,
} from "../research-signoff";
import { toast } from "../toast";
import { useAppStore } from "../store";
import {
  doiFromToFetchUrl,
  isPaywallTaskTitle,
  isPendingConfirmTaskTitle,
  type PaywallStepTarget,
  type PendingConfirmStepTarget,
} from "../step-flow";
import { subscribeResearchPaneTab, useResearchChecklist } from "../use-research-checklist";
import { buildGuidanceCard } from "../workspace-flow";
import { sealWritingDraftGate } from "../writing-draft-gate";
import type { PartialAdoptionOutcome } from "./AdoptionOutcomeBanners";
import { RightPaneSignoffTabBody } from "./RightPaneSignoffParts";
import { SignoffTargetMissing, useSignoffRequest } from "./useSignoffRequest";
import { triggerMainChatFollowupCheck } from "./MainChatReceiptCards";
import PaywallModal, { loadPaywallTarget } from "./PaywallModal";
import PendingConfirmModal, { loadPendingConfirmTarget } from "./PendingConfirmModal";
import { ChecklistInProgressSection } from "./InlineTaskBlock";
import RightPaneTaskDraftSection from "./RightPaneTaskDraftSection";
import { ResearchMaterialsImportModal } from "./ZoteroImportPanel";
import type { ProjectConfigReadDto, WorkspaceDiffDto, WorkspaceDto, WorkspaceHealthDto, WorkspaceDeliverableReviewDto, WorkspaceMergeResultDto } from "../types";

type InnerTab = "tasks" | "signoff";

/**
 * 运行页右栏「科研签字与任务」唯一工作台（M1b，2026-12-14）：
 * - 任务与清单：读取项目步骤与 `papers/to-fetch.md`（R12：已保存步骤恒锚定项目根台账，绝不回写旧隔离副本）；
 * - 审阅与签字：打开即锁定 `{ dataWsId, dataWsPath, versionId, candidateId }`，切换其他聊天栏绝不漂移目标；
 * - 直接调用后端 `candidate_verify_run` 展示 Mesa 权威收据、R04 未覆盖警告与科学差异，
 *   支持批量返工单（含侧边对话带回意见）及绑定 `expectCandidateId` 采纳合并（R06）。
 */
export default function RightPaneResearchSignoff({
  projectRoot,
  activeCwd,
  active,
  checkpoints,
  asideCarryNotes = [],
  onClearAsideCarryNote,
  onInsertReworkToChat,
  onPrefillPrompt,
  onOpenDesk,
  onOpenWideReview,
}: {
  projectRoot: string;
  activeCwd: string;
  active: boolean;
  checkpoints?: readonly CheckpointEntry[];
  asideCarryNotes?: readonly string[];
  onClearAsideCarryNote?: (index: number) => void;
  onInsertReworkToChat?: (prompt: string) => void;
  onPrefillPrompt?: (text: string) => void;
  onOpenDesk?: () => void;
  onOpenWideReview?: (worktreePath: string) => void;
}) {
  const [innerTab, setInnerTab] = useState<InnerTab>("tasks");
  const innerTabRef = useRef<InnerTab>(innerTab);
  innerTabRef.current = innerTab;
  const { snapshot: checklist, refresh: refreshChecklist } = useResearchChecklist(projectRoot, {
    enabled: active,
  });
  const checklistRef = useRef(checklist);
  checklistRef.current = checklist;
  const refreshChecklistRef = useRef(refreshChecklist);
  refreshChecklistRef.current = refreshChecklist;
  useEffect(
    () =>
      subscribeResearchPaneTab((tab) => {
        const wasSignoff = innerTabRef.current === "signoff";
        setInnerTab(tab);
        if (tab === "tasks" && wasSignoff) {
          void refreshChecklistRef.current();
        }
      }),
    [],
  );
  const [mountBlockedBy, setMountBlockedBy] = useState<string | null>(null);
  const [loadedProjectRoot, setLoadedProjectRoot] = useState<string | null>(null);
  const [cfgRead, setCfgRead] = useState<ProjectConfigReadDto | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceDto[]>([]);
  const [selectedStepName, setSelectedStepName] = useState<string>("");
  const [loadTick, setLoadTick] = useState(0);

  const [busCarryNotes, setBusCarryNotes] = useState<readonly string[]>(() => listAsideCarryNotes());
  useEffect(() => subscribeAsideCarryNotes(() => setBusCarryNotes(listAsideCarryNotes())), []);
  const mergedAsideNotes = useMemo(() => [...asideCarryNotes, ...busCarryNotes], [asideCarryNotes, busCarryNotes]);
  const [toFetchBusy, setToFetchBusy] = useState(false);

  // 唯一签字台锁定对象：打开/手选步骤后固定，不随 activeCwd 聚焦漂移
  const [lock, setLock] = useState<SignoffTargetLock | null>(null);
  const [receipt, setReceipt] = useState<CandidateReceiptDto | null>(null);
  const [reviewed, setReviewed] = useState<{ sha: string; token: string; copiesDraft: boolean } | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedCheckIds, setSelectedCheckIds] = useState<ReadonlySet<string>>(() => new Set());
  const [reworkNote, setReworkNote] = useState("");
  const [adopting, setAdopting] = useState(false);
  const [adoptError, setAdoptError] = useState<string | null>(null);
  const [adoptResultText, setAdoptResultText] = useState<string | null>(null);
  const [partialAdoption, setPartialAdoption] = useState<{
    workspaceId: string;
    stepName: string;
    workspaceName: string | null;
    worktreePath: string | null;
    runId: string | null;
    versionNumber: number | null;
    expectCandidateId: string | null;
    outcome: PartialAdoptionOutcome;
  } | null>(null);
  const [partialRetryBusy, setPartialRetryBusy] = useState(false);
  const [partialRetryError, setPartialRetryError] = useState<string | null>(null);

  // T04a / T04b：主对话原地打开「待确认文献」与「待获取全文」大窗（不跳 workspaces 页）
  const [pendingModalOpen, setPendingModalOpen] = useState(false);
  const [pendingTarget, setPendingTarget] = useState<PendingConfirmStepTarget | null>(null);
  const [pendingSyncTick, setPendingSyncTick] = useState(0);
  const [paywallModalOpen, setPaywallModalOpen] = useState(false);
  const [paywallTarget, setPaywallTarget] = useState<PaywallStepTarget | null>(null);
  const [paywallSyncTick, setPaywallSyncTick] = useState(0);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const pendingOpenSeqRef = useRef(0);
  const paywallOpenSeqRef = useRef(0);
  const projectLoadSeqRef = useRef(0);
  const toFetchWriteSeqRef = useRef(0);
  const verifySeqRef = useRef(0);
  const currentProjectRootRef = useRef(projectRoot);
  currentProjectRootRef.current = projectRoot;
  const loadedProjectRootRef = useRef<string | null>(null);
  loadedProjectRootRef.current = loadedProjectRoot;
  const currentPage = useAppStore((s) => s.page);
  const prevPageRef = useRef(currentPage);
  const prevProjectRootRef = useRef(projectRoot);

  // 切换项目或卸载时立即关闭旧可写大窗、清空旧项目视图并作废全部在途读写请求（A08）
  useEffect(() => {
    const projectChanged = !samePath(prevProjectRootRef.current, projectRoot, IS_WINDOWS);
    prevProjectRootRef.current = projectRoot;
    pendingOpenSeqRef.current += 1;
    paywallOpenSeqRef.current += 1;
    projectLoadSeqRef.current += 1;
    toFetchWriteSeqRef.current += 1;
    verifySeqRef.current += 1;
    setPendingModalOpen(false);
    setPendingTarget(null);
    setPaywallModalOpen(false);
    setPaywallTarget(null);
    setImportModalOpen(false);
    if (projectChanged) {
      setLoadedProjectRoot(null);
      setCfgRead(null);
      setWorkspaces([]);
      setSelectedStepName("");
      setToFetchBusy(false);
      setVerifying(false);
      setLock(null);
      setReceipt(null);
      setReviewed(null);
      setVerifyError(null);
      setLoadError(null);
      setAdoptError(null);
      setAdoptResultText(null);
      setPartialAdoption(null);
      setPartialRetryBusy(false);
      setPartialRetryError(null);
      setSelectedCheckIds(new Set());
    }
    return () => {
      pendingOpenSeqRef.current += 1;
      paywallOpenSeqRef.current += 1;
      projectLoadSeqRef.current += 1;
      toFetchWriteSeqRef.current += 1;
      verifySeqRef.current += 1;
    };
  }, [projectRoot]);

  // 切走当前页面时立即关闭旧可写大窗
  useEffect(() => {
    if (prevPageRef.current !== currentPage) {
      prevPageRef.current = currentPage;
      pendingOpenSeqRef.current += 1;
      paywallOpenSeqRef.current += 1;
      setPendingModalOpen(false);
      setPendingTarget(null);
      setPaywallModalOpen(false);
      setPaywallTarget(null);
      setImportModalOpen(false);
    }
  }, [currentPage]);

  // 同屏单挂载互锁
  useEffect(() => {
    const res = acquireResearchPaneMount(projectRoot, "run-right-pane");
    setMountBlockedBy(res.granted ? null : res.owner);
    return () => releaseResearchPaneMount(projectRoot, "run-right-pane");
  }, [projectRoot]);

  // 加载项目配置与工作区列表
  async function loadProjectState(cancelled = () => false) {
    const targetProject = projectRoot;
    const seq = ++projectLoadSeqRef.current;
    const isStale = () =>
      cancelled() ||
      seq !== projectLoadSeqRef.current ||
      !samePath(currentProjectRootRef.current, targetProject, IS_WINDOWS);
    try {
      const [read, rawWsList] = await Promise.all([
        invoke<ProjectConfigReadDto | null>("read_project_config", { path: targetProject }),
        invoke<WorkspaceDto[] | null>("list_workspaces"),
      ]);
      if (isStale()) return;
      if (!read?.config) {
        return;
      }
      const wsList = Array.isArray(rawWsList) ? rawWsList : [];
      setLoadError(null);
      setCfgRead(read);
      const mine = wsList.filter((w) => samePath(w.repoPath, targetProject, IS_WINDOWS));
      setWorkspaces(mine);
      const focused = mine.find((w) => w.status === "active" && pathWithin(activeCwd, w.worktreePath, IS_WINDOWS));
      const initialStep = read.config.steps.find((s) => s.workspaceName === focused?.name) ?? read.config.steps[0];
      const sameLoaded = Boolean(
        loadedProjectRootRef.current &&
          samePath(loadedProjectRootRef.current, targetProject, IS_WINDOWS),
      );
      setSelectedStepName((prev) => (sameLoaded && prev ? prev : initialStep?.name || "当前工作区"));
      setLoadedProjectRoot(targetProject);
      setLoadTick((n) => n + 1);

      // 若后台工作区已合并/归档或切换为新副本，与当前缓存的清单工作区快照不一致时主动重算（不产生多余重复探测）
      const searchMatch = findLiteratureSearchStep(read.config.steps);
      const liveSearchWs = searchMatch
        ? resolveSearchStepWorkspace(searchMatch.step, mine, targetProject, IS_WINDOWS)
        : null;
      const snap = checklistRef.current;
      if (
        snap.status === "ready" &&
        samePath(snap.projectRoot, targetProject, IS_WINDOWS) &&
        ((snap.searchWorkspaceId ?? null) !== (liveSearchWs?.id ?? null) ||
          (snap.searchWorkspaceStatus ?? null) !== (liveSearchWs?.status ?? null) ||
          (snap.searchWorkspaceMergedAt ?? null) !== (liveSearchWs?.mergedAt ?? null) ||
          (snap.searchWorktreePath ?? null) !== (liveSearchWs?.worktreePath ?? null))
      ) {
        void refreshChecklistRef.current();
      }
    } catch (reason) {
      if (!isStale()) {
        setLoadError(`无法加载项目与工作区：${String(reason)}`);
      }
    }
  }

  // 每次切回本栏或项目登记变化都重读步骤与工作区：后开的步骤副本、刚保存的步骤要能立刻看到；
  // 已锁定的签字对象不受重读影响（锁只在为空时才建）
  const projectsVersion = useAppStore((s) => s.projectsVersion);
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void loadProjectState(() => cancelled);
    return () => { cancelled = true; };
  }, [projectRoot, active, projectsVersion]);

  const projectCfgRead =
    loadedProjectRoot && samePath(loadedProjectRoot, projectRoot, IS_WINDOWS) ? cfgRead : null;
  const projectWorkspaces = useMemo(
    () => workspaces.filter((w) => samePath(w.repoPath, projectRoot, IS_WINDOWS)),
    [workspaces, projectRoot],
  );

  const activeStep = useMemo(
    () =>
      projectCfgRead?.config.steps.find((s) => s.name === selectedStepName) ??
      projectCfgRead?.config.steps[0] ??
      null,
    [projectCfgRead, selectedStepName],
  );

  const activeStepWs = useMemo(() => {
    if (!activeStep) {
      return (
        projectWorkspaces.find(
          (w) => w.status === "active" && pathWithin(activeCwd, w.worktreePath, IS_WINDOWS),
        ) ?? null
      );
    }
    return (
      projectWorkspaces.find((w) => w.name === activeStep.workspaceName && w.status === "active") ??
      projectWorkspaces.find((w) => w.name === activeStep.workspaceName) ??
      null
    );
  }, [activeStep, projectWorkspaces, activeCwd]);

  const stepSaved = useMemo(
    () =>
      isStepSavedToRoot({
        workspaceStatus: activeStepWs?.status ?? null,
        mergedAt: activeStepWs?.mergedAt ?? null,
      }),
    [activeStepWs],
  );

  const lockedStepAdoption = useMemo(() => {
    const lockedStep =
      projectCfgRead?.config.steps.find((s) => s.name === (lock?.stepName ?? activeStep?.name)) ??
      activeStep;
    const ws = lockedStep
      ? resolveSearchStepWorkspace(lockedStep, projectWorkspaces, projectRoot, IS_WINDOWS)
      : activeStepWs;
    return deriveStepAdoptionDisplay({
      seedComplete: lockedStep?.seedComplete,
      workspaceStatus: ws?.status ?? null,
      mergedAt: ws?.mergedAt ?? null,
    });
  }, [projectCfgRead, lock?.stepName, activeStep, projectWorkspaces, projectRoot, activeStepWs]);

  const signoffRequest = useSignoffRequest({
    projectRoot,
    loadTick,
    steps: projectCfgRead?.config.steps ?? [],
    workspaces: projectWorkspaces,
    busy: adopting || partialRetryBusy,
    lockedStepName: lock?.stepName ?? null,
    reload: () => void loadProjectState(),
    showSignoff: () => setInnerTab("signoff"),
    relockToStep,
    clearLock: () => {
      setLock(null);
      setReceipt(null);
      setReviewed(null);
    },
  });

  // 首次锁定签字目标（一旦锁定，切换聊天焦点栏 activeCwd 不会漂移 lock！）；有指定对象还没认出来时不代选
  useEffect(() => {
    if (signoffRequest.hold) return;
    if (!loadedProjectRoot || !samePath(loadedProjectRoot, projectRoot, IS_WINDOWS)) return;
    if (lock && samePath(lock.projectRoot, projectRoot, IS_WINDOWS)) return;
    const stepName = activeStep?.name ?? "当前候选";
    setLock(
      createSignoffTargetLock({
        projectRoot,
        stepName,
        dataWsId: activeStepWs?.id ?? null,
        dataWsPath: stepSaved ? null : (activeStepWs?.worktreePath ?? null),
        versionId: activeStepWs?.branch ?? "HEAD",
        saved: stepSaved,
      }),
    );
  }, [loadedProjectRoot, projectRoot, activeStep?.name, activeStepWs?.id, activeStepWs?.worktreePath, activeStepWs?.branch, stepSaved, lock, signoffRequest.hold]);

  // R12 + T05：待获取清单写入根始终锚定检索步（绝不随右栏当前选中的精读/写作步漂移）
  const searchWriteRoot = useMemo(() => {
    const steps = projectCfgRead?.config.steps ?? [];
    const searchMatch = findLiteratureSearchStep(steps);
    if (searchMatch) {
      return resolveSearchStepReadRoots({
        projectRoot,
        step: searchMatch.step,
        workspaces: projectWorkspaces,
        isWindows: IS_WINDOWS,
      }).writeRoot;
    }
    return samePath(checklist.projectRoot, projectRoot, IS_WINDOWS)
      ? checklist.toFetchWriteRoot
      : projectRoot;
  }, [projectCfgRead, projectRoot, projectWorkspaces, checklist.projectRoot, checklist.toFetchWriteRoot]);

  async function removeToFetchEntry(entry: ChecklistToFetchEntry) {
    if (toFetchBusy) return;
    const writingProject = projectRoot;
    const seq = ++toFetchWriteSeqRef.current;
    const isStale = () =>
      seq !== toFetchWriteSeqRef.current ||
      !samePath(currentProjectRootRef.current, writingProject, IS_WINDOWS);
    setToFetchBusy(true);
    try {
      const [liveCfg, rawWsList] = await Promise.all([
        invoke<ProjectConfigReadDto | null>("read_project_config", { path: writingProject }),
        invoke<WorkspaceDto[] | null>("list_workspaces"),
      ]);
      if (isStale()) return;
      const liveSteps = liveCfg?.config?.steps ?? projectCfgRead?.config.steps ?? [];
      const liveMine = (Array.isArray(rawWsList) ? rawWsList : projectWorkspaces).filter((w) =>
        samePath(w.repoPath, writingProject, IS_WINDOWS),
      );
      const searchMatch = findLiteratureSearchStep(liveSteps);
      const resolved = searchMatch
        ? resolveSearchStepReadRoots({
            projectRoot: writingProject,
            step: searchMatch.step,
            workspaces: liveMine,
            isWindows: IS_WINDOWS,
          })
        : { writeRoot: writingProject, savedToRoot: true };
      const targetRoot = resolved.writeRoot;
      await invoke<boolean>("drop_fetch_line", {
        path: `${targetRoot.replace(/[\\/]+$/, "")}/papers/to-fetch.md`,
        root: targetRoot,
        doi: doiFromToFetchUrl(entry.url) ?? "",
        title: entry.title,
      });
      if (isStale()) return;
      if (resolved.savedToRoot && samePath(targetRoot, writingProject, IS_WINDOWS)) {
        void commitProjectLedger(writingProject, ["papers/to-fetch.md"]);
      }
      toast(
        samePath(targetRoot, writingProject, IS_WINDOWS)
          ? "已从项目根待获取清单移除"
          : "已从检索工作区待获取清单移除",
        "info",
      );
      await refreshChecklist();
    } catch (reason) {
      if (!isStale()) {
        toast(`修改待获取清单失败：${String(reason)}`, "error");
      }
    } finally {
      if (samePath(currentProjectRootRef.current, writingProject, IS_WINDOWS)) {
        setToFetchBusy(false);
      }
    }
  }

  function relockToStep(stepName: string) {
    if (adopting) return;
    signoffRequest.clearMissing();
    verifySeqRef.current += 1;
    setVerifying(false);
    setVerifyError(null);
    setSelectedStepName(stepName);
    const step = projectCfgRead?.config.steps.find((s) => s.name === stepName);
    const ws = step
      ? resolveSearchStepWorkspace(step, projectWorkspaces, projectRoot, IS_WINDOWS)
      : null;
    const saved = isStepSavedToRoot({
      workspaceStatus: ws?.status ?? null,
      mergedAt: ws?.mergedAt ?? null,
    });
    setLock(
      createSignoffTargetLock({
        projectRoot,
        stepName,
        dataWsId: ws?.id ?? null,
        dataWsPath: saved ? null : (ws?.worktreePath ?? null),
        versionId: ws?.branch ?? "HEAD",
        saved,
      }),
    );
    setReceipt(null);
    setReviewed(null);
    setAdoptError(null);
    setAdoptResultText(null);
    setSelectedCheckIds(new Set());
  }

  async function runIndependentVerification() {
    if (!lock || verifying || adopting) return;
    const verifyProject = projectRoot;
    const seq = ++verifySeqRef.current;
    const isStale = () =>
      seq !== verifySeqRef.current ||
      !samePath(currentProjectRootRef.current, verifyProject, IS_WINDOWS);
    setReceipt(null);
    setReviewed(null);
    setVerifying(true);
    setVerifyError(null);
    try {
      const candidateDir = lock.dataWsPath ?? lock.projectRoot;
      const ws = workspaces.find((w) => w.id === lock.dataWsId && !lock.saved);
      const health = ws && await invoke<WorkspaceHealthDto>("workspace_health", { id: ws.id });
      if (isStale()) return;
      if (health?.uncommitted) throw new Error("工作区还有未提交改动。请先提交，再独立重跑核验。");
      const sha = health?.worktreeHead ?? null;
      if (ws && !/^[0-9a-f]{40}$/i.test(sha ?? "")) throw new Error("无法读取工作区的提交 SHA，请检查 Git 状态。");
      const delivery = ws && await invoke<WorkspaceDeliverableReviewDto>("workspace_review_deliverables", { id: ws.id });
      if (isStale()) return;
      const checkpoint = checkpoints?.[checkpoints.length - 1];
      const rec = await invoke<CandidateReceiptDto>("candidate_verify_run", {
        projectRoot: lock.projectRoot,
        candidateDir,
        baseBranch: ws?.baseBranch ?? null,
        deliverableRels: delivery?.files.map((file) => file.path) ?? [],
        checkpointSessionKey: checkpoint?.sessionKey ?? null,
        checkpointId: checkpoint?.id ?? null,
      });
      if (isStale()) return;
      if (sha && rec.identity.headCommit !== sha) throw new Error("核验期间工作区提交发生变化，请重新核验。");
      if (sha && delivery) setReviewed({
        sha,
        token: delivery.token,
        copiesDraft: delivery.files.some((file) => file.disposition === "copy" && file.path === "manuscript/draft.md"),
      });
      setReceipt(rec);
      setLock(
        bindCandidateToLock(lock, rec.candidateId, sha, {
          headCommit: sha,
          deliveryToken: delivery?.token ?? null,
          deliverableHashes: extractDeliverableHashes(delivery?.files, rec.identity.deliverableHashes),
        }),
      );
    } catch (reason) {
      if (!isStale()) setVerifyError(String(reason));
    } finally {
      if (!isStale()) setVerifying(false);
    }
  }

  function toggleCheck(id: string) {
    setSelectedCheckIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function sendBatchRework() {
    if (!lock) return;
    const picked: CheckItem[] = (receipt?.items ?? []).filter((i) => selectedCheckIds.has(i.id));
    const order = buildBatchReworkOrder({
      lock,
      selectedChecks: picked,
      manualNote: reworkNote,
      asideNotes: mergedAsideNotes,
    });
    if (!order) {
      toast("先勾选要修改的核验条目或写一句意见", "info");
      return;
    }
    onInsertReworkToChat?.(order);
    setReworkNote("");
    toast("已生成批量返工单并填进对话输入框", "success");
  }

  async function signAndAdoptCandidate() {
    if (!lock?.dataWsId || !receipt || !reviewed || adopting || verifying) return;
    setAdopting(true);
    setAdoptError(null);
    setAdoptResultText(null);
    const targetProject = projectRoot;
    const lockedWs = workspaces.find((w) => w.id === lock.dataWsId) ?? activeStepWs;
    const wsName = lockedWs?.name ?? activeStep?.workspaceName ?? null;
    const commonMeta = {
      projectRoot: targetProject,
      stepName: lock.stepName,
      workspaceId: lock.dataWsId,
      workspaceName: wsName,
      worktreePath: lock.dataWsPath,
      runId: lock.runId,
      versionNumber: lock.versionNumber,
    };
    try {
      const health = await invoke<WorkspaceHealthDto>("workspace_health", { id: lock.dataWsId });
      if (health.uncommitted || health.worktreeHead !== reviewed.sha) {
        const preErr = health.uncommitted
          ? "工作区还有未提交改动，请提交后重新核验。"
          : "工作区提交已变，请重新核验当前候选。";
        const report = await finalizeResearchAdoption({
          ...commonMeta,
          mergeError: preErr,
          fallbackPhase: health.uncommitted ? "uncommitted" : "candidate_stale",
        });
        if (report.outcome.status === "failed") {
          const msg = `${report.outcome.headline}：${report.outcome.reason}`;
          setAdoptError(msg);
          toast(msg, "error");
        }
        void triggerMainChatFollowupCheck(targetProject);
        return;
      }
      let result: WorkspaceMergeResultDto | null = null;
      let mergeErr: unknown = null;
      try {
        const draftStep = projectCfgRead?.config.steps.find((step) => step.workspaceName === wsName);
        if (draftStep?.skills?.includes("review-writing") && lock.dataWsPath &&
          draftStep.expectedArtifacts?.some((path) => path.replace(/\\/g, "/").replace(/^\.\//, "") === "manuscript/draft.md")) {
          const diff = reviewed.copiesDraft ? null : await invoke<WorkspaceDiffDto>("workspace_diff", { worktreePath: lock.dataWsPath });
          if (reviewed.copiesDraft || diff?.files.some((file) => file.path === "manuscript/draft.md")) {
            await sealWritingDraftGate({ id: lock.dataWsId, projectRoot: targetProject, worktreeRoot: lock.dataWsPath, isWindows: IS_WINDOWS });
          }
        }
        result = await invoke<WorkspaceMergeResultDto>("merge_workspace", {
          id: lock.dataWsId,
          archive: false,
          expectReviewedSha: reviewed.sha,
          expectDeliveryToken: reviewed.token,
          expectCandidateId: receipt.candidateId,
        });
      } catch (err) {
        mergeErr = err;
      }
      const report = await finalizeResearchAdoption({
        ...commonMeta,
        mergeResult: result,
        mergeError: mergeErr,
      });
      void triggerMainChatFollowupCheck(targetProject);
      if (report.outcome.status === "failed") {
        setPartialAdoption(null);
        const msg = `${report.outcome.headline}：${report.outcome.reason}`;
        setAdoptError(msg);
        toast(msg, "error");
        return;
      }
      if (report.outcome.status === "partial") {
        setPartialRetryError(null);
        setPartialAdoption({ ...commonMeta, expectCandidateId: receipt.candidateId, outcome: report.outcome });
        toast(report.outcome.headline, "error");
        return;
      }
      setPartialAdoption(null);
      setReceipt(null);
      setReviewed(null);
      setAdoptResultText(report.outcome.headline);
      toast(report.outcome.headline, "success");
      await loadProjectState();
      void refreshChecklist();
      setLock(null);
    } finally {
      setAdopting(false);
    }
  }

  async function retrySignoffPartialLedger() {
    if (!partialAdoption || partialRetryBusy) return;
    setPartialRetryBusy(true);
    setPartialRetryError(null);
    try {
      const report = await retryResearchAdoptionLedger({
        projectRoot,
        stepName: partialAdoption.stepName,
        workspaceId: partialAdoption.workspaceId,
        workspaceName: partialAdoption.workspaceName,
        worktreePath: partialAdoption.worktreePath,
        runId: partialAdoption.runId,
        versionNumber: partialAdoption.versionNumber,
        expectCandidateId: partialAdoption.expectCandidateId,
      });
      void triggerMainChatFollowupCheck(projectRoot);
      if (report.outcome.status === "succeeded") {
        setPartialAdoption(null);
        setReceipt(null);
        setReviewed(null);
        setAdoptError(null);
        setAdoptResultText(report.outcome.headline);
        toast(report.outcome.headline, "success");
        await loadProjectState();
        void refreshChecklist();
        setLock(null);
      } else if (report.outcome.status === "partial") {
        setPartialAdoption({ ...partialAdoption, outcome: report.outcome });
      } else {
        setPartialRetryError(report.outcome.reason);
      }
    } finally {
      setPartialRetryBusy(false);
    }
  }

  const guidance = useMemo(
    () => buildGuidanceCard({ name: "", workMode: "research" }, projectCfgRead?.config.steps.length ?? 0),
    [projectCfgRead?.config.steps.length],
  );
  // 两份文献清单的大窗口定位到带对应人工事项的检索步，直接在当前对话页原地打开
  const listStepIndex = (match: (title: string) => boolean) =>
    projectCfgRead?.config.steps.findIndex((s) => (s.humanTasks ?? []).some((h) => match(h.title))) ?? -1;
  const pendingStepIndex = listStepIndex(isPendingConfirmTaskTitle);
  const paywallStepIndex = listStepIndex(isPaywallTaskTitle);

  async function openPendingConfirmInPlace() {
    const openingRoot = projectRoot;
    const seq = ++pendingOpenSeqRef.current;
    try {
      const target = await loadPendingConfirmTarget(openingRoot);
      if (seq !== pendingOpenSeqRef.current) return;
      if (!samePath(currentProjectRootRef.current, openingRoot, IS_WINDOWS)) return;
      if (!target) {
        toast("当前项目未找到带待确认文献事项的检索步骤", "info");
        return;
      }
      setPendingTarget(target);
      setPendingModalOpen(true);
    } catch (reason) {
      if (seq !== pendingOpenSeqRef.current) return;
      if (!samePath(currentProjectRootRef.current, openingRoot, IS_WINDOWS)) return;
      toast(`读取待确认文献目标失败：${String(reason)}`, "error");
    }
  }

  async function syncAfterPendingConfirmChange(expectedRoot: string) {
    if (!samePath(currentProjectRootRef.current, expectedRoot, IS_WINDOWS)) return;
    try {
      const live = await loadPendingConfirmTarget(expectedRoot);
      if (!samePath(currentProjectRootRef.current, expectedRoot, IS_WINDOWS) || !live) return;
    } catch {
      return;
    }
    void refreshChecklist();
    useAppStore.getState().bumpHumanTasks();
  }

  function closePendingConfirmInPlace() {
    const closingRoot = pendingTarget?.projectRoot ?? projectRoot;
    setPendingModalOpen(false);
    setPendingTarget(null);
    setPendingSyncTick((t) => t + 1);
    void syncAfterPendingConfirmChange(closingRoot);
  }

  async function openPaywallInPlace() {
    const openingRoot = projectRoot;
    const seq = ++paywallOpenSeqRef.current;
    try {
      const target = await loadPaywallTarget(openingRoot);
      if (seq !== paywallOpenSeqRef.current) return;
      if (!samePath(currentProjectRootRef.current, openingRoot, IS_WINDOWS)) return;
      if (!target) {
        toast("当前项目未找到带待获取全文事项的检索步骤", "info");
        return;
      }
      setPaywallTarget(target);
      setPaywallModalOpen(true);
    } catch (reason) {
      if (seq !== paywallOpenSeqRef.current) return;
      if (!samePath(currentProjectRootRef.current, openingRoot, IS_WINDOWS)) return;
      toast(`读取待获取全文目标失败：${String(reason)}`, "error");
    }
  }

  async function syncAfterPaywallChange(expectedRoot: string) {
    if (!samePath(currentProjectRootRef.current, expectedRoot, IS_WINDOWS)) return;
    try {
      const live = await loadPaywallTarget(expectedRoot);
      if (!samePath(currentProjectRootRef.current, expectedRoot, IS_WINDOWS) || !live) return;
    } catch {
      return;
    }
    void refreshChecklist();
    useAppStore.getState().bumpHumanTasks();
  }

  function closePaywallInPlace() {
    const closingRoot = paywallTarget?.projectRoot ?? projectRoot;
    setPaywallModalOpen(false);
    setPaywallTarget(null);
    setPaywallSyncTick((t) => t + 1);
    void syncAfterPaywallChange(closingRoot);
  }

  async function openPdfInChatRightPane(pdfPath: string, source: "pending" | "paywall") {
    const ownerRoot =
      (source === "paywall" ? paywallTarget?.projectRoot : pendingTarget?.projectRoot) ??
      projectRoot;
    if (!samePath(currentProjectRootRef.current, ownerRoot, IS_WINDOWS)) return;
    const absPath = /^(?:[a-zA-Z]:[\\/]|\/)/.test(pdfPath)
      ? pdfPath
      : `${ownerRoot.replace(/[\\/]+$/, "")}/${pdfPath.replace(/^[\\/]+/, "")}`;
    const externalOpen = await invoke<boolean>("file_viewer_is_open").catch(() => false);
    if (!samePath(currentProjectRootRef.current, ownerRoot, IS_WINDOWS)) return;
    if (externalOpen) {
      await openFileInWindow({
        projectRoot: ownerRoot,
        path: absPath,
        from: source === "paywall" ? "待获取清单" : "待确认的文献",
      });
      return;
    }
    if (source === "paywall") closePaywallInPlace();
    else closePendingConfirmInPlace();
    const { root, name } = resolveFileWindowTarget({ projectRoot: ownerRoot, path: absPath });
    useAppStore.getState().setPreviewReq({ path: absPath, name, root });
  }

  if (mountBlockedBy) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-xs text-l3">
        <ShieldAlert size={18} className="text-warn-text" />
        <p>当前项目已在另一处挂载科研签字台（{mountBlockedBy}），已自动防重以避开双写冲突。</p>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-canvas text-xs text-l1">
      {/* 顶部分段：任务与清单 / 审阅与签字 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-hairline px-3 py-2">
        <div className="flex items-center gap-1 rounded-md bg-inset p-0.5">
          <button
            type="button"
            onClick={() => {
              const wasSignoff = innerTabRef.current === "signoff";
              setInnerTab("tasks");
              if (wasSignoff) void refreshChecklist();
            }}
            className={`inline-flex items-center gap-1 rounded px-2 py-1 text-micro transition-colors ${
              innerTab === "tasks" ? "bg-canvas font-medium text-l1 shadow-xs" : "text-l3 hover:text-l1"
            }`}
          >
            <ListChecks size={12} />
            任务与清单
          </button>
          <button
            type="button"
            onClick={() => setInnerTab("signoff")}
            className={`inline-flex items-center gap-1 rounded px-2 py-1 text-micro transition-colors ${
              innerTab === "signoff" ? "bg-canvas font-medium text-l1 shadow-xs" : "text-l3 hover:text-l1"
            }`}
          >
            <ClipboardCheck size={12} />
            审阅与签字
          </button>
        </div>
        {lock?.dataWsPath && onOpenWideReview && (
          <button
            type="button"
            onClick={() => onOpenWideReview(lock.dataWsPath!)}
            title="展开宽工作面（多文件差异审阅）"
            className="inline-flex items-center gap-1 rounded border border-field px-2 py-1 text-micro text-l2 hover:bg-hover hover:text-l1"
          >
            <ExternalLink size={11} />
            宽屏审阅
          </button>
        )}
      </div>

      {innerTab === "tasks" ? (
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
          {/* 同源待处理清单汇总（T03，与顶栏「清单 n」共享同一份检索步派生结果） */}
          <div className="space-y-1.5 rounded-md border border-hairline bg-inset/40 p-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-micro font-medium text-l2">等你处理</span>
              {checklist.status === "loading" ? (
                <span className="text-micro text-l4">正在读取…</span>
              ) : checklist.status === "error" ? (
                <button
                  type="button"
                  onClick={() => void refreshChecklist()}
                  className="inline-flex items-center gap-1 rounded border border-err-text/30 px-1.5 py-0.5 text-micro text-err-text hover:bg-err/40"
                >
                  <RefreshCw size={10} aria-hidden="true" />
                  重试
                </button>
              ) : (
                <div className="flex items-center gap-1.5">
                  <span className="rounded-full bg-cta-pill px-2 py-0.5 text-micro font-medium text-cta-pill-text">
                    {checklist.groupCount} 组
                  </span>
                  <button
                    type="button"
                    onClick={() => void refreshChecklist()}
                    className="text-micro text-l4 hover:text-l1"
                  >
                    刷新
                  </button>
                </div>
              )}
            </div>

            {checklist.status === "error" ? (
              <div className="rounded border border-err-text/30 bg-err/35 px-2 py-1.5 text-micro text-err-text">
                读取失败：{checklist.error}
              </div>
            ) : checklist.status === "loading" ? (
              <p className="text-micro text-l4">正在按检索步核对纳入台账、PDF 全文与待审成果…</p>
            ) : (
              <div className="space-y-1">
                {checklist.includedCount > 0 && (
                  <p data-rightpane-formal-count={String(checklist.includedCount)} className="tabular-nums text-micro text-l3">
                    纳入 {checklist.includedCount} 篇 · 全文 {checklist.fulltextCount}
                    {checklist.abstractOnlyCount > 0 ? ` · 仅摘要 ${checklist.abstractOnlyCount}` : ""}
                    {checklist.missingFulltextCount > 0 ? ` · 缺全文 ${checklist.missingFulltextCount}` : ""}
                  </p>
                )}
                {checklist.candidateDiff?.hasChanges && (
                  <p
                    data-rightpane-candidate-diff="1"
                    className="rounded border border-warn-text/30 bg-warn/30 px-2 py-1 tabular-nums text-micro text-warn-text"
                  >
                    {checklist.candidateDiff.summaryText}
                  </p>
                )}
                {(checklist.hasPendingTask || pendingStepIndex >= 0) && (
                  <button
                    type="button"
                    onClick={() => void openPendingConfirmInPlace()}
                    title="原地打开检索步的待确认文献大窗口：逐篇纳入或排除、看摘要、批量筛选与一键撤销"
                    className="flex w-full items-center justify-between gap-2 rounded-md border border-field bg-canvas px-2.5 py-1.5 text-left text-micro text-l2 hover:bg-hover hover:text-l1"
                  >
                    <span className="inline-flex items-center gap-1.5 font-medium text-l1">
                      <Maximize2 size={11} aria-hidden="true" />
                      待确认文献
                    </span>
                    <span className="tabular-nums text-l3">
                      {checklist.pendingConfirmCount > 0 ? `${checklist.pendingConfirmCount} 篇` : checklist.hasIncludedFile ? "已清零" : "还没有检索结果"}
                    </span>
                  </button>
                )}
                {(checklist.hasPaywallTask || paywallStepIndex >= 0) && (
                  <button
                    type="button"
                    onClick={() => void openPaywallInPlace()}
                    title="原地打开检索步的待获取全文大窗口：按影响因子排序、跳过不需要的、拖入已下载的 PDF 自动匹配"
                    className="flex w-full items-center justify-between gap-2 rounded-md border border-field bg-canvas px-2.5 py-1.5 text-left text-micro text-l2 hover:bg-hover hover:text-l1"
                  >
                    <span className="inline-flex items-center gap-1.5 font-medium text-l1">
                      <Maximize2 size={11} aria-hidden="true" />
                      待获取全文
                    </span>
                    <span className="tabular-nums text-l3">
                      {checklist.missingFulltextCount > 0
                        ? `还缺 ${checklist.missingFulltextCount} 篇${checklist.abstractOnlyCount > 0 ? ` · 仅摘要 ${checklist.abstractOnlyCount}` : ""}`
                        : !checklist.hasToFetchFile ? "还没有清单" : `已齐${checklist.abstractOnlyCount > 0 ? ` · 仅摘要 ${checklist.abstractOnlyCount}` : ""}`}
                    </span>
                  </button>
                )}
                {checklist.reviewCandidateCount > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      const first = checklist.reviewCandidates[0];
                      if (first) relockToStep(first.stepName);
                      setInnerTab("signoff");
                    }}
                    title="切换到审阅与签字页核对检索报告及交付物"
                    className="flex w-full items-center justify-between gap-2 rounded-md border border-field bg-canvas px-2.5 py-1.5 text-left text-micro text-l2 hover:bg-hover hover:text-l1"
                  >
                    <span className="inline-flex min-w-0 items-center gap-1.5 truncate font-medium text-l1">
                      <ClipboardCheck size={11} className="shrink-0" aria-hidden="true" />
                      <span className="truncate">
                        待审成果（{checklist.reviewCandidates.map((c) => c.stepName).join("、")}）
                      </span>
                    </span>
                    <span className="shrink-0 tabular-nums text-l3">{checklist.reviewCandidateCount} 份</span>
                  </button>
                )}
                {!checklist.hasPendingTask &&
                  !checklist.hasPaywallTask &&
                  pendingStepIndex < 0 &&
                  paywallStepIndex < 0 &&
                  checklist.reviewCandidateCount === 0 && (
                    <p className="text-micro text-l4">当前没有待你确认的文献或待审成果。</p>
                  )}
              </div>
            )}
          </div>

          <ChecklistInProgressSection projectRoot={projectRoot} cfg={projectCfgRead?.config ?? null} workspaces={projectWorkspaces} />
          <RightPaneTaskDraftSection
            projectRoot={projectRoot}
            cfg={projectCfgRead?.config ?? null}
            workspaces={projectWorkspaces}
            active={active && innerTab === "tasks"}
            onPrefillPrompt={onPrefillPrompt ?? onInsertReworkToChat}
          />

          {/* 紧凑「开始研究」入口（T03 自顶部工作指引收拢至此，T06/T07 再迁入聊天卡片） */}
          <div className="space-y-1.5">
            <p className="inline-flex items-center gap-1 text-micro font-medium text-l3">
              <Sparkles size={11} className="text-cta" aria-hidden="true" />
              开始研究
            </p>
            <div className="flex flex-wrap gap-1.5">
              {guidance.actions.map((act) => (
                <button
                  key={act.id}
                  type="button"
                  title={act.hint}
                  onClick={() => {
                    const prefill = onPrefillPrompt ?? onInsertReworkToChat;
                    if (act.id === "open_signoff") setInnerTab("signoff");
                    else if (act.id === "open_desk") onOpenDesk?.();
                    else if (act.id === "discuss_task") {
                      prefill?.("我们先一起讨论并确认当前课题/步骤的任务书目标、边界与交付清单。");
                    } else if (act.id === "import_zotero") {
                      setImportModalOpen(true);
                    }
                  }}
                  className="rounded-md border border-hairline bg-canvas px-2 py-1 text-micro text-l2 transition-colors hover:border-field hover:bg-hover hover:text-l1"
                >
                  {act.label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <p className="mb-1.5 text-micro font-medium text-l3">科研步骤（点选以切换签字锁定对象）</p>
            {projectCfgRead?.config.steps.length ? (
              <ul className="space-y-1">
                {projectCfgRead.config.steps.map((step) => {
                  const ws = resolveSearchStepWorkspace(step, projectWorkspaces, projectRoot, IS_WINDOWS);
                  const adoption = deriveStepAdoptionDisplay({
                    seedComplete: step.seedComplete,
                    workspaceStatus: ws?.status ?? null,
                    mergedAt: ws?.mergedAt ?? null,
                  });
                  const active = step.name === lock?.stepName;
                  return (
                    <li key={step.name}>
                      <button
                        type="button"
                        onClick={() => relockToStep(step.name)}
                        className={`flex w-full items-center justify-between rounded-md border px-2.5 py-1.5 text-left transition-colors ${
                          active ? "border-cta-bd bg-inset text-l1" : "border-hairline hover:bg-hover text-l2"
                        }`}
                      >
                        <span className="truncate font-medium">{step.name}</span>
                        <span className="shrink-0 text-micro text-l4">
                          {partialAdoption?.stepName === step.name
                            ? "待补记验收"
                            : stepAdoptionDisplayLabel(adoption)}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="text-micro text-l4">当前目录尚未配置科研流程步骤。</p>
            )}
          </div>

          <div className="border-t border-hairline pt-2.5">
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-micro font-medium text-l3">
                待获取文献清单（写入根：{samePath(searchWriteRoot, projectRoot, IS_WINDOWS) ? "项目根台账" : "活跃步骤副本"}）
              </span>
              <button
                type="button"
                onClick={() => void refreshChecklist()}
                className="text-micro text-l3 hover:text-l1"
              >
                刷新
              </button>
            </div>
            {checklist.status === "loading" ? (
              <p className="text-micro text-l4">正在读取待获取全文清单…</p>
            ) : checklist.status === "error" ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-err-text/30 bg-err/35 px-2 py-1.5 text-micro text-err-text">
                <span className="min-w-0 flex-1 break-words">读取失败：{checklist.error}</span>
                <button
                  type="button"
                  onClick={() => void refreshChecklist()}
                  className="inline-flex shrink-0 items-center gap-1 rounded border border-err-text/30 px-1.5 py-0.5 text-micro hover:bg-err/50"
                >
                  <RefreshCw size={10} aria-hidden="true" />
                  重试
                </button>
              </div>
            ) : checklist.toFetchEntries.length === 0 ? (
              <p className="text-micro text-l4">暂无待获取全文条目。</p>
            ) : (
              <ul className="space-y-1">
                {checklist.toFetchEntries.slice(0, 30).map((row) => (
                  <li
                    key={`${row.line}-${row.title}`}
                    className="flex items-center justify-between gap-2 rounded border border-hairline px-2 py-1"
                  >
                    <span
                      className={`min-w-0 flex-1 truncate ${
                        row.done ? "line-through text-l4" : row.skipped ? "text-l4" : "text-l1"
                      }`}
                    >
                      {row.title}
                    </span>
                    {row.done ? (
                      <span className="shrink-0 text-micro text-done">
                        {row.matchedPdf ? "✓ 已存" : "✓"}
                      </span>
                    ) : row.skipped ? (
                      <span className="shrink-0 rounded-sm bg-inset px-1.5 py-0.5 text-micro text-l4">
                        仅摘要
                      </span>
                    ) : (
                      <button
                        type="button"
                        disabled={toFetchBusy}
                        onClick={() => void removeToFetchEntry(row)}
                        className="shrink-0 rounded border border-field px-1.5 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1 disabled:opacity-50"
                      >
                        移出
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      ) : signoffRequest.missing !== null ? (
        <SignoffTargetMissing
          label={signoffRequest.missing}
          steps={projectCfgRead?.config.steps ?? []}
          onPick={relockToStep}
        />
      ) : (
        <RightPaneSignoffTabBody
          projectRoot={projectRoot}
          lock={lock}
          lockedStepAdoption={lockedStepAdoption}
          verifying={verifying}
          adopting={adopting}
          reviewedReady={Boolean(reviewed)}
          loadError={loadError}
          verifyError={verifyError}
          adoptError={adoptError}
          adoptResultText={adoptResultText}
          partialOutcome={partialAdoption?.outcome ?? null}
          partialRetryBusy={partialRetryBusy}
          partialRetryError={partialRetryError}
          receipt={receipt}
          selectedCheckIds={selectedCheckIds}
          mergedAsideNotes={mergedAsideNotes}
          asideCarryNotesCount={asideCarryNotes.length}
          reworkNote={reworkNote}
          onChangeReworkNote={setReworkNote}
          onRunVerification={() => void runIndependentVerification()}
          onRetryPartialLedger={() => void retrySignoffPartialLedger()}
          onToggleCheck={toggleCheck}
          onClearAsideCarryNote={onClearAsideCarryNote}
          onRemoveBusCarryNote={removeAsideCarryNote}
          onSendBatchRework={sendBatchRework}
          onSignAndAdopt={() => void signAndAdoptCandidate()}
        />
      )}
      <PendingConfirmModal
        open={pendingModalOpen}
        projectRoot={projectRoot}
        target={pendingTarget}
        refreshKey={`chat:${pendingSyncTick}`}
        reverifyBeforeWrite
        onOpenPdf={(path) => void openPdfInChatRightPane(path, "pending")}
        onChanged={() => void syncAfterPendingConfirmChange(pendingTarget?.projectRoot ?? projectRoot)}
        onClose={closePendingConfirmInPlace}
      />
      <PaywallModal
        open={paywallModalOpen}
        projectRoot={projectRoot}
        target={paywallTarget}
        refreshKey={`chat:${paywallSyncTick}`}
        reverifyBeforeWrite
        onOpenPdf={(path) => void openPdfInChatRightPane(path, "paywall")}
        onChanged={() => void syncAfterPaywallChange(paywallTarget?.projectRoot ?? projectRoot)}
        onClose={closePaywallInPlace}
      />
      <ResearchMaterialsImportModal
        open={importModalOpen}
        projectPath={projectRoot}
        initialMode={projectCfgRead?.config.litSource === "folder" ? "local" : "zotero"}
        onClose={() => setImportModalOpen(false)}
        onImported={() => {
          void loadProjectState();
          void refreshChecklist();
        }}
      />
    </div>
  );
}
