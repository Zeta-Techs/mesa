/**
 * 科研工作区统一审阅会话 Hook（T12，验收 A26、A27、A28）：
 * - 打开即固化 `SignoffTargetLock`（项目、工作区、轮次、候选、HEAD 提交、交付令牌、产物指纹、v 号）；
 * - 后台只读探测实时漂移（`probe_candidate_live` + `workspace_health`），绝不静默切换当前已锁视图；
 * - 管理项目根 `.ccode/local/review-records/<slug>.json` 的结构化行级批注、重定位与侧聊导入；
 * - 管理发回前核对面板、双目标附言草稿隔离、新会话最小交接简报（`relay_prepare` 单次缓存）与防重投递。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { composeRelayPrompt } from "./chat-relay";
import { reviewerOptionKey, type ReviewerOption } from "./cross-review";
import { absUnderRoot } from "./diff-view";
import {
  FRESH_RETURN_LEAD,
  writingReturnPrompt,
  type ReviewAnnotate,
  type WritingReviewHit,
} from "./draft-review";
import { IS_WINDOWS } from "./hotkeys";
import { errorText } from "./mesa-errors";
import { samePath } from "./path-utils";
import { buildWorkspaceTerminalRequest } from "./pipeline-start";
import { stepSlotKey, taskBindingLaunch } from "./project-agents";
import { checkReviewNote, type CheckItem } from "./research-checks";
import type { CandidateReceiptDto } from "./research-signoff";
import {
  REVIEW_ANNOTATIONS_CHANGED_EVENT,
  buildAnnotationAnchor,
  coalesceReviewSendBack,
  computeReviewSendKey,
  formatCombinedReviewNotesMd,
  relocateAnnotationList,
  reviewWorkspaceSlug,
  selectAnnotationsForSendTarget,
  sha256HexUtf8,
  type ReviewAnnotation,
  type ReviewAnnotationInput,
  type ReviewAnnotationSource,
  type ReviewRecordDto,
  type ReviewSendTargetKind,
} from "./review-annotations";
import {
  bindCandidateToLock,
  compareReviewLock,
  createSignoffTargetLock,
  extractDeliverableHashes,
  type ReviewLockComparison,
  type SignoffTargetLock,
} from "./review-lock";
import type { ReviewQuote } from "./review-marks";
import { bringLatest, type ConfirmFn } from "./step-latest";
import { withLatestNote } from "./step-loop";
import type { PendingTerminal } from "./store";
import { toast } from "./toast";
import {
  AGENTS,
  type Profile,
  type ProjectStepDto,
  type SessionMetaDto,
  type WorkspaceDeliverableReviewDto,
  type WorkspaceDiffDto,
  type WorkspaceDto,
  type WorkspaceHealthDto,
} from "./types";

interface CandidateLiveProbeDto {
  candidateId: string;
  headCommit?: string | null;
  deliverableHashes: Record<string, string>;
  latestVerifiedCandidateId?: string | null;
  hasReceiptForLive: boolean;
}

export interface ResearchReviewContext {
  root: string;
  workspace: WorkspaceDto;
  step: ProjectStepDto;
  stepNo: number;
  artifactDir: string;
  hasReproduction: boolean;
}

function isUnimplementedCommandError(err: unknown, command: string): boolean {
  const msg = String(err ?? "").trim();
  return msg === command || msg === `Error: ${command}` || msg.endsWith(`: ${command}`);
}

function normalizeWorktreeRelPath(worktreePath: string, rawFile: string): string {
  const wt = worktreePath.replace(/\\/g, "/").replace(/\/+$/, "");
  const clean = rawFile.trim().replace(/\\/g, "/");
  if (!clean) return "";
  if (wt && clean.toLowerCase().startsWith(`${wt.toLowerCase()}/`)) {
    return clean.slice(wt.length + 1).replace(/^\/+/, "");
  }
  return clean.replace(/^\.\//, "").replace(/^\/+/, "");
}

const agentLabelOf = (id: string) => AGENTS.find((a) => a.id === id)?.label ?? id;

export function useResearchReviewSession({
  worktreePath,
  runId,
  researchContext,
  readOnlyRunReview,
  diff,
  health,
  deliveryReview,
  hasUncommitted,
  mergedAt,
  reviewNotes,
  setReviewNotes,
  writingHits,
  reviewerChoices,
  profiles,
  confirmFn,
  onReloadLatestSnapshot,
  onDispatchedReturn,
  onOpenSidebar,
}: {
  worktreePath: string;
  runId: string | null;
  researchContext: ResearchReviewContext | null;
  readOnlyRunReview: boolean;
  diff: WorkspaceDiffDto | null;
  health: WorkspaceHealthDto | null;
  deliveryReview: WorkspaceDeliverableReviewDto | null;
  hasUncommitted: boolean;
  mergedAt: string | null;
  reviewNotes: string;
  setReviewNotes: (next: string) => void;
  writingHits: readonly WritingReviewHit[];
  reviewerChoices: ReviewerOption[];
  profiles: Profile[];
  confirmFn: ConfirmFn;
  onReloadLatestSnapshot: () => Promise<{
    diff: WorkspaceDiffDto | null;
    health: WorkspaceHealthDto | null;
    delivery: WorkspaceDeliverableReviewDto | null;
  }>;
  onDispatchedReturn: (req: PendingTerminal) => void;
  onOpenSidebar: () => void;
}) {
  const isResearchReview = Boolean(
    !readOnlyRunReview &&
      researchContext &&
      samePath(researchContext.root, worktreePath, IS_WINDOWS),
  );

  const workspaceSlug = useMemo(
    () =>
      researchContext
        ? reviewWorkspaceSlug(researchContext.step.name, researchContext.workspace.name)
        : "",
    [researchContext],
  );

  const [reviewLock, setReviewLock] = useState<SignoffTargetLock | null>(null);
  const reviewLockRef = useRef<SignoffTargetLock | null>(null);
  reviewLockRef.current = reviewLock;

  const [receipt, setReceipt] = useState<CandidateReceiptDto | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [drift, setDrift] = useState<ReviewLockComparison>({
    drifted: false,
    kind: "none",
    reason: "",
    needsReverify: false,
  });
  const [loadedUnverifiedReason, setLoadedUnverifiedReason] = useState<string | null>(null);

  const [annotations, setAnnotations] = useState<ReviewAnnotation[]>([]);
  const annotationsRef = useRef<ReviewAnnotation[]>([]);
  annotationsRef.current = annotations;
  const [versionNumber, setVersionNumber] = useState(1);
  const [dispatchedSendKeys, setDispatchedSendKeys] = useState<string[]>([]);

  const [sendBackOpen, setSendBackOpen] = useState(false);
  const [sendTargetKind, setSendTargetKind] = useState<ReviewSendTargetKind>("original");
  const [freshOptionKey, setFreshOptionKey] = useState<string>("");
  const [sendDrafts, setSendDrafts] = useState<{ original: string; fresh: string }>({
    original: "",
    fresh: "",
  });
  const [sendBackBusy, setSendBackBusy] = useState(false);
  const [sendBackError, setSendBackError] = useState<string | null>(null);
  const [originalSessionSummary, setOriginalSessionSummary] = useState<string | null>(null);

  const lockedWorktreeRef = useRef<string | null>(null);
  const sessionGenRef = useRef(0);
  const handoffCacheRef = useRef(new Map<string, string | null>());
  const completedSendKeysRef = useRef(new Set<string>());

  // 切换工作副本路径时重置本审阅会话状态
  useEffect(() => {
    sessionGenRef.current += 1;
    lockedWorktreeRef.current = null;
    handoffCacheRef.current.clear();
    completedSendKeysRef.current.clear();
    setReviewLock(null);
    reviewLockRef.current = null;
    setReceipt(null);
    setVerifying(false);
    setVerifyError(null);
    setDrift({ drifted: false, kind: "none", reason: "", needsReverify: false });
    setLoadedUnverifiedReason(null);
    setAnnotations([]);
    annotationsRef.current = [];
    setVersionNumber(1);
    setDispatchedSendKeys([]);
    setSendBackOpen(false);
    setSendTargetKind("original");
    setSendDrafts({ original: "", fresh: "" });
    setSendBackBusy(false);
    setSendBackError(null);
    setOriginalSessionSummary(null);
  }, [worktreePath]);

  /** 读取批注涉及的目标文件最新内容并跑确定性重定位，必要时回写后端 */
  const relocateAnnotationsAgainstWorktree = useCallback(
    async (
      list: readonly ReviewAnnotation[],
      projectRoot: string,
      slug: string,
      gen: number,
    ): Promise<ReviewAnnotation[]> => {
      const filePaths = Array.from(
        new Set(list.map((a) => a.filePath.trim()).filter((p) => p.length > 0)),
      );
      if (filePaths.length === 0) return [...list];

      const filesByPath: Record<string, { text: string | null; version: string | null }> = {};
      await Promise.all(
        filePaths.map(async (rel) => {
          try {
            const preview = await invoke<{ text: string }>("read_file_preview", {
              path: absUnderRoot(worktreePath, rel),
              root: worktreePath,
            });
            filesByPath[rel] = {
              text: preview.text,
              version: sha256HexUtf8(preview.text),
            };
          } catch {
            filesByPath[rel] = { text: null, version: null };
          }
        }),
      );
      if (gen !== sessionGenRef.current) return [...list];

      const { annotations: nextList, patches } = relocateAnnotationList(list, filesByPath);
      if (patches.length > 0) {
        await invoke<ReviewRecordDto>("update_review_annotations_batch", {
          projectRoot,
          workspaceSlug: slug,
          patches,
        }).catch(() => null);
      }
      return nextList;
    },
    [worktreePath],
  );

  // 首次在打开时固化审阅锁、加载批注台账并获取初始权威候选指纹
  useEffect(() => {
    if (!isResearchReview || !researchContext || !diff || !health || !deliveryReview) return;
    if (lockedWorktreeRef.current && samePath(lockedWorktreeRef.current, worktreePath, IS_WINDOWS)) {
      return;
    }
    lockedWorktreeRef.current = worktreePath;
    const gen = sessionGenRef.current;
    const projectRoot = researchContext.workspace.repoPath;
    const stepName = researchContext.step.name;
    const wsName = researchContext.workspace.name;
    const slug = reviewWorkspaceSlug(stepName, wsName);
    const initialHead = health.worktreeHead ?? null;
    const initialCand = deliveryReview.candidateId ?? null;

    const initialLock = createSignoffTargetLock({
      projectRoot,
      stepName,
      dataWsId: diff.workspaceId,
      dataWsPath: worktreePath,
      runId,
      headCommit: initialHead,
      versionId: initialHead ?? diff.branch,
      candidateId: initialCand,
      deliveryToken: deliveryReview.token,
      deliverableHashes: extractDeliverableHashes(deliveryReview.files),
      versionNumber: 1,
      saved: Boolean(mergedAt && health.ahead === 0),
    });
    setReviewLock(initialLock);
    reviewLockRef.current = initialLock;

    void (async () => {
      let currentVer = 1;
      try {
        const rec = await invoke<ReviewRecordDto>("read_review_record", {
          projectRoot,
          workspaceSlug: slug,
          workspaceId: diff.workspaceId,
          workspaceName: wsName,
          stepName,
          headCommit: initialHead,
          candidateId: initialCand,
        });
        if (gen !== sessionGenRef.current) return;
        currentVer = Math.max(1, rec.currentVersion || 1);
        setVersionNumber(currentVer);
        setDispatchedSendKeys(rec.dispatchedSendKeys ?? []);
        setSendDrafts({
          original: rec.sendDrafts?.original ?? "",
          fresh: rec.sendDrafts?.fresh ?? "",
        });
        const relocated = await relocateAnnotationsAgainstWorktree(
          rec.annotations ?? [],
          projectRoot,
          slug,
          gen,
        );
        if (gen !== sessionGenRef.current) return;
        setAnnotations(relocated);
        setReviewLock((prev) =>
          prev
            ? bindCandidateToLock(prev, prev.candidateId ?? "", prev.versionId, {
                versionNumber: currentVer,
              })
            : prev,
        );
      } catch (err) {
        if (!isUnimplementedCommandError(err, "read_review_record") && gen === sessionGenRef.current) {
          /* 旧测试桩未实现 read_review_record 时保持空内存态 */
        }
      }

      // 探测原执行会话摘要（供发回核对面板展示）
      void invoke<SessionMetaDto[]>("list_sessions")
        .then((sessions) => {
          if (gen !== sessionGenRef.current || !Array.isArray(sessions)) return;
          const hit = sessions.find(
            (s) =>
              s.workspace === wsName &&
              samePath(s.projectPath, projectRoot, IS_WINDOWS) &&
              !s.archived &&
              !s.internal,
          );
          if (hit) {
            setOriginalSessionSummary(
              `接回原对话（${agentLabelOf(hit.agent)} · ${hit.sessionId.slice(0, 8)}）`,
            );
          }
        })
        .catch(() => {});

      // 若尚未带权威 candidateId 且无未提交改动，首次独立核验一次以绑定初始候选
      if (!initialCand && !hasUncommitted) {
        try {
          const verified = await invoke<CandidateReceiptDto>("candidate_verify_run", {
            projectRoot,
            candidateDir: worktreePath,
            baseBranch: diff.baseBranch ?? null,
            deliverableRels: deliveryReview.files.map((f) => f.path),
            checkpointSessionKey: null,
            checkpointId: null,
          });
          if (gen !== sessionGenRef.current || !verified?.candidateId) return;
          if (
            initialHead &&
            verified.identity?.headCommit &&
            verified.identity.headCommit !== initialHead
          ) {
            // 首次核验期间工作树已推进新提交：不静默换锁，直接标漂移提示用户
            setDrift({
              drifted: true,
              kind: "head_changed",
              reason: "工作区有新提交",
              needsReverify: true,
            });
            return;
          }
          setReceipt(verified);
          const recorded = await invoke<ReviewRecordDto>("record_review_version", {
            projectRoot,
            workspaceSlug: slug,
            workspaceId: diff.workspaceId,
            workspaceName: wsName,
            stepName,
            headCommit: initialHead,
            candidateId: verified.candidateId,
            runId,
          }).catch(() => null);
          if (gen !== sessionGenRef.current) return;
          const verNum = recorded?.currentVersion ?? currentVer;
          setVersionNumber(verNum);
          setReviewLock((prev) =>
            prev
              ? bindCandidateToLock(prev, verified.candidateId, initialHead ?? prev.versionId, {
                  headCommit: initialHead,
                  deliveryToken: deliveryReview.token,
                  deliverableHashes: extractDeliverableHashes(
                    deliveryReview.files,
                    verified.identity?.deliverableHashes,
                  ),
                  versionNumber: verNum,
                })
              : prev,
          );
        } catch (err) {
          if (!isUnimplementedCommandError(err, "candidate_verify_run") && gen === sessionGenRef.current) {
            setVerifyError(errorText(err));
          }
        }
      }
    })();
  }, [
    deliveryReview,
    diff,
    hasUncommitted,
    health,
    isResearchReview,
    mergedAt,
    relocateAnnotationsAgainstWorktree,
    researchContext,
    runId,
    worktreePath,
  ]);

  // 监听外部（如研讨页「加入本次审阅」）写入结构化批注后自动同步并展开侧栏
  useEffect(() => {
    if (!isResearchReview || !researchContext || !workspaceSlug) return;
    const projectRoot = researchContext.workspace.repoPath;
    const onExternalChange = (e: Event) => {
      const detail = (e as CustomEvent<{ projectRoot?: string; workspaceSlug?: string }>).detail;
      if (!detail?.projectRoot || !samePath(detail.projectRoot, projectRoot, IS_WINDOWS)) return;
      if (detail.workspaceSlug && detail.workspaceSlug !== workspaceSlug) return;
      const gen = sessionGenRef.current;
      void invoke<ReviewRecordDto>("read_review_record", {
        projectRoot,
        workspaceSlug,
        workspaceId: researchContext.workspace.id,
        workspaceName: researchContext.workspace.name,
        stepName: researchContext.step.name,
        headCommit: reviewLockRef.current?.headCommit ?? null,
        candidateId: reviewLockRef.current?.candidateId ?? null,
      })
        .then(async (rec) => {
          if (gen !== sessionGenRef.current) return;
          const relocated = await relocateAnnotationsAgainstWorktree(
            rec.annotations ?? [],
            projectRoot,
            workspaceSlug,
            gen,
          );
          if (gen !== sessionGenRef.current) return;
          setAnnotations(relocated);
          onOpenSidebar();
        })
        .catch(() => {});
    };
    window.addEventListener(REVIEW_ANNOTATIONS_CHANGED_EVENT, onExternalChange);
    return () => window.removeEventListener(REVIEW_ANNOTATIONS_CHANGED_EVENT, onExternalChange);
  }, [
    isResearchReview,
    onOpenSidebar,
    relocateAnnotationsAgainstWorktree,
    researchContext,
    workspaceSlug,
  ]);

  /** 只读探测实时状态与审阅锁是否漂移（不改写已锁视图、不淘汰冻结快照） */
  const probeLiveDrift = useCallback(async (): Promise<ReviewLockComparison> => {
    const lock = reviewLockRef.current;
    if (!isResearchReview || !lock || !lock.dataWsId) {
      return { drifted: false, kind: "none", reason: "", needsReverify: false };
    }
    const gen = sessionGenRef.current;
    try {
      const [liveHealth, liveCand] = await Promise.all([
        invoke<WorkspaceHealthDto>("workspace_health", { id: lock.dataWsId }).catch(() => null),
        invoke<CandidateLiveProbeDto>("probe_candidate_live", {
          projectRoot: lock.projectRoot,
          candidateDir: worktreePath,
          workspaceId: lock.dataWsId,
          baseBranch: diff?.baseBranch ?? null,
          deliverableRels: Object.keys(lock.deliverableHashes),
        }).catch(() => null),
      ]);
      if (gen !== sessionGenRef.current) {
        return { drifted: false, kind: "none", reason: "", needsReverify: false };
      }
      const cmp = compareReviewLock(lock, {
        headCommit: liveCand?.headCommit ?? liveHealth?.worktreeHead ?? null,
        uncommitted: liveHealth?.uncommitted ?? null,
        deliverableHashes: liveCand?.deliverableHashes ?? null,
        candidateId: liveCand?.candidateId ?? null,
        latestVerifiedCandidateId: liveCand?.latestVerifiedCandidateId ?? null,
        hasReceiptForLive: liveCand ? liveCand.hasReceiptForLive : null,
      });
      setDrift(cmp);
      return cmp;
    } catch {
      return drift;
    }
  }, [diff?.baseBranch, drift, isResearchReview, worktreePath]);

  /** 用户显式点「载入新版本」：切换展示最新文件与重定位批注，但保持「需重新核验」直到独立核验通过 */
  const loadNewVersion = useCallback(async () => {
    const lock = reviewLockRef.current;
    if (!lock || verifying) return;
    const gen = sessionGenRef.current;
    const snap = await onReloadLatestSnapshot();
    if (gen !== sessionGenRef.current) return;
    const relocated = await relocateAnnotationsAgainstWorktree(
      annotationsRef.current,
      lock.projectRoot,
      workspaceSlug,
      gen,
    );
    if (gen !== sessionGenRef.current) return;
    setAnnotations(relocated);
    setDrift({ drifted: false, kind: "none", reason: "", needsReverify: false });
    if (lock.candidateId) {
      setLoadedUnverifiedReason("已载入最新内容，保存前需重新核验");
    } else if (snap.health && snap.delivery) {
      setReviewLock(
        createSignoffTargetLock({
          projectRoot: lock.projectRoot,
          stepName: lock.stepName,
          dataWsId: lock.dataWsId,
          dataWsPath: lock.dataWsPath,
          runId: lock.runId,
          headCommit: snap.health.worktreeHead,
          versionId: snap.health.worktreeHead ?? lock.versionId,
          candidateId: snap.delivery.candidateId ?? null,
          deliveryToken: snap.delivery.token,
          deliverableHashes: extractDeliverableHashes(snap.delivery.files),
          versionNumber: lock.versionNumber + 1,
          saved: lock.saved,
        }),
      );
      setVersionNumber((v) => v + 1);
    }
  }, [onReloadLatestSnapshot, relocateAnnotationsAgainstWorktree, verifying, workspaceSlug]);

  /** 用户显式点「重新核验」：刷新最新快照 + 跑 `candidate_verify_run` + 用 `bindCandidateToLock` 更新锁与 v 号 */
  const reverifyCandidate = useCallback(async () => {
    const lock = reviewLockRef.current;
    if (!lock || !researchContext || verifying) return;
    const gen = sessionGenRef.current;
    setVerifying(true);
    setVerifyError(null);
    try {
      const snap = await onReloadLatestSnapshot();
      if (gen !== sessionGenRef.current) return;
      if (snap.health?.uncommitted) {
        throw new Error("工作区还有未提交改动，请先提交再重新核验。");
      }
      const latestSha = snap.health?.worktreeHead ?? lock.headCommit;
      const latestDelivery = snap.delivery ?? deliveryReview;
      const rec = await invoke<CandidateReceiptDto>("candidate_verify_run", {
        projectRoot: lock.projectRoot,
        candidateDir: worktreePath,
        baseBranch: snap.diff?.baseBranch ?? diff?.baseBranch ?? null,
        deliverableRels: latestDelivery?.files.map((f) => f.path) ?? [],
        checkpointSessionKey: null,
        checkpointId: null,
      });
      if (gen !== sessionGenRef.current) return;
      if (latestSha && rec.identity?.headCommit && rec.identity.headCommit !== latestSha) {
        throw new Error("核验期间工作区提交再次变化，请重新核验。");
      }
      setReceipt(rec);
      const recorded = await invoke<ReviewRecordDto>("record_review_version", {
        projectRoot: lock.projectRoot,
        workspaceSlug,
        workspaceId: lock.dataWsId,
        workspaceName: researchContext.workspace.name,
        stepName: lock.stepName,
        headCommit: latestSha,
        candidateId: rec.candidateId,
        runId: lock.runId,
      }).catch(() => null);
      if (gen !== sessionGenRef.current) return;

      const candChanged = Boolean(lock.candidateId && lock.candidateId !== rec.candidateId);
      const nextVer =
        recorded?.currentVersion ?? (candChanged ? lock.versionNumber + 1 : lock.versionNumber);
      setVersionNumber(nextVer);

      const nextLock = bindCandidateToLock(lock, rec.candidateId, latestSha ?? lock.versionId, {
        headCommit: latestSha,
        deliveryToken: latestDelivery?.token ?? lock.deliveryToken,
        deliverableHashes: extractDeliverableHashes(
          latestDelivery?.files,
          rec.identity?.deliverableHashes,
        ),
        versionNumber: nextVer,
      });
      setReviewLock(nextLock);
      reviewLockRef.current = nextLock;
      setDrift({ drifted: false, kind: "none", reason: "", needsReverify: false });
      setLoadedUnverifiedReason(null);

      const relocated = await relocateAnnotationsAgainstWorktree(
        annotationsRef.current,
        lock.projectRoot,
        workspaceSlug,
        gen,
      );
      if (gen === sessionGenRef.current) {
        setAnnotations(relocated);
      }
    } catch (reason) {
      if (gen === sessionGenRef.current) {
        setVerifyError(errorText(reason));
      }
    } finally {
      if (gen === sessionGenRef.current) {
        setVerifying(false);
      }
    }
  }, [
    deliveryReview,
    diff?.baseBranch,
    onReloadLatestSnapshot,
    relocateAnnotationsAgainstWorktree,
    researchContext,
    verifying,
    workspaceSlug,
    worktreePath,
  ]);

  const upsertStructuredAnnotation = useCallback(
    async (opts: {
      filePath: string;
      quote: string;
      comment: string;
      source: ReviewAnnotationSource;
      lineHint?: number | null;
      markPath?: string | null;
    }) => {
      if (!researchContext || !workspaceSlug) return;
      const gen = sessionGenRef.current;
      const projectRoot = researchContext.workspace.repoPath;
      const relFile = normalizeWorktreeRelPath(worktreePath, opts.filePath);
      let fileText: string | null = null;
      if (relFile) {
        try {
          const preview = await invoke<{ text: string }>("read_file_preview", {
            path: absUnderRoot(worktreePath, relFile),
            root: worktreePath,
          });
          fileText = preview.text;
        } catch {
          fileText = null;
        }
      }
      const fileVersion = fileText !== null ? sha256HexUtf8(fileText) : "";
      const anchor = buildAnnotationAnchor(fileText, opts.quote, {
        lineHint: opts.lineHint,
        markPath: opts.markPath,
      });
      const cleanComment = opts.comment.replace(/\s+/g, " ").trim() || "（待补）";
      const annotationInput: ReviewAnnotationInput = {
        filePath: relFile,
        fileVersion,
        anchor,
        comment: cleanComment,
        source: opts.source,
      };

      const rec = await invoke<ReviewRecordDto>("upsert_review_annotation", {
        projectRoot,
        workspaceSlug,
        workspaceId: researchContext.workspace.id,
        workspaceName: researchContext.workspace.name,
        stepName: researchContext.step.name,
        worktreePath,
        headCommit: reviewLockRef.current?.headCommit ?? null,
        candidateId: reviewLockRef.current?.candidateId ?? null,
        runId: reviewLockRef.current?.runId ?? null,
        annotation: annotationInput,
      });
      if (gen !== sessionGenRef.current) return;
      setAnnotations(rec.annotations);
      setVersionNumber(Math.max(1, rec.currentVersion || 1));
      onOpenSidebar();
    },
    [onOpenSidebar, researchContext, workspaceSlug, worktreePath],
  );

  const addSelectionAnnotation = useCallback<ReviewAnnotate>(
    (excerpt, fileName, comment, markPath) => {
      const quote = excerpt.trim();
      if (!quote) return "先划一段文字";
      void upsertStructuredAnnotation({
        filePath: fileName,
        quote,
        comment,
        source: "selection",
        markPath,
      }).catch((err) => toast(`保存批注失败：${String(err)}`, "error"));
      return null;
    },
    [upsertStructuredAnnotation],
  );

  const addCheckStructuredAnnotation = useCallback(
    (item: CheckItem) => {
      const noteText = checkReviewNote(item);
      const relFile = item.target?.file ? normalizeWorktreeRelPath(worktreePath, item.target.file) : "";
      const dup = annotationsRef.current.some(
        (a) =>
          a.source === "check" &&
          a.status !== "resolved" &&
          a.filePath === relFile &&
          a.comment.trim() === noteText.trim(),
      );
      if (dup) {
        onOpenSidebar();
        return;
      }
      void upsertStructuredAnnotation({
        filePath: relFile,
        quote: item.evidence?.quote ?? "",
        comment: noteText,
        source: "check",
        lineHint: item.target?.line ?? null,
      }).catch((err) => toast(`保存核验批注失败：${String(err)}`, "error"));
    },
    [onOpenSidebar, upsertStructuredAnnotation, worktreePath],
  );

  const addCheckBatchStructuredAnnotations = useCallback(
    (items: readonly CheckItem[]) => {
      void (async () => {
        for (const item of items) {
          const noteText = checkReviewNote(item);
          const relFile = item.target?.file
            ? normalizeWorktreeRelPath(worktreePath, item.target.file)
            : "";
          const dup = annotationsRef.current.some(
            (a) =>
              a.source === "check" &&
              a.status !== "resolved" &&
              a.filePath === relFile &&
              a.comment.trim() === noteText.trim(),
          );
          if (dup) continue;
          await upsertStructuredAnnotation({
            filePath: relFile,
            quote: item.evidence?.quote ?? "",
            comment: noteText,
            source: "check",
            lineHint: item.target?.line ?? null,
          });
        }
      })().catch((err) => toast(`批量加入核验意见失败：${String(err)}`, "error"));
    },
    [upsertStructuredAnnotation, worktreePath],
  );

  const isCheckStructuredNoted = useCallback(
    (item: CheckItem): boolean => {
      const noteText = checkReviewNote(item).trim();
      return annotations.some((a) => a.status !== "resolved" && a.comment.trim() === noteText);
    },
    [annotations],
  );

  const importAsideNote = useCallback(
    (note: string, activeFileHint?: string | null) => {
      const clean = note.trim();
      if (!clean) return;
      void upsertStructuredAnnotation({
        filePath: activeFileHint ?? "",
        quote: "",
        comment: clean,
        source: "aside",
      }).catch((err) => toast(`加入审阅批注失败：${String(err)}`, "error"));
    },
    [upsertStructuredAnnotation],
  );

  const updateAnnotationComment = useCallback(
    (id: string, comment: string) => {
      if (!researchContext || !workspaceSlug) return;
      const gen = sessionGenRef.current;
      void invoke<ReviewRecordDto>("update_review_annotations_batch", {
        projectRoot: researchContext.workspace.repoPath,
        workspaceSlug,
        patches: [{ id, comment }],
      })
        .then((rec) => {
          if (gen === sessionGenRef.current) setAnnotations(rec.annotations);
        })
        .catch((err) => toast(`更新批注失败：${String(err)}`, "error"));
    },
    [researchContext, workspaceSlug],
  );

  const toggleAnnotationResolved = useCallback(
    (ann: ReviewAnnotation) => {
      if (!researchContext || !workspaceSlug) return;
      const gen = sessionGenRef.current;
      const nextStatus = ann.status === "resolved" ? "pending" : "resolved";
      void invoke<ReviewRecordDto>("update_review_annotations_batch", {
        projectRoot: researchContext.workspace.repoPath,
        workspaceSlug,
        patches: [{ id: ann.id, status: nextStatus }],
      })
        .then((rec) => {
          if (gen === sessionGenRef.current) setAnnotations(rec.annotations);
        })
        .catch((err) => toast(`更新批注状态失败：${String(err)}`, "error"));
    },
    [researchContext, workspaceSlug],
  );

  const deleteAnnotation = useCallback(
    (annotationId: string) => {
      if (!researchContext || !workspaceSlug) return;
      const gen = sessionGenRef.current;
      void invoke<ReviewRecordDto>("delete_review_annotation", {
        projectRoot: researchContext.workspace.repoPath,
        workspaceSlug,
        annotationId,
      })
        .then((rec) => {
          if (gen === sessionGenRef.current) setAnnotations(rec.annotations);
        })
        .catch((err) => toast(`删除批注失败：${String(err)}`, "error"));
    },
    [researchContext, workspaceSlug],
  );

  // 为正文阅读器构造 CSS 高亮引文列表（同时匹配相对路径与文件名）
  const structuredReviewQuotes = useMemo<ReviewQuote[]>(() => {
    const out: ReviewQuote[] = [];
    for (const ann of annotations) {
      if (ann.status === "resolved" || !ann.filePath || !ann.anchor.quote.trim()) continue;
      const q = ann.anchor.quote.trim();
      out.push({ file: ann.filePath, quote: q });
      const base = ann.filePath.split("/").pop();
      if (base && base !== ann.filePath) {
        out.push({ file: base, quote: q });
      }
    }
    return out;
  }, [annotations]);

  // 发回面板目标、附言草稿隔离与防重发送键
  const selectedFreshOption = useMemo(() => {
    if (reviewerChoices.length === 0) return null;
    if (freshOptionKey) {
      const hit = reviewerChoices.find((o) => reviewerOptionKey(o) === freshOptionKey);
      if (hit) return hit;
    }
    return reviewerChoices[0] ?? null;
  }, [freshOptionKey, reviewerChoices]);

  const effectiveTargetKey = useMemo(() => {
    if (sendTargetKind === "original") return "original";
    return selectedFreshOption ? `fresh:${reviewerOptionKey(selectedFreshOption)}` : "fresh";
  }, [selectedFreshOption, sendTargetKind]);

  const candidateKey = useMemo(
    () => reviewLock?.candidateId || reviewLock?.headCommit || "unverified",
    [reviewLock?.candidateId, reviewLock?.headCommit],
  );

  const { toSend: annotationsToSend, alreadySentToTarget } = useMemo(
    () => selectAnnotationsForSendTarget(annotations, effectiveTargetKey, candidateKey),
    [annotations, candidateKey, effectiveTargetKey],
  );

  const currentTargetDraft = sendDrafts[sendTargetKind];

  const updateCurrentTargetDraft = useCallback(
    (text: string) => {
      const slot = sendTargetKind;
      setSendDrafts((prev) => ({ ...prev, [slot]: text }));
      if (researchContext && workspaceSlug) {
        void invoke<ReviewRecordDto>("save_review_send_draft", {
          projectRoot: researchContext.workspace.repoPath,
          workspaceSlug,
          targetSlot: slot,
          draft: text,
        }).catch(() => {});
      }
    },
    [researchContext, sendTargetKind, workspaceSlug],
  );

  const currentSendKey = useMemo(
    () =>
      computeReviewSendKey({
        candidateKey,
        annotations: annotationsToSend,
        overallNotes: reviewNotes,
        targetDraft: currentTargetDraft,
        targetKey: effectiveTargetKey,
      }),
    [annotationsToSend, candidateKey, currentTargetDraft, effectiveTargetKey, reviewNotes],
  );

  const alreadyDispatchedSameBatch = useMemo(
    () =>
      dispatchedSendKeys.includes(currentSendKey) ||
      (annotationsToSend.length === 0 &&
        alreadySentToTarget.length > 0 &&
        !reviewNotes.trim() &&
        !currentTargetDraft.trim()),
    [
      alreadySentToTarget.length,
      annotationsToSend.length,
      currentSendKey,
      currentTargetDraft,
      dispatchedSendKeys,
      reviewNotes,
    ],
  );

  const confirmSendBack = useCallback(async () => {
    if (!researchContext || !workspaceSlug) return;
    const ws = researchContext.workspace;
    const step = researchContext.step;
    const lock = reviewLockRef.current;
    const targetKind = sendTargetKind;
    const freshOpt = targetKind === "fresh" ? selectedFreshOption : null;
    if (targetKind === "fresh" && !freshOpt) {
      setSendBackError("请先为新会话选择连接与模型");
      return;
    }

    const sendKey = currentSendKey;
    const targetKey = effectiveTargetKey;
    const batch = [...annotationsToSend];
    const overall = reviewNotes.trim();
    const addendum = currentTargetDraft.trim();
    if (batch.length === 0 && !overall && !addendum) {
      setSendBackError("当前没有可发送的批注或意见");
      return;
    }

    setSendBackError(null);
    await coalesceReviewSendBack(
      sendKey,
      dispatchedSendKeys,
      async () => {
        setSendBackBusy(true);
      try {
        const incoming = await bringLatest(ws, step.name, confirmFn, "退回修改");
        if (incoming === null) return false;

        const combinedMd = formatCombinedReviewNotesMd({
          stepName: step.name,
          workspaceName: ws.name,
          versionNumber,
          candidateId: lock?.candidateId,
          headCommit: lock?.headCommit,
          annotations: batch,
          overallNotes: overall,
          targetDraft: addendum,
        });

        await invoke("write_review_notes", {
          worktreePath,
          content: combinedMd,
        });

        let stepL: { agentId: string; profileId: string; model: string } | null = null;
        try {
          const b = await invoke<{ profile: string; model?: string | null } | null>(
            "get_project_agent_binding",
            { projectRoot: ws.repoPath, slot: stepSlotKey(step.name) },
          );
          stepL = taskBindingLaunch(profiles, b);
        } catch {
          stepL = null;
        }

        const basePrompt = writingReturnPrompt({
          notes: combinedMd,
          hits: writingHits,
          rewrite: false,
        });

        let finalPrompt: string;
        let sessionLabel: string;
        let targetAgentId: string | null = null;
        let targetSessionId: string | null = null;

        if (targetKind === "fresh" && freshOpt) {
          targetAgentId = freshOpt.agentId;
          sessionLabel = `新开会话（${agentLabelOf(freshOpt.agentId)} · ${freshOpt.model || freshOpt.profileName}）`;
          let framing: string | null = null;
          const sessions = await invoke<SessionMetaDto[]>("list_sessions").catch(
            () => [] as SessionMetaDto[],
          );
          const prior = Array.isArray(sessions)
            ? sessions.find(
                (s) =>
                  s.workspace === ws.name &&
                  samePath(s.projectPath, ws.repoPath, IS_WINDOWS) &&
                  !s.archived &&
                  !s.internal,
              )
            : undefined;
          if (prior) {
            const cacheKey = `${prior.sessionId}::${freshOpt.agentId}::${candidateKey}`;
            if (handoffCacheRef.current.has(cacheKey)) {
              framing = handoffCacheRef.current.get(cacheKey) ?? null;
            } else {
              const prepared = await invoke<{ framing?: string | null }>("relay_prepare", {
                source: {
                  agent: prior.agent,
                  sessionId: prior.sessionId,
                  filePath: prior.filePath,
                  cwd: ws.worktreePath,
                  title: prior.customTitle?.trim() || prior.title || step.name,
                },
                targetAgent: freshOpt.agentId,
                resumeSession: null,
                withWords: true,
                allowSameAgent: true,
              }).catch(() => null);
              framing = prepared?.framing ?? null;
              handoffCacheRef.current.set(cacheKey, framing);
            }
          }
          const body = withLatestNote(`${FRESH_RETURN_LEAD}\n${basePrompt}`, incoming);
          finalPrompt = framing ? composeRelayPrompt(framing, body) : body;
        } else {
          const sessions = await invoke<SessionMetaDto[]>("list_sessions").catch(
            () => [] as SessionMetaDto[],
          );
          const prior = Array.isArray(sessions)
            ? sessions.find(
                (s) =>
                  s.workspace === ws.name &&
                  samePath(s.projectPath, ws.repoPath, IS_WINDOWS) &&
                  !s.archived &&
                  !s.internal,
              )
            : undefined;
          targetAgentId = prior?.agent ?? stepL?.agentId ?? null;
          targetSessionId = prior?.sessionId ?? null;
          sessionLabel = prior
            ? `原执行会话（${agentLabelOf(prior.agent)}）`
            : "原执行会话";
          finalPrompt = withLatestNote(basePrompt, incoming);
        }

        const returnReq = await buildWorkspaceTerminalRequest(
          ws,
          finalPrompt,
          targetKind === "fresh" && freshOpt
            ? {
                autoStart: true,
                resumeSession: false,
                launch: {
                  agentId: freshOpt.agentId,
                  profileId: freshOpt.profileId,
                  model: freshOpt.model,
                },
              }
            : {
                autoStart: true,
                resumeSession: true,
                stepLaunch: stepL ?? undefined,
              },
        );

        const rec = await invoke<ReviewRecordDto>("mark_review_annotations_sent", {
          projectRoot: ws.repoPath,
          workspaceSlug,
          stepName: step.name,
          workspaceName: ws.name,
          input: {
            annotationIds: batch.map((a) => a.id),
            targetKind,
            targetKey,
            sendKey,
            sessionLabel,
            agentId: targetAgentId,
            sessionId: targetSessionId,
            round: versionNumber,
            candidateId: lock?.candidateId ?? null,
          },
        });
        setAnnotations(rec.annotations);
        setDispatchedSendKeys(rec.dispatchedSendKeys ?? []);
        if (overall) setReviewNotes("");
        setSendBackOpen(false);
        onDispatchedReturn(returnReq);
        return true;
      } catch (reason) {
        setSendBackError(String(reason));
        return false;
      } finally {
        setSendBackBusy(false);
      }
    },
    completedSendKeysRef.current,
    );
  }, [
    annotationsToSend,
    candidateKey,
    confirmFn,
    currentSendKey,
    currentTargetDraft,
    dispatchedSendKeys,
    effectiveTargetKey,
    onDispatchedReturn,
    profiles,
    researchContext,
    reviewNotes,
    selectedFreshOption,
    sendTargetKind,
    setReviewNotes,
    versionNumber,
    workspaceSlug,
    worktreePath,
    writingHits,
  ]);

  const needsReverify =
    isResearchReview &&
    (drift.needsReverify ||
      Boolean(loadedUnverifiedReason) ||
      Boolean(verifyError) ||
      receipt?.verdict === "blocked");

  const reverifyReason =
    drift.reason ||
    loadedUnverifiedReason ||
    verifyError ||
    (receipt?.verdict === "blocked" ? "核验存在拦下项" : "");

  return {
    isResearchReview,
    workspaceSlug,
    reviewLock,
    versionNumber,
    receipt,
    verifying,
    verifyError,
    drift,
    loadedUnverifiedReason,
    needsReverify,
    reverifyReason,
    probeLiveDrift,
    loadNewVersion,
    reverifyCandidate,
    annotations,
    structuredReviewQuotes,
    addSelectionAnnotation,
    addCheckStructuredAnnotation,
    addCheckBatchStructuredAnnotations,
    isCheckStructuredNoted,
    importAsideNote,
    updateAnnotationComment,
    toggleAnnotationResolved,
    deleteAnnotation,
    sendBackOpen,
    setSendBackOpen,
    sendTargetKind,
    setSendTargetKind,
    selectedFreshOption,
    freshOptionKey,
    setFreshOptionKey,
    currentTargetDraft,
    updateCurrentTargetDraft,
    originalSessionSummary,
    annotationsToSend,
    alreadySentToTarget,
    alreadyDispatchedSameBatch,
    sendBackBusy,
    sendBackError,
    confirmSendBack,
  };
}
