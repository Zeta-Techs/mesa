import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  ExternalLink,
  ListChecks,
  Lock,
  Maximize2,
  RefreshCw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { openFileInWindow, resolveFileWindowTarget } from "../file-window-open";
import { pathWithin, samePath } from "../path-utils";
import type { CheckpointEntry } from "../turn-checkpoints";
import { IS_WINDOWS } from "../hotkeys";
import { checkSourceLabel, isTrustedMachineCheck, type CheckItem } from "../research-checks";
import {
  acquireResearchPaneMount,
  bindCandidateToLock,
  buildBatchReworkOrder,
  listAsideCarryNotes,
  removeAsideCarryNote,
  subscribeAsideCarryNotes,
  createSignoffTargetLock,
  isStepSavedToRoot,
  releaseResearchPaneMount,
  resolveLedgerReadRoots,
  resolveLedgerWriteRoot,
  type CandidateReceiptDto,
  type SignoffTargetLock,
} from "../research-signoff";
import { toast } from "../toast";
import { useAppStore } from "../store";
import {
  isPaywallTaskTitle,
  isPendingConfirmTaskTitle,
  type PaywallStepTarget,
  type PendingConfirmStepTarget,
} from "../step-flow";
import { subscribeResearchPaneTab, useResearchChecklist } from "../use-research-checklist";
import { buildGuidanceCard } from "../workspace-flow";
import PaywallModal, { loadPaywallTarget } from "./PaywallModal";
import PendingConfirmModal, { loadPendingConfirmTarget } from "./PendingConfirmModal";
import type { ProjectConfigReadDto, WorkspaceDto, WorkspaceHealthDto, WorkspaceDeliverableReviewDto, WorkspaceMergeResultDto } from "../types";

type InnerTab = "tasks" | "signoff";

interface ToFetchRow {
  raw: string;
  title: string;
  done: boolean;
}

function parseSimpleToFetch(text: string): ToFetchRow[] {
  const rows: ToFetchRow[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().match(/^\d+\.\s*(✓\s*)?(.+)$/);
    if (!m) continue;
    rows.push({
      raw: line.trim(),
      done: Boolean(m[1]),
      title: m[2].trim(),
    });
  }
  return rows;
}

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
  useEffect(() => subscribeResearchPaneTab((tab) => setInnerTab(tab)), []);
  const { snapshot: checklist, refresh: refreshChecklist } = useResearchChecklist(projectRoot, {
    enabled: active,
  });
  const [mountBlockedBy, setMountBlockedBy] = useState<string | null>(null);
  const [loadedProjectRoot, setLoadedProjectRoot] = useState<string | null>(null);
  const [settledProjectRoot, setSettledProjectRoot] = useState<string | null>(null);
  const [cfgRead, setCfgRead] = useState<ProjectConfigReadDto | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceDto[]>([]);
  const [selectedStepName, setSelectedStepName] = useState<string>("");

  // R12：待获取文献清单及其真实落盘根
  const [toFetchText, setToFetchText] = useState<string | null>(null);
  const [toFetchRoot, setToFetchRoot] = useState<string>(projectRoot);
  const [busCarryNotes, setBusCarryNotes] = useState<readonly string[]>(() => listAsideCarryNotes());
  useEffect(() => subscribeAsideCarryNotes(() => setBusCarryNotes(listAsideCarryNotes())), []);
  const mergedAsideNotes = useMemo(() => [...asideCarryNotes, ...busCarryNotes], [asideCarryNotes, busCarryNotes]);
  const [toFetchBusy, setToFetchBusy] = useState(false);

  // 唯一签字台锁定对象：打开/手选步骤后固定，不随 activeCwd 聚焦漂移
  const [lock, setLock] = useState<SignoffTargetLock | null>(null);
  const [receipt, setReceipt] = useState<CandidateReceiptDto | null>(null);
  const [reviewed, setReviewed] = useState<{ sha: string; token: string } | null>(null);
  const sciDiffs = receipt?.sciDiffs ?? [];
  const [verifying, setVerifying] = useState(false);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedCheckIds, setSelectedCheckIds] = useState<ReadonlySet<string>>(() => new Set());
  const [reworkNote, setReworkNote] = useState("");
  const [adopting, setAdopting] = useState(false);

  // T04a / T04b：主对话原地打开「待确认文献」与「待获取全文」大窗（不跳 workspaces 页）
  const [pendingModalOpen, setPendingModalOpen] = useState(false);
  const [pendingTarget, setPendingTarget] = useState<PendingConfirmStepTarget | null>(null);
  const [pendingSyncTick, setPendingSyncTick] = useState(0);
  const [paywallModalOpen, setPaywallModalOpen] = useState(false);
  const [paywallTarget, setPaywallTarget] = useState<PaywallStepTarget | null>(null);
  const [paywallSyncTick, setPaywallSyncTick] = useState(0);
  const pendingOpenSeqRef = useRef(0);
  const paywallOpenSeqRef = useRef(0);
  const projectLoadSeqRef = useRef(0);
  const toFetchLoadSeqRef = useRef(0);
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
    toFetchLoadSeqRef.current += 1;
    setPendingModalOpen(false);
    setPendingTarget(null);
    setPaywallModalOpen(false);
    setPaywallTarget(null);
    if (projectChanged) {
      setLoadedProjectRoot(null);
      setSettledProjectRoot(null);
      setCfgRead(null);
      setWorkspaces([]);
      setSelectedStepName("");
      setToFetchText(null);
      setToFetchRoot(projectRoot);
      setToFetchBusy(false);
      setLock(null);
      setReceipt(null);
      setReviewed(null);
      setVerifyError(null);
      setLoadError(null);
      setSelectedCheckIds(new Set());
    }
    return () => {
      pendingOpenSeqRef.current += 1;
      paywallOpenSeqRef.current += 1;
      projectLoadSeqRef.current += 1;
      toFetchLoadSeqRef.current += 1;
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
        setSettledProjectRoot(targetProject);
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
      setSettledProjectRoot(targetProject);
    } catch (reason) {
      if (!isStale()) {
        setLoadError(`无法加载项目与工作区：${String(reason)}`);
        setSettledProjectRoot(targetProject);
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

  // 首次锁定签字目标（一旦锁定，切换聊天焦点栏 activeCwd 不会漂移 lock！）
  useEffect(() => {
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
  }, [loadedProjectRoot, projectRoot, activeStep?.name, activeStepWs?.id, activeStepWs?.worktreePath, activeStepWs?.branch, stepSaved, lock]);

  // R12：按已保存/未保存严格确定 papers/to-fetch.md 的读源顺序与写根目录（带代次防跨项目迟到响应串数据，A08）
  async function loadToFetchLedger() {
    const targetProject = projectRoot;
    const seq = ++toFetchLoadSeqRef.current;
    const isStale = () =>
      seq !== toFetchLoadSeqRef.current ||
      !samePath(currentProjectRootRef.current, targetProject, IS_WINDOWS);
    const readRoots = resolveLedgerReadRoots({
      projectRoot: targetProject,
      dataWsPath: activeStepWs?.worktreePath ?? null,
      saved: stepSaved,
      workspaceStatus: activeStepWs?.status ?? null,
      mergedAt: activeStepWs?.mergedAt ?? null,
      isWindows: IS_WINDOWS,
    });
    const writeRoot = resolveLedgerWriteRoot({
      projectRoot: targetProject,
      dataWsPath: activeStepWs?.worktreePath ?? null,
      saved: stepSaved,
      workspaceStatus: activeStepWs?.status ?? null,
      mergedAt: activeStepWs?.mergedAt ?? null,
    });
    setToFetchRoot(writeRoot);
    for (const root of readRoots) {
      try {
        const res = await invoke<{ text: string } | null>("read_research_ledger", {
          path: `${root}/papers/to-fetch.md`,
          root,
        });
        if (isStale()) return;
        if (res && typeof res.text === "string") {
          setToFetchText(res.text);
          return;
        }
      } catch {
        if (isStale()) return;
        /* 尝试下一个候选根 */
      }
    }
    if (!isStale()) {
      setToFetchText(null);
    }
  }

  const projectSettled = Boolean(
    settledProjectRoot && samePath(settledProjectRoot, projectRoot, IS_WINDOWS),
  );
  useEffect(() => {
    if (!active || !projectSettled) return;
    void loadToFetchLedger();
  }, [active, projectSettled, projectRoot, activeStepWs?.worktreePath, activeStepWs?.mergedAt, stepSaved]);

  async function removeToFetchEntry(title: string) {
    if (toFetchBusy) return;
    const writingProject = projectRoot;
    setToFetchBusy(true);
    try {
      if (!samePath(currentProjectRootRef.current, writingProject, IS_WINDOWS)) return;
      // R12：保存后的步骤恒写项目根台账，绝不落进旧隔离副本
      const targetRoot = resolveLedgerWriteRoot({
        projectRoot: writingProject,
        dataWsPath: activeStepWs?.worktreePath ?? null,
        saved: stepSaved,
        workspaceStatus: activeStepWs?.status ?? null,
        mergedAt: activeStepWs?.mergedAt ?? null,
      });
      await invoke<boolean>("drop_fetch_line", {
        path: `${targetRoot}/papers/to-fetch.md`,
        root: targetRoot,
        doi: "",
        title,
      });
      if (!samePath(currentProjectRootRef.current, writingProject, IS_WINDOWS)) return;
      toast("已从项目根待获取清单移除", "info");
      await loadToFetchLedger();
      void refreshChecklist();
    } catch (reason) {
      if (samePath(currentProjectRootRef.current, writingProject, IS_WINDOWS)) {
        toast(`修改待获取清单失败：${String(reason)}`, "error");
      }
    } finally {
      if (samePath(currentProjectRootRef.current, writingProject, IS_WINDOWS)) {
        setToFetchBusy(false);
      }
    }
  }

  function relockToStep(stepName: string) {
    if (verifying || adopting) return;
    setVerifyError(null);
    setSelectedStepName(stepName);
    const step = projectCfgRead?.config.steps.find((s) => s.name === stepName);
    const ws = step
      ? projectWorkspaces.find((w) => w.name === step.workspaceName && w.status === "active") ??
        projectWorkspaces.find((w) => w.name === step.workspaceName) ??
        null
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
    setSelectedCheckIds(new Set());
  }

  async function runIndependentVerification() {
    if (!lock || verifying || adopting) return;
    setReceipt(null);
    setReviewed(null);
    setVerifying(true);
    setVerifyError(null);
    try {
      const candidateDir = lock.dataWsPath ?? lock.projectRoot;
      const ws = workspaces.find((w) => w.id === lock.dataWsId && !lock.saved);
      const health = ws && await invoke<WorkspaceHealthDto>("workspace_health", { id: ws.id });
      if (health?.uncommitted) throw new Error("工作区还有未提交改动。请先提交，再独立重跑核验。");
      const sha = health?.worktreeHead ?? null;
      if (ws && !/^[0-9a-f]{40}$/i.test(sha ?? "")) throw new Error("无法读取工作区的提交 SHA，请检查 Git 状态。");
      const delivery = ws && await invoke<WorkspaceDeliverableReviewDto>("workspace_review_deliverables", { id: ws.id });
      const checkpoint = checkpoints?.[checkpoints.length - 1];
      const rec = await invoke<CandidateReceiptDto>("candidate_verify_run", {
        projectRoot: lock.projectRoot,
        candidateDir,
        baseBranch: ws?.baseBranch ?? null,
        deliverableRels: delivery?.files.map((file) => file.path) ?? [],
        checkpointSessionKey: checkpoint?.sessionKey ?? null,
        checkpointId: checkpoint?.id ?? null,
      });
      if (sha && rec.identity.headCommit !== sha) throw new Error("核验期间工作区提交发生变化，请重新核验。");
      if (sha && delivery) setReviewed({ sha, token: delivery.token });
      setReceipt(rec);
      setLock(bindCandidateToLock(lock, rec.candidateId, sha));
    } catch (reason) {
      setVerifyError(String(reason));
    } finally {
      setVerifying(false);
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
    try {
      const health = await invoke<WorkspaceHealthDto>("workspace_health", { id: lock.dataWsId });
      if (health.uncommitted) throw new Error("工作区还有未提交改动，请提交后重新核验。");
      if (health.worktreeHead !== reviewed.sha) throw new Error("工作区提交已变，请重新核验当前候选。");
      const result = await invoke<WorkspaceMergeResultDto>("merge_workspace", {
        id: lock.dataWsId,
        archive: false,
        expectReviewedSha: reviewed.sha,
        expectDeliveryToken: reviewed.token,
        expectCandidateId: receipt.candidateId,
      });
      if (result.failedPhase || !result.merged || result.ledgerWritten === false) throw new Error(result.message);
      setReceipt(null);
      setReviewed(null);
      toast("已通过候选身份校验并保存进项目", "success");
      await loadProjectState();
      void refreshChecklist();
      setLock(null);
    } catch (reason) {
      toast(`保存未完成：${String(reason)}。请核对提交与交付清单后重新核验。`, "error");
    } finally {
      setAdopting(false);
    }
  }

  const toFetchRows = useMemo(() => (toFetchText ? parseSimpleToFetch(toFetchText) : []), [toFetchText]);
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
    void loadToFetchLedger();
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
    void loadToFetchLedger();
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
    <div className="flex min-h-0 flex-1 flex-col bg-surface text-xs text-l1">
      {/* 顶部分段：任务与清单 / 审阅与签字 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-hairline px-3 py-2">
        <div className="flex items-center gap-1 rounded-md bg-inset p-0.5">
          <button
            type="button"
            onClick={() => setInnerTab("tasks")}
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
                  className="inline-flex items-center gap-1 rounded border border-err-border px-1.5 py-0.5 text-micro text-err-text hover:bg-err-bg/40"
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
              <div className="rounded border border-err-border bg-err-bg/35 px-2 py-1.5 text-micro text-err-text">
                读取失败：{checklist.error}
              </div>
            ) : checklist.status === "loading" ? (
              <p className="text-micro text-l4">正在按检索步核对纳入台账、PDF 全文与待审成果…</p>
            ) : (
              <div className="space-y-1">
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
                      {checklist.pendingConfirmCount > 0 ? `${checklist.pendingConfirmCount} 篇` : "已清零"}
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
                      {checklist.missingFulltextCount > 0 ? `还缺 ${checklist.missingFulltextCount} 篇` : "已齐"}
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
                      prefill?.("我准备导入 Zotero 已有文献题录，请先检查项目根 papers/ 台账状态并指导下一步。");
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
                  const ws = projectWorkspaces.find((w) => w.name === step.workspaceName);
                  const saved = isStepSavedToRoot({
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
                          active ? "border-accent bg-inset text-l1" : "border-hairline hover:bg-hover text-l2"
                        }`}
                      >
                        <span className="truncate font-medium">{step.name}</span>
                        <span className="shrink-0 text-micro text-l4">
                          {saved ? "已保存进项目根" : ws?.status === "active" ? "独立副本进行中" : "未开始"}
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
                待获取文献清单（写入根：{samePath(toFetchRoot, projectRoot, IS_WINDOWS) ? "项目根台账" : "活跃步骤副本"}）
              </span>
              <button
                type="button"
                onClick={() => void loadToFetchLedger()}
                className="text-micro text-l3 hover:text-l1"
              >
                刷新
              </button>
            </div>
            {toFetchRows.length === 0 ? (
              <p className="text-micro text-l4">暂无待获取全文条目。</p>
            ) : (
              <ul className="space-y-1">
                {toFetchRows.slice(0, 30).map((row, i) => (
                  <li
                    key={`${row.title}-${i}`}
                    className="flex items-center justify-between gap-2 rounded border border-hairline px-2 py-1"
                  >
                    <span className={`min-w-0 flex-1 truncate ${row.done ? "line-through text-l4" : "text-l1"}`}>
                      {row.title}
                    </span>
                    {!row.done && (
                      <button
                        type="button"
                        disabled={toFetchBusy}
                        onClick={() => void removeToFetchEntry(row.title)}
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
      ) : (
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
          {/* 对象锁定条（不随当前聚焦栏漂移） */}
          <div className="rounded-md border border-hairline bg-inset/60 px-2.5 py-2">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1 font-medium text-l1">
                <Lock size={11} className="text-l3" />
                锁定签字对象：{lock?.stepName ?? "未选择"}
              </span>
              <button
                type="button"
                disabled={!lock || verifying || adopting}
                onClick={() => void runIndependentVerification()}
                className="inline-flex items-center gap-1 rounded border border-field bg-canvas px-2 py-0.5 text-micro text-l1 hover:bg-hover disabled:opacity-50"
              >
                <RefreshCw size={11} className={verifying ? "animate-spin" : ""} />
                {verifying ? "Mesa 独立核验中…" : "独立重跑核验"}
              </button>
            </div>
            <p className="mt-1 font-mono text-micro text-l4">
              候选指纹：{lock?.candidateId ? lock.candidateId.slice(0, 12) : "待核验"} · 目标：
              {lock?.dataWsPath ? "隔离副本" : "项目根"}（切换其他对话栏不漂移）
            </p>
          </div>

          {loadError && (
            <div className="rounded-md border border-err-border bg-err-bg/40 px-2.5 py-2 text-micro text-err-text">
              {loadError}
            </div>
          )}

          {verifyError && (
            <div className="rounded-md border border-err-border bg-err-bg/40 px-2.5 py-2 text-micro text-err-text">
              核验失败：{verifyError}
            </div>
          )}

          {receipt && (
            <div className="space-y-2">
              <div className="flex items-center justify-between rounded-md border border-hairline px-2.5 py-1.5">
                <span className="inline-flex items-center gap-1.5 font-medium">
                  {receipt.verdict === "all_passed" ? (
                    <ShieldCheck size={14} className="text-ok-text" />
                  ) : (
                    <AlertTriangle size={14} className="text-warn-text" />
                  )}
                  {receipt.verdict === "all_passed"
                    ? "Mesa 独立核验通过"
                    : receipt.verdict === "incomplete_coverage"
                      ? "存在未覆盖大文件（未全量通过）"
                      : receipt.verdict === "blocked"
                        ? "核验发现拦下项"
                        : "存在待你判断项"}
                </span>
                <span className="text-micro text-l4">
                  {receipt.trustLevel === "mesa_verified" ? "权威收据 · Mesa 核对" : "AI 自查"}
                </span>
              </div>

              <p className="text-micro text-l3">
                发送前快照：{receipt.attribution.snapshotBeforeSend ? "已取得" : "缺失或不适用于当前候选"} ·
                发送前脏改动：{receipt.attribution.dirtyBeforeTurn == null ? "未知" : receipt.attribution.dirtyBeforeTurn ? "有" : "无"} ·
                运行期间外部改动：{receipt.attribution.externalEditDuringTurn == null ? "无独立监测证据" : receipt.attribution.externalEditDuringTurn ? "已检测到" : "未检测到"}
              </p>
              {[...receipt.attribution.needsReview, ...receipt.attribution.humanOnlyGray].map((file) => (
                <p key={file.path} className="break-words text-micro text-l3">{file.path} · {file.reason}</p>
              ))}

              {!receipt.coverageComplete && receipt.uncoveredPaths.length > 0 && (
                <div className="rounded-md border border-warn-border bg-warn-bg/30 px-2.5 py-1.5 text-micro text-warn-text">
                  以下 {receipt.uncoveredPaths.length} 个文件超出扫描上限未覆盖（R04）：
                  {receipt.uncoveredPaths.slice(0, 5).map((u) => u.path).join("、")}
                </div>
              )}

              {receipt.items.length > 0 && (
                <ul className="space-y-1">
                  {receipt.items.map((item) => (
                    <li key={item.id} className="flex items-start gap-2 rounded border border-hairline px-2 py-1.5">
                      {item.status !== "passed" && (
                        <input
                          type="checkbox"
                          checked={selectedCheckIds.has(item.id)}
                          onChange={() => toggleCheck(item.id)}
                          className="mt-0.5"
                          aria-label={`勾选返工：${item.title}`}
                        />
                      )}
                      <div className="min-w-0 flex-1">
                        <p className="text-xs text-l1">{item.title}</p>
                        <p className="text-micro text-l4">
                          {isTrustedMachineCheck(item) ? "Mesa 核对" : checkSourceLabel(item)}
                          {item.target?.file ? ` · ${item.target.file}` : ""}
                        </p>
                      </div>
                    </li>
                  ))}
                </ul>
              )}

              {sciDiffs.length > 0 && (
                <div className="space-y-1 border-t border-hairline pt-2">
                  <p className="text-micro font-medium text-l3">科学数值与引用键变动（四段哨兵）</p>
                  {sciDiffs.map((d) => (
                    <div key={d.path} className="rounded border border-hairline px-2 py-1 text-micro">
                      <p className="font-mono text-l2">{d.path}</p>
                      {d.numbersChanged.map((c, idx) => (
                        <p key={idx} className="text-warn-text">
                          L{c.line} 数值变化：{c.before} → {c.after}
                        </p>
                      ))}
                      {d.numbersAdded.length > 0 && (
                        <p className="text-ok-text">新增数值：{d.numbersAdded.map((n) => n.raw).join("、")}</p>
                      )}
                      {d.numbersRemoved.length > 0 && (
                        <p className="text-err-text">删去数值：{d.numbersRemoved.map((n) => n.raw).join("、")}</p>
                      )}
                      {d.citationsAdded.length > 0 && (
                        <p className="text-ok-text">新增引用：{d.citationsAdded.join(", ")}</p>
                      )}
                      {d.citationsRemoved.length > 0 && (
                        <p className="text-err-text">删去引用：{d.citationsRemoved.join(", ")}</p>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* 侧边对话带回的意见 */}
          {mergedAsideNotes.length > 0 && (
            <div className="space-y-1 rounded-md border border-hairline bg-inset/40 p-2">
              <p className="text-micro font-medium text-l3">侧边对话带回的意见（将并入批量返工单）</p>
              {mergedAsideNotes.map((note, idx) => (
                <div key={idx} className="flex items-start justify-between gap-2 text-micro text-l2">
                  <span className="min-w-0 flex-1 break-words">{note}</span>
                  {(idx < asideCarryNotes.length ? Boolean(onClearAsideCarryNote) : true) && (
                    <button
                      type="button"
                      onClick={() => {
                        if (idx < asideCarryNotes.length) onClearAsideCarryNote?.(idx);
                        else removeAsideCarryNote(idx - asideCarryNotes.length);
                      }}
                      className="shrink-0 text-l4 hover:text-l1"
                    >
                      移除
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* 批量返工单 + 签字采纳 */}
          <div className="space-y-2 border-t border-hairline pt-2">
            <textarea
              value={reworkNote}
              onChange={(e) => setReworkNote(e.target.value)}
              rows={2}
              placeholder="补充返工修改意见（可选）…"
              className="w-full rounded-md border border-field bg-canvas px-2 py-1.5 text-xs text-l1 placeholder:text-l4 focus:outline-none"
            />
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={sendBatchRework}
                className="inline-flex items-center gap-1 rounded-md border border-field px-2.5 py-1 text-micro text-l2 hover:bg-hover hover:text-l1"
              >
                <Send size={11} />
                生成批量返工单
              </button>
              {lock?.dataWsId && receipt && (
                <button
                  type="button"
                  disabled={adopting || verifying || !reviewed || receipt.verdict === "blocked"}
                  onClick={() => void signAndAdoptCandidate()}
                  className="inline-flex items-center gap-1 rounded-md bg-cta-pill-bg px-2.5 py-1 text-micro font-medium text-cta-pill-text disabled:opacity-50"
                >
                  <CheckCircle2 size={11} />
                  {adopting ? "校验采纳中…" : "签字并保存进项目"}
                </button>
              )}
            </div>
          </div>
        </div>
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
    </div>
  );
}
