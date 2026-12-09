import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Archive, MessageSquare, PanelRightOpen, PauseCircle, PlayCircle, RefreshCw, Users } from "lucide-react";
import { useAppStore } from "../store";
import { IS_WINDOWS } from "../hotkeys";
import { pathKey, samePath } from "../path-utils";
import { toast } from "../toast";
import { runAssistantAction } from "../assistant-actions";
import {
  dispatchWorkOrder,
  kickoffUnstartedStepFromGroup,
  sendToWorkspace,
  stepWorkspace,
} from "../assistant-dispatch";
import { GroupLiveActivityStrip } from "./GroupCoordinatorCards";
import { launchSpecialistTask, stopSpecialistTask } from "../specialist-run";
import { closeoutScanEntries } from "../closeout-pack";
import {
  bumpStepAutoRoundsToday,
  canAutoRunInProject,
  canAutoSelfCheckRetry,
  filterAutoEligibleInboxItems,
  readStepAutoRoundsToday,
  type DelegationConfigDto,
} from "../group-auto-relay";
import {
  buildInboxRoundPrompt,
  selectBatchableInboxItems,
  type OwnerInboxItemDto,
  type OwnerSelfCheckEvalDto,
} from "../owner-inbox";
import type { OwnerDmSnapshotDto } from "../owner-dm";
import {
  assertRoundable,
  boundStepLaunch,
  ensureActive,
  hasUnsavedRound,
  launchRound,
  pickStepWorkspace,
  recordRound,
  SESSION_STARTED_AT,
} from "../step-round";
import { bringLatest, stepBusy } from "../step-latest";
import {
  chainNext,
  followupFiles,
  followupPrompt,
  followupScale,
  notesDroppedIds,
  notesFollowupIds,
  type FollowupScopeDto,
  type ReworkDto,
} from "../step-loop";
import { ROUND_CLAUSE, stepKind } from "../step-kind";
import { readResearchLedger } from "../research-report-load";
import { stepFillsAnySlot, useSkillProvides } from "../skill-slots";
import {
  groupStepperCircleClass,
  overlayLiveGroupOverview,
  type GroupMemberDto,
  type GroupOverviewDto,
  type GroupTodoItemDto,
} from "../project-group";
import { projectAgentLaunch, resolveStepLaunch } from "../project-agents";
import {
  AGENTS,
  type ProjectConfigDto,
  type ProjectConfigReadDto,
  type ProjectDto,
  type WorkspaceDto,
} from "../types";
import { useEmbeddedAssistantSlot, useTodayProjectUsage } from "./use-project-page-hooks";
import { StepperCell, StepperChain, StepperEndDiamond } from "./ProjectGroup";
import ProjectAssistantPanel, {
  type AssistantAsk,
  type EmbeddedExpertTarget,
  type EmbeddedOwnerTarget,
} from "./ProjectAssistantPanel";
import type { ExpertDto } from "../experts";
import CloseoutPack from "./CloseoutPack";
import GroupThreadPage from "./GroupThreadPage";
import GroupOverviewPane, { type GroupRightTab } from "./GroupOverviewPane";
import GroupWelcomeCard from "./GroupWelcomeCard";
import OwnerDmView from "./OwnerDmView";
import { askOwnersInGroup } from "../group-ask-run";
import type { AssistantTurn } from "../project-assistant-run";
import {
  compactPrimaryActionClass,
  ghostActionClass,
  iconActionClass,
  NoticeBar,
  secondaryActionClass,
} from "./PageFrame";

/** 跨项目并发自动接力计数（镜像 Rust 硬封顶：单项目 ≤ 1，跨项目 ≤ 2） */
const autoRelayInFlightByProject = new Map<string, number>();

function globalAutoRelayInFlight(): number {
  let total = 0;
  for (const n of autoRelayInFlightByProject.values()) total += n;
  return total;
}

/** 按项目路径缓存项目群概览，并在短窗内合并重复请求，彻底消除跨项目群切换时的跳变与双发卡顿 */
const groupOverviewCache = new Map<string, GroupOverviewDto>();
const groupOverviewFetchedAt = new Map<string, number>();
const groupOverviewInflight = new Map<string, Promise<GroupOverviewDto>>();
const OVERVIEW_CACHE_CAP = 24;
const OVERVIEW_DEDUPE_MS = 350;

function storeCachedOverview(key: string, data: GroupOverviewDto) {
  groupOverviewCache.set(key, data);
  groupOverviewFetchedAt.set(key, Date.now());
  if (groupOverviewCache.size > OVERVIEW_CACHE_CAP) {
    const oldest = groupOverviewCache.keys().next().value;
    if (oldest !== undefined) {
      groupOverviewCache.delete(oldest);
      groupOverviewFetchedAt.delete(oldest);
    }
  }
}

function fetchGroupOverview(projectPath: string, force: boolean): Promise<GroupOverviewDto> {
  const key = pathKey(projectPath, IS_WINDOWS);
  const existing = groupOverviewInflight.get(key);
  if (existing) return existing;
  const cached = groupOverviewCache.get(key);
  const fetchedAt = groupOverviewFetchedAt.get(key) ?? 0;
  if (!force && cached && Date.now() - fetchedAt < OVERVIEW_DEDUPE_MS) {
    return Promise.resolve(cached);
  }
  const req = invoke<GroupOverviewDto>("project_group_overview", {
    projectRoot: projectPath,
  })
    .then((data) => {
      storeCachedOverview(key, data);
      return data;
    })
    .finally(() => {
      if (groupOverviewInflight.get(key) === req) groupOverviewInflight.delete(key);
    });
  groupOverviewInflight.set(key, req);
  return req;
}

/**
 * 项目群主视图（P0，docs/design-expert-roster.md §22.1 + 拍板第 67–70 条）：
 * - 顶部：22px 无字纯色圆 / 亮灰已完成空心环 + 6px 实心块链 + 末端 9px 菱形花名册（点圆圈暂切对应步骤）；
 * - 中间：嵌入式 `ProjectAssistantPanel`（保留全部流式、MCP 卡片、搜索、清空保护派活线索）+ 新项目开场卡 + 方案 A 线程卡；
 * - 右栏：方案 D 同构 `GroupOverviewPane`（概况 + 文件同栏切换，不外叠第四栏）；
 * - 点击线程卡进入主区 `GroupThreadPage`。
 */
export default function ProjectGroupView({
  project,
  workspaces,
  refreshToken,
  onJumpToStep,
  onOpenReviewWorkspace,
  onOpenMembersTab,
  onRequestChrome,
  onRefreshProject,
  onProjectChanged,
}: {
  project: ProjectDto;
  workspaces: WorkspaceDto[];
  refreshToken: number;
  onJumpToStep?: (stepIndex: number) => void;
  onOpenReviewWorkspace: (workspaceId: string) => void;
  onOpenMembersTab?: () => void;
  onRequestChrome?: (action: "settings" | "editor" | "history") => void;
  onRefreshProject: () => void;
  onProjectChanged?: (next: ProjectDto) => void;
}) {
  const terminalRunInputs = useAppStore((s) => s.terminalRunInputs);
  const helpRefreshTick = useAppStore((s) => s.helpRefreshTick);
  const setPage = useAppStore((s) => s.setPage);
  const focusTab = useAppStore((s) => s.focusTab);
  const openConsult = useAppStore((s) => s.openConsult);
  const showConsult = useAppStore((s) => s.showConsult);
  const setHelpViewReq = useAppStore((s) => s.setHelpViewReq);
  const ownerDmReq = useAppStore((s) => s.ownerDmReq);
  const setOwnerDmReq = useAppStore((s) => s.setOwnerDmReq);
  const setActiveOwnerDm = useAppStore((s) => s.setActiveOwnerDm);
  const profiles = useAppStore((s) => s.profiles);

  const projectKey = pathKey(project.path, IS_WINDOWS);
  const [rawOverview, setRawOverview] = useState<GroupOverviewDto | null>(
    () => groupOverviewCache.get(projectKey) ?? null,
  );
  const [loading, setLoading] = useState(() => !groupOverviewCache.has(projectKey));
  const [error, setError] = useState<string | null>(null);
  const [localTick, setLocalTick] = useState(0);
  // 群对话的顶栏工具挂到步进器右侧这一格（撤掉「项目群对话」标题条）
  const [chatToolsHost, setChatToolsHost] = useState<HTMLDivElement | null>(null);
  const [openThreadId, setOpenThreadId] = useState<string | null>(null);
  const [openOwnerStepIndex, setOpenOwnerStepIndex] = useState<number | null>(null);
  const [rightOpen, setRightOpen] = useState(true);
  const [rightTab, setRightTab] = useState<GroupRightTab>("overview");
  const [previewRelPath, setPreviewRelPath] = useState<string | null>(null);
  const [legacyNoticeHidden, setLegacyNoticeHidden] = useState(false);
  const [assistantAsk, setAssistantAsk] = useState<AssistantAsk | null>(null);
  const [delegBusy, setDelegBusy] = useState(false);
  const [peerMailOpen, setPeerMailOpen] = useState(false);
  const [groupCfg, setGroupCfg] = useState<ProjectConfigDto | null>(null);
  const [projectExperts, setProjectExperts] = useState<ExpertDto[]>([]);
  useEffect(() => {
    let stale = false;
    invoke<ExpertDto[]>("experts_list", { projectRoot: project.path })
      .then((list) => {
        if (!stale) setProjectExperts(Array.isArray(list) ? list : []);
      })
      .catch(() => {
        if (!stale) setProjectExperts([]);
      });
    return () => {
      stale = true;
    };
  }, [project.path, refreshToken, localTick]);
  const [archivingSaved, setArchivingSaved] = useState(false);
  const [archiveNotice, setArchiveNotice] = useState<{ tone: "ok" | "warn" | "err"; text: string } | null>(null);
  const [launchingStepIndex, setLaunchingStepIndex] = useState<number | null>(null);
  const skillProvides = useSkillProvides();
  const autoRelayBusyRef = useRef(false);
  const attemptedSelfCheckRef = useRef(new Set<string>());
  const sessionStartMs = useMemo(() => Date.parse(SESSION_STARTED_AT), []);

  const openOwnerDm = useCallback(
    (stepIndex: number) => {
      setOpenThreadId(null);
      setOpenOwnerStepIndex(stepIndex);
      onJumpToStep?.(stepIndex);
    },
    [onJumpToStep],
  );

  // 别处叫出项目助手（⌘J、带着问题的「问项目助手」）：回到群对话，问题交给群里这一份（不开浮层，store.openAssistant 改道）
  useEmbeddedAssistantSlot(project.path, (ask) => {
    setOpenThreadId(null);
    setOpenOwnerStepIndex(null);
    if (ask) setAssistantAsk(ask);
  });

  useEffect(() => {
    if (!ownerDmReq) return;
    if (!samePath(ownerDmReq.projectRoot, project.path, IS_WINDOWS)) return;
    setOpenThreadId(null);
    setOpenOwnerStepIndex(ownerDmReq.stepIndex);
    setOwnerDmReq(null);
  }, [ownerDmReq, project.path, setOwnerDmReq]);

  useEffect(() => {
    if (openOwnerStepIndex != null) {
      setActiveOwnerDm({ projectRoot: project.path, stepIndex: openOwnerStepIndex });
    } else {
      const cur = useAppStore.getState().activeOwnerDm;
      if (cur && samePath(cur.projectRoot, project.path, IS_WINDOWS)) {
        setActiveOwnerDm(null);
      }
    }
    return () => {
      const cur = useAppStore.getState().activeOwnerDm;
      if (cur && samePath(cur.projectRoot, project.path, IS_WINDOWS)) {
        setActiveOwnerDm(null);
      }
    };
  }, [openOwnerStepIndex, project.path, setActiveOwnerDm]);

  const bindingSig = useMemo(
    () =>
      JSON.stringify([
        project.defaultAgent ?? "",
        project.defaultProfiles ?? null,
        project.defaultModels ?? null,
        project.taskBindings ?? null,
      ]),
    [project.defaultAgent, project.defaultModels, project.defaultProfiles, project.taskBindings],
  );
  const lastForceSigRef = useRef(`${helpRefreshTick}:${localTick}:${bindingSig}`);
  const lastPathRef = useRef(project.path);

  useEffect(() => {
    const pathChanged = !samePath(lastPathRef.current, project.path, IS_WINDOWS);
    if (pathChanged) {
      lastPathRef.current = project.path;
      setOpenThreadId(null);
      setOpenOwnerStepIndex(null);
      setPreviewRelPath(null);
      setRightTab("overview");
      setLegacyNoticeHidden(false);
      setError(null);
      const cached = groupOverviewCache.get(projectKey) ?? null;
      setRawOverview(cached);
      setLoading(!cached);
    }
    const forceSig = `${helpRefreshTick}:${localTick}:${bindingSig}`;
    const force = forceSig !== lastForceSigRef.current;
    lastForceSigRef.current = forceSig;

    let stale = false;
    void fetchGroupOverview(project.path, force)
      .then((data) => {
        if (stale) return;
        setRawOverview((prev) =>
          prev &&
          samePath(prev.projectRoot, data.projectRoot, IS_WINDOWS) &&
          JSON.stringify(prev) === JSON.stringify(data)
            ? prev
            : data,
        );
        setError(null);
      })
      .catch((reason) => {
        if (!stale) setError(String(reason));
      })
      .finally(() => {
        if (!stale) setLoading(false);
      });
    return () => {
      stale = true;
    };
  }, [project.path, projectKey, refreshToken, helpRefreshTick, localTick, bindingSig]);

  // 绝不把上一个项目的概览画在当前项目上：路径对不上时立即回落当前项目的缓存（或首次冷骨架）
  const activeRawOverview =
    rawOverview && samePath(rawOverview.projectRoot, project.path, IS_WINDOWS)
      ? rawOverview
      : (groupOverviewCache.get(projectKey) ?? null);

  // 概况末尾「今天 N 段对话 · 约 $X」（附录 C.7）：沿用用量页的统计，进群、群里有动作、在做的数变了时重读，另每 2 分钟一次
  const activeCount = activeRawOverview?.activeCount ?? 0;
  const todayUsage = useTodayProjectUsage(project.path, `${localTick}:${activeCount}`);

  const overview = useMemo(() => {
    if (!activeRawOverview) return null;
    const live = overlayLiveGroupOverview(activeRawOverview, terminalRunInputs, IS_WINDOWS);
    if (profiles.length === 0) return live;
    const defaultLaunch = projectAgentLaunch(
      profiles,
      project.defaultAgent,
      project.defaultProfiles,
      project.defaultModels,
      project.defaultPresets,
    );
    const labelById = new Map<string, string>(AGENTS.map((a) => [a.id, a.label]));
    const profileById = new Map(profiles.map((p) => [p.id, p]));
    let changed = false;
    const members = live.members.map((m) => {
      const launch = resolveStepLaunch(
        profiles,
        project.taskBindings,
        m.name,
        defaultLaunch,
        project.defaultPresets,
      );
      const resolvedLabel = launch
        ? (() => {
            const agentLabel = labelById.get(launch.agentId) ?? launch.agentId;
            const prof = profileById.get(launch.profileId);
            const modelPart = launch.model || prof?.name || "";
            return modelPart ? `${agentLabel} · ${modelPart}` : agentLabel;
          })()
        : null;
      if (resolvedLabel === (m.connectionLabel ?? null)) return m;
      changed = true;
      return { ...m, connectionLabel: resolvedLabel };
    });
    return changed ? { ...live, members } : live;
  }, [
    activeRawOverview,
    profiles,
    project.defaultAgent,
    project.defaultModels,
    project.defaultPresets,
    project.defaultProfiles,
    project.taskBindings,
    terminalRunInputs,
  ]);

  // P5：登记了还没开工的单路活（助手 run_own 或别处派的）在这里认领开工；后端持锁认领，多窗口只开一份
  const launchingRef = useRef(new Set<string>());
  useEffect(() => {
    const waiting = (activeRawOverview?.specialistTasks ?? []).filter(
      (t) => t.status === "active" && !t.goalTaskId && !t.launchError,
    );
    for (const task of waiting) {
      if (launchingRef.current.has(task.id)) continue;
      launchingRef.current.add(task.id);
      void launchSpecialistTask({ task, projectPath: project.path, project })
        .then((note) => {
          if (note) toast(`「${task.ownerName}」开工：${note}`, "success");
        })
        .catch((reason) => toast(`「${task.ownerName}」没开起来：${String(reason)}`, "error"))
        .finally(() => {
          launchingRef.current.delete(task.id);
          setLocalTick((n) => n + 1);
        });
    }
  }, [activeRawOverview, project]);

  // 已有至少 1 步保存时按需读取项目档案卡，驱动右栏「完结文件与收尾」与一键收起已保存步骤工作副本
  const hasSavedStep = Boolean(activeRawOverview?.members.some((m) => m.saved));
  useEffect(() => {
    if (!hasSavedStep) {
      setGroupCfg(null);
      return;
    }
    let stale = false;
    invoke<ProjectConfigReadDto>("read_project_config", { path: project.path })
      .then((read) => {
        if (!stale) setGroupCfg(read.config);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [hasSavedStep, project.path, refreshToken, localTick]);

  // 批次 3 自动接力协调器（严格受授权清单 + 单项目 ≤ 1 / 跨项目 ≤ 2 / 每日 ≤ 4 硬封顶 + 绝不静默跑重启前旧事）：
  // 1) 承接补料链（rework_chain_claim）：链上上游在本会话保存后自动后台跟进下一步；
  // 2) 授权清单低风险自动待办（upstream_saved / new_fulltext / 允许类别的 rework）与交前自查自动返改（self_check）。
  const failedChainAttemptRef = useRef<Set<string>>(new Set());
  const relayBusySig = terminalRunInputs
    .map((r) => `${r.cwd}:${r.attention === "working" || r.attention === "confirm" ? 1 : 0}`)
    .join("|");
  useEffect(() => {
    if (!overview || !overview.hasPipeline || autoRelayBusyRef.current) return;
    const anyMemberBusy = overview.members.some(
      (m) => m.state === "working" || m.state === "confirm",
    );
    let cancelled = false;
    void (async () => {
      autoRelayBusyRef.current = true;
      const enterFlight = () =>
        autoRelayInFlightByProject.set(
          projectKey,
          (autoRelayInFlightByProject.get(projectKey) ?? 0) + 1,
        );
      const leaveFlight = () => {
        const cur = (autoRelayInFlightByProject.get(projectKey) ?? 1) - 1;
        if (cur <= 0) autoRelayInFlightByProject.delete(projectKey);
        else autoRelayInFlightByProject.set(projectKey, cur);
      };
      try {
        // 1. 先收一次负责人外发箱（把刚写出的补料单按授权清单归入待办箱或待批区）
        if (overview.delegationConfigured && !overview.delegationPaused) {
          await invoke("delegation_collect_outbox", { projectRoot: project.path }).catch(() => null);
        }
        if (cancelled) return;

        // 2. 补料链自动往下接力（从原未挂载的 TaskCardsSection 迁入项目群主宿主）
        const reworksRaw = await invoke<ReworkDto[] | null>("rework_list", {
          root: project.path,
        }).catch(() => null);
        const reworks = Array.isArray(reworksRaw) ? reworksRaw : [];
        if (cancelled) return;
        if (reworks.length > 0 && !anyMemberBusy) {
          const cfgRead = await invoke<ProjectConfigReadDto>("read_project_config", {
            path: project.path,
          }).catch(() => null);
          const steps = cfgRead?.config.steps ?? [];
          const stepSavedAt = (name: string): string | null => {
            const st = steps.find((x) => x.name === name);
            return (st && pickStepWorkspace(workspaces, project.path, st)?.mergedAt) || null;
          };
          for (const r of reworks) {
            const next = chainNext(r, stepSavedAt);
            if (!next || Date.parse(next.savedAt) <= sessionStartMs) continue;
            const targetStep = steps.find((x) => x.name === next.step);
            if (!targetStep) continue;
            const targetWs = pickStepWorkspace(workspaces, project.path, targetStep);
            if (!targetWs || stepBusy(targetWs)) continue;
            const attemptKey = `${r.id}:${next.step}:${next.savedAt}:${targetWs.id}`;
            if (failedChainAttemptRef.current.has(attemptKey)) continue;
            const claimed = await invoke<boolean>("rework_chain_claim", {
              root: project.path,
              reworkId: r.id,
              step: next.step,
            }).catch(() => false);
            if (!claimed) continue;
            if (cancelled) {
              await invoke("rework_chain_release", {
                root: project.path,
                reworkId: r.id,
                step: next.step,
              }).catch(() => {});
              return;
            }

            enterFlight();
            let chainConsumed = false;
            try {
              const ws = await ensureActive(targetWs, targetStep.name);
              await assertRoundable(ws, targetStep.name, {
                allowUnsaved: r.fromStep === targetStep.name,
              });
              let notesIds: string[] | null = null;
              let droppedIds: string[] = [];
              if (stepFillsAnySlot(targetStep.skills, ["lit-notes"], skillProvides)) {
                const inc = await readResearchLedger(project.path, "papers/included.json").catch(() => null);
                const idx =
                  (await readResearchLedger(ws.worktreePath, "notes/index.json").catch(() => null)) ??
                  (await readResearchLedger(project.path, "notes/index.json").catch(() => null));
                notesIds =
                  inc && !inc.truncated
                    ? notesFollowupIds(inc.text, idx && !idx.truncated ? idx.text : null)
                    : null;
                if (notesIds) {
                  const bib =
                    (await readResearchLedger(ws.worktreePath, "references.bib").catch(() => null)) ??
                    (await readResearchLedger(project.path, "references.bib").catch(() => null));
                  droppedIds = notesDroppedIds(
                    inc!.text,
                    idx && !idx.truncated ? idx.text : null,
                    bib && !bib.truncated ? bib.text : null,
                  );
                  if (notesIds.length === 0 && droppedIds.length === 0 && (r.reads?.length ?? 0) === 0) {
                    notesIds = null;
                  }
                }
              }
              const files = notesIds
                ? []
                : followupFiles(
                    (
                      await invoke<FollowupScopeDto>("step_followup_scope", { workspaceId: ws.id }).catch(
                        () => ({ files: [] }),
                      )
                    ).files,
                  );
              const upstream = r.toStep;
              const scale = followupScale({
                upstream,
                notesIds,
                droppedIds,
                files,
                reads: r.reads ?? [],
                sections: [],
                catchUpCount: 0,
              });
              if (!scale) {
                await recordRound(project.path, ws, targetStep.name, "ack");
                await invoke("rework_chain_skip", {
                  root: project.path,
                  reworkId: r.id,
                  step: next.step,
                }).catch(() => {});
                chainConsumed = true;
                continue;
              }
              // 自动并入不弹窗：工作副本有未提交脏文件时主动让出给人处理，并释放链认领以免手动跟进丢失上下文
              const got = await bringLatest(ws, targetStep.name, async () => false, "自动跟进").catch(
                () => null,
              );
              if (got === null) continue;
              if (cancelled) return;
              const launch = await boundStepLaunch(project.path, targetStep.name);
              const memberIdx = overview.members.findIndex((m) => m.name === targetStep.name);
              const memberMeta = memberIdx >= 0 ? overview.members[memberIdx] : undefined;
              await launchRound(
                ws,
                targetStep.name,
                followupPrompt({
                  upstream,
                  notesIds,
                  droppedIds,
                  files,
                  reads: r.reads ?? [],
                  sections: [],
                  catchUp: [],
                  clause: ROUND_CLAUSE[stepKind(targetStep, skillProvides)],
                }),
                launch,
                memberMeta
                  ? {
                      projectRoot: project.path,
                      stepIndex: memberMeta.stepIndex,
                      shortName: memberMeta.shortName,
                    }
                  : undefined,
                { background: true },
              );
              chainConsumed = true;
              await recordRound(project.path, ws, targetStep.name, "followup", r.id);
              await invoke("owner_dm_append", {
                projectRoot: project.path,
                stepName: targetStep.name,
                entry: {
                  kind: "system",
                  actorName: "Mesa",
                  text: `补料链自动接力：上游「${upstream}」已保存，已在后台启动本步增量跟进（${scale}）。`,
                },
              }).catch(() => {});
              toast(`补料链自动跟进「${memberMeta?.shortName ?? targetStep.name}」已在后台启动`, "info");
              setLocalTick((n) => n + 1);
              onRefreshProject();
              return;
            } catch {
              /* 单次自动接力条件不足时静默跳过，留给人手动点跟进 */
            } finally {
              if (!chainConsumed) {
                await invoke("rework_chain_release", {
                  root: project.path,
                  reworkId: r.id,
                  step: next.step,
                }).catch(() => {});
                if (!cancelled) failedChainAttemptRef.current.add(attemptKey);
              }
              leaveFlight();
            }
          }
        }

        // 3. 授权清单驱动的低风险自动待办 + 交前自查自动返改
        if (!overview.delegationConfigured || overview.delegationPaused || anyMemberBusy) return;
        const delegation = await invoke<DelegationConfigDto>("delegation_read", {
          projectRoot: project.path,
        }).catch(() => null);
        if (cancelled || !delegation || !delegation.configured || delegation.paused) return;

        const projectInFlight = autoRelayInFlightByProject.get(projectKey) ?? 0;
        const globalInFlight = globalAutoRelayInFlight();

        // 3a. 交前自查自动返改（仅本会话新交差且存在拦下项的步骤，Rust 侧硬限最多 2 次）
        if (delegation.autoAllowed.includes("self_check")) {
          for (const m of overview.members) {
            if (m.state !== "review" || m.checksBlocked <= 0 || !m.workspaceId) continue;
            const ws = workspaces.find((w) => w.id === m.workspaceId && w.status === "active");
            if (!ws || stepBusy(ws)) continue;
            const stepKey = m.workspaceName || m.name;
            const dailyCount = readStepAutoRoundsToday(projectKey, stepKey);
            const snap = await invoke<OwnerDmSnapshotDto>("owner_dm_read", {
              projectRoot: project.path,
              stepName: m.name,
            }).catch(() => null);
            if (cancelled || !snap) continue;
            const latestRun = snap.runs[snap.runs.length - 1];
            const latestRunId = latestRun?.runId ?? null;
            const latestRunAt = latestRun?.closedAt ?? latestRun?.createdAt ?? null;
            if (
              !canAutoSelfCheckRetry({
                delegation,
                member: m,
                projectInFlight,
                globalInFlight,
                stepDailyCount: dailyCount,
                latestRunId,
                latestRunAt,
                attemptedRoundIds: attemptedSelfCheckRef.current,
                sessionStartedAtMs: sessionStartMs,
              })
            ) {
              continue;
            }
            attemptedSelfCheckRef.current.add(latestRunId!);
            enterFlight();
            try {
              const committed = await invoke<OwnerSelfCheckEvalDto>("owner_self_check_eval", {
                projectRoot: project.path,
                stepKey,
                stepName: m.name,
                worktreePath: ws.worktreePath,
                roundId: latestRunId!,
                exitKind: "normal",
                dryRun: false,
              });
              if (committed.action === "retry" && committed.retryPrompt) {
                const launch = await boundStepLaunch(project.path, m.name);
                await launchRound(
                  ws,
                  m.name,
                  committed.retryPrompt,
                  launch,
                  { projectRoot: project.path, stepIndex: m.stepIndex, shortName: m.shortName },
                  { background: true },
                );
                bumpStepAutoRoundsToday(projectKey, stepKey);
                await invoke("owner_dm_append", {
                  projectRoot: project.path,
                  stepName: m.name,
                  entry: {
                    kind: "system",
                    actorName: "Mesa",
                    text: `按授权清单自动自查返改：${committed.summary}`,
                  },
                }).catch(() => {});
                toast(`「${m.shortName}」交前自查发现问题，已按授权清单自动返改`, "info");
                setLocalTick((n) => n + 1);
                onRefreshProject();
                return;
              }
            } catch {
              /* 不符合条件时不打扰用户 */
            } finally {
              leaveFlight();
            }
          }
        }

        // 3b. 低风险待办箱自动接力（仅本会话新入箱且命中授权清单的 upstream_saved / new_fulltext / rework）
        for (const m of overview.members) {
          if ((m.inboxPendingCount ?? 0) <= 0) continue;
          if (m.state === "review" || m.state === "conflict" || m.state === "working" || m.state === "confirm") {
            continue;
          }
          const ws =
            workspaces.find((w) => w.id === m.workspaceId) ??
            workspaces.find((w) => w.name === m.workspaceName && w.status !== "archived");
          if (!ws || stepBusy(ws)) continue;
          const stepKey = m.workspaceName || m.name;
          const dailyCount = readStepAutoRoundsToday(projectKey, stepKey);
          if (
            !canAutoRunInProject({
              delegation,
              projectInFlight,
              globalInFlight,
              stepDailyCount: dailyCount,
            })
          ) {
            continue;
          }
          const inboxRaw = await invoke<OwnerInboxItemDto[] | null>("owner_inbox_list", {
            projectRoot: project.path,
            stepKey,
          }).catch(() => null);
          const inboxList = Array.isArray(inboxRaw) ? inboxRaw : [];
          if (cancelled) continue;
          const eligible = filterAutoEligibleInboxItems(
            inboxList,
            m.stepKind,
            delegation,
            sessionStartMs,
          );
          const batch = selectBatchableInboxItems(eligible, m.stepKind);
          if (!batch || batch.items.length === 0) continue;

          enterFlight();
          const roundId = `auto-inbox-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
          const ids = batch.items.map((it) => it.id);
          let claimed = false;
          let launched = false;
          try {
            const activeWs = await ensureActive(ws, m.name);
            if (await hasUnsavedRound(activeWs)) continue;
            await assertRoundable(activeWs, m.name);
            const got = await bringLatest(activeWs, m.name, async () => false, "自动待办").catch(
              () => null,
            );
            if (got === null) continue;
            if (cancelled) return;
            const claimedRes = await invoke<OwnerInboxItemDto[]>("owner_inbox_claim", {
              projectRoot: project.path,
              stepKey,
              itemIds: ids,
              roundId,
            });
            const claimedItems = Array.isArray(claimedRes) ? claimedRes : [];
            if (claimedItems.length === 0) continue;
            claimed = true;
            if (cancelled) return;
            const claimedIds = claimedItems.map((i) => i.id);
            const launch = await boundStepLaunch(project.path, m.name);
            const prompt = buildInboxRoundPrompt(m.name, claimedItems, {
              mode: "fresh",
              mergedLatestNote:
                got.length > 0
                  ? `启动前已并入项目最新（${got.slice(0, 4).join("、")}${got.length > 4 ? ` 等 ${got.length} 份文件` : ""}）。`
                  : undefined,
            });
            await launchRound(
              activeWs,
              m.name,
              prompt,
              launch,
              { projectRoot: project.path, stepIndex: m.stepIndex, shortName: m.shortName },
              { background: true },
            );
            launched = true;
            await recordRound(project.path, activeWs, m.name, "inbox", undefined, claimedIds);
            bumpStepAutoRoundsToday(projectKey, stepKey);
            await invoke("owner_dm_append", {
              projectRoot: project.path,
              stepName: m.name,
              entry: {
                kind: "system",
                actorName: "Mesa",
                text: `按授权清单自动处理待办（${claimedItems.length} 件）：${claimedItems.map((i) => i.summary).join("；")}`,
              },
            }).catch(() => {});
            toast(`已按授权清单自动安排「${m.shortName}」处理 ${claimedItems.length} 件低风险待办`, "info");
            setLocalTick((n) => n + 1);
            onRefreshProject();
            return;
          } catch {
            /* 任一环节失败时由 finally 释放未开轮的认领 */
          } finally {
            if (claimed && !launched) {
              await invoke("owner_inbox_release", {
                projectRoot: project.path,
                stepKey,
                roundId,
              }).catch(() => {});
            }
            leaveFlight();
          }
        }
      } finally {
        autoRelayBusyRef.current = false;
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overview, workspaces, project.path, projectKey, relayBusySig, sessionStartMs]);

  const stepItems = useMemo(
    () => (overview ? overview.members.map((m) => ({ name: m.name })) : []),
    [overview],
  );

  const savedActiveStepWorkspaces = useMemo(() => {
    if (!groupCfg) return [];
    return groupCfg.steps.flatMap((st) => {
      if (!st.workspaceName) return [];
      const ws = workspaces.find(
        (w) => w.name === st.workspaceName && w.status === "active" && Boolean(w.mergedAt),
      );
      return ws ? [{ ws, label: st.name }] : [];
    });
  }, [groupCfg, workspaces]);

  async function handleArchiveSavedWorkspaces(items: { ws: WorkspaceDto; label: string }[]) {
    if (archivingSaved || items.length === 0) return;
    setArchivingSaved(true);
    setArchiveNotice(null);
    let ok = 0;
    const failed: string[] = [];
    try {
      for (const item of items) {
        try {
          await invoke("archive_workspace", { id: item.ws.id, force: false });
          ok += 1;
        } catch (reason) {
          failed.push(`${item.label}：${String(reason)}`);
        }
      }
      if (ok > 0) {
        onRefreshProject();
        setLocalTick((n) => n + 1);
      }
      if (failed.length === 0) {
        setArchiveNotice({
          tone: "ok",
          text: `已收起 ${ok} 个已保存步骤的临时副本，成稿与记录完整保留，需要返工随时可恢复。`,
        });
      } else {
        setArchiveNotice({
          tone: ok > 0 ? "warn" : "err",
          text: `${ok > 0 ? `已收起 ${ok} 个；` : ""}有 ${failed.length} 个未收起（${failed.join("；")}）`,
        });
      }
    } finally {
      setArchivingSaved(false);
    }
  }

  function handleOpenReviewById(workspaceId: string) {
    const ws = workspaces.find((w) => w.id === workspaceId);
    if (ws) {
      onOpenReviewWorkspace(ws.id);
      return;
    }
    const member = overview?.members.find((m) => m.workspaceId === workspaceId);
    if (member?.worktreePath) {
      useAppStore.getState().setWorkspaceReviewRequest({
        worktreePath: member.worktreePath,
        runId: null,
        requestId: crypto.randomUUID(),
      });
      setPage("terminal");
      return;
    }
    toast("找不到该步骤的工作区，请点对应负责人进入工位查看", "info");
  }

  function handleTodoAction(todo: GroupTodoItemDto) {
    if (todo.kind === "confirm" && todo.tabId) {
      focusTab(todo.tabId);
      setPage("terminal");
      return;
    }
    if ((todo.kind === "review" || todo.kind === "conflict") && todo.workspaceId) {
      handleOpenReviewById(todo.workspaceId);
      return;
    }
    if (todo.kind === "help") {
      const member = overview?.members.find((m) => m.stepN === todo.stepN);
      setHelpViewReq(member?.worktreePath ?? project.path);
      return;
    }
    if (todo.kind === "approval") {
      setRightTab("overview");
      setRightOpen(true);
      return;
    }
    if (todo.kind === "resume" && todo.threadId) {
      setOpenThreadId(todo.threadId);
      return;
    }
    if (todo.stepN != null && todo.stepN > 0) {
      openOwnerDm(todo.stepN - 1);
    }
  }

  function handleOpenMemberTerminal(member: GroupMemberDto) {
    if (member.liveTabId) {
      focusTab(member.liveTabId);
      setPage("terminal");
      return;
    }
    openOwnerDm(member.stepIndex);
  }

  async function handleDismissWelcome() {
    try {
      await invoke("project_group_dismiss_welcome", { projectRoot: project.path });
      setLocalTick((n) => n + 1);
    } catch (reason) {
      toast(String(reason), "error");
    }
  }

  async function handleDismissResumes() {
    if (!overview || overview.pendingResumes.length === 0) return;
    try {
      await invoke("project_group_dismiss_resumes", {
        projectRoot: project.path,
        keys: overview.pendingResumes.map((r) => r.key),
      });
      setLocalTick((n) => n + 1);
    } catch (reason) {
      toast(String(reason), "error");
    }
  }

  async function handleToggleDelegationPaused() {
    if (!overview || delegBusy) return;
    setDelegBusy(true);
    try {
      await invoke("delegation_toggle_paused", {
        projectRoot: project.path,
        paused: !overview.delegationPaused,
      });
      setLocalTick((n) => n + 1);
      toast(
        overview.delegationPaused ? "已恢复按授权清单自动处理" : "已暂停本项目自动流转",
        "info",
      );
    } catch (reason) {
      toast(`切换暂停自动失败：${String(reason)}`, "error");
    } finally {
      setDelegBusy(false);
    }
  }

  async function handleActivateLegacyDelegation() {
    if (delegBusy) return;
    setDelegBusy(true);
    try {
      await invoke("delegation_activate_recommended", { projectRoot: project.path });
      setLegacyNoticeHidden(true);
      setLocalTick((n) => n + 1);
      toast("已按推荐开启负责人授权清单", "success");
    } catch (reason) {
      toast(`开启授权清单失败：${String(reason)}`, "error");
    } finally {
      setDelegBusy(false);
    }
  }

  async function handleResolvePendingOrder(orderId: string, approve: boolean) {
    if (delegBusy) return;
    setDelegBusy(true);
    try {
      await invoke("delegation_resolve_pending", {
        projectRoot: project.path,
        orderId,
        approve,
      });
      setLocalTick((n) => n + 1);
      onRefreshProject();
      toast(approve ? "已批准发出并写入对方待办箱" : "已取消这条补料单", "success");
    } catch (reason) {
      toast(`处理待批单失败：${String(reason)}`, "error");
    } finally {
      setDelegBusy(false);
    }
  }

  async function handleResolvePromotion(orderKind: string, accept: boolean) {
    if (delegBusy) return;
    setDelegBusy(true);
    try {
      await invoke("delegation_resolve_promotion", {
        projectRoot: project.path,
        orderKind,
        accept,
      });
      setLocalTick((n) => n + 1);
      toast(accept ? "已加入授权清单，以后这类改由他自己办" : "已记下，以后不再提醒这类", "info");
    } catch (reason) {
      toast(`更新授权建议失败：${String(reason)}`, "error");
    } finally {
      setDelegBusy(false);
    }
  }

  if (loading && !overview) {
    // 首次冷加载保持与正式三栏同几何（顶栏步进器位 + 中列聊天画布 + 右栏概况位），数据到达时原位填实不跳框
    return (
      <div
        className="flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas"
        data-project-group-view
        aria-busy="true"
      >
        <div className="flex h-[54px] shrink-0 items-center justify-between gap-3 border-b border-hairline bg-inset/25 px-3.5 py-2">
          <div className="flex min-w-0 flex-1 items-center gap-6">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="flex flex-1 flex-col items-center gap-1.5">
                <span className="size-[18px] animate-pulse rounded-full bg-hover" />
                <span className="h-2.5 w-12 animate-pulse rounded bg-hover" />
              </div>
            ))}
          </div>
          <div className="flex shrink-0 items-center gap-1.5 border-l border-hairline pl-3">
            <span className="h-6 w-20 animate-pulse rounded-md bg-hover" />
          </div>
        </div>
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-chat-canvas" />
          {rightOpen && (
            <div className="flex h-full w-[268px] shrink-0 flex-col border-l border-hairline bg-canvas xl:w-[310px]">
              <div className="flex h-9 shrink-0 items-center border-b border-hairline px-2">
                <span className="h-6 w-16 animate-pulse rounded-md bg-hover" />
              </div>
              <div className="space-y-2.5 p-3">
                <div className="h-12 w-full animate-pulse rounded-lg bg-hover/70" />
                <div className="h-12 w-full animate-pulse rounded-lg bg-hover/50" />
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (error || !overview) {
    return (
      <div className="p-4">
        <NoticeBar tone="err">
          项目群加载失败：{error ?? "未知错误"}
          <button
            type="button"
            className="ml-2 underline"
            onClick={() => setLocalTick((n) => n + 1)}
          >
            重试
          </button>
        </NoticeBar>
      </div>
    );
  }

  // 主区打开负责人私聊 + 方案 D 工位右栏（P1a）
  if (openOwnerStepIndex !== null && overview.members[openOwnerStepIndex]) {
    return (
      <OwnerDmView
        project={project}
        overview={overview}
        stepIndex={openOwnerStepIndex}
        workspaces={workspaces}
        refreshToken={refreshToken + localTick}
        onBackToGroup={() => setOpenOwnerStepIndex(null)}
        onSwitchMember={(nextIdx) => setOpenOwnerStepIndex(nextIdx)}
        onOpenReviewWorkspace={handleOpenReviewById}
        onOpenMembersTab={() => {
          setOpenOwnerStepIndex(null);
          onOpenMembersTab?.();
        }}
        onRequestChrome={onRequestChrome}
        onRefreshProject={() => {
          setLocalTick((n) => n + 1);
          onRefreshProject();
        }}
        onProjectChanged={onProjectChanged}
      />
    );
  }

  // 主区打开线程详情页
  if (openThreadId) {
    return (
      <GroupThreadPage
        projectRoot={project.path}
        threadId={openThreadId}
        refreshToken={refreshToken + localTick}
        onBack={() => setOpenThreadId(null)}
        onOpenReview={handleOpenReviewById}
        onOpenStep={(stepN) => openOwnerDm(Math.max(0, stepN - 1))}
        onAskAssistant={(question, focusTitle, focusDetail) => {
          setOpenThreadId(null);
          setAssistantAsk({
            question,
            focus: { title: focusTitle, detail: focusDetail },
            nonce: Date.now(),
          });
        }}
        onClosed={() => {
          setOpenThreadId(null);
          setLocalTick((n) => n + 1);
        }}
      />
    );
  }

  const stepperStates = overview.members.map((m) => groupStepperCircleClass(m));
  const dones = stepperStates.map((s) => s.done);
  const allDone = dones.length > 0 && dones.every(Boolean);

  const embeddedOwners: EmbeddedOwnerTarget[] = overview.members.map((m) => ({
    stepIndex: m.stepIndex,
    shortName: m.shortName,
    avatar: m.avatar,
    inboxPendingCount: m.inboxPendingCount,
  }));
  const embeddedExperts: EmbeddedExpertTarget[] = projectExperts.map((exp) => ({
    id: exp.id,
    name: exp.name,
    avatar: exp.name.trim().slice(0, 1) || "专",
    summary: exp.summary,
  }));

  /** 群里 @ 了负责人或专家的默认发法「问他们」：各位只读答一句，答上来的记进群；没答上的逐位提示 */
  async function handleAskOwnersFromComposer(
    stepIndexes: number[],
    question: string,
    recent: AssistantTurn[],
    onStream?: (update: { key: string; stepIndex: number; shortName: string; step?: string; text?: string }) => void,
    expertIds?: string[],
    cancelHandle?: { cancelled: boolean; streamIds: Set<string> },
  ): Promise<AssistantTurn[]> {
    if (!overview) return [];
    const { turns, failures } = await askOwnersInGroup({
      project,
      members: overview.members,
      stepIndexes,
      experts: projectExperts.map((e) => ({ id: e.id, name: e.name })),
      expertIds: expertIds ?? [],
      question,
      recentTurns: recent,
      profiles,
      cancelHandle,
      onStream,
    });
    if (!cancelHandle?.cancelled) {
      for (const f of failures) toast(`「${f.shortName}」没答上：${f.reason}`, "error");
    }
    if (turns.length > 0) setLocalTick((n) => n + 1);
    return turns;
  }

  async function handleKickoffStepInGroup(member: GroupMemberDto) {
    if (launchingStepIndex !== null) return;
    setLaunchingStepIndex(member.stepIndex);
    try {
      const read = await invoke<ProjectConfigReadDto>("read_project_config", { path: project.path });
      const cfgStep = read.config.steps[member.stepIndex];
      if (!cfgStep) return;
      const allWs = await invoke<WorkspaceDto[]>("list_workspaces");
      const hasAnyWs = allWs.some(
        (w) => w.name === cfgStep.workspaceName && samePath(w.repoPath, project.path, IS_WINDOWS),
      );
      if (hasAnyWs) {
        const { step, ws } = await stepWorkspace(project.path, member.stepN);
        const stepKey = step.workspaceName || step.name;
        const inboxItems = await invoke<OwnerInboxItemDto[]>("owner_inbox_list", {
          projectRoot: project.path,
          stepKey,
        }).catch(() => [] as OwnerInboxItemDto[]);
        const batch = selectBatchableInboxItems(inboxItems, member.stepKind);
        const roundId = `group-kickoff-ws-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
        let claimedItems: OwnerInboxItemDto[] = [];
        let claimed = false;
        let sentOk = false;
        try {
          if (batch && batch.items.length > 0) {
            const res = await invoke<OwnerInboxItemDto[]>("owner_inbox_claim", {
              projectRoot: project.path,
              stepKey,
              itemIds: batch.items.map((i) => i.id),
              roundId,
            }).catch(() => [] as OwnerInboxItemDto[]);
            claimedItems = Array.isArray(res) ? res : [];
            claimed = claimedItems.length > 0;
          }
          const prompt =
            claimedItems.length > 0
              ? buildInboxRoundPrompt(step.name, claimedItems, { mode: "continue" })
              : `请检查本步最新上游成果与待办，按任务书推进「${step.name}」。`;
          const sent = await sendToWorkspace(project.path, ws, step.name, prompt, {
            latest: true,
            background: true,
          });
          sentOk = true;
          if (claimedItems.length > 0 && sent.mode !== "mail") {
            await recordRound(
              project.path,
              ws,
              step.name,
              "inbox",
              undefined,
              claimedItems.map((i) => i.id),
            ).catch(() => {});
          }
          toast(
            sent.mode === "mail"
              ? `已转告正在干活的「${member.shortName}」`
              : `已直接拉起「${member.shortName}」干活，可在群聊下方看实时进展`,
            "success",
          );
        } finally {
          if (claimed && !sentOk) {
            await invoke("owner_inbox_release", {
              projectRoot: project.path,
              stepKey,
              roundId,
            }).catch(() => {});
          }
        }
      } else {
        const res = await kickoffUnstartedStepFromGroup({
          projectPath: project.path,
          project,
          step: cfgStep,
          cfg: read.config,
          background: true,
        });
        if (!res.launched) {
          toast(res.note, res.reason === "decision_gate" ? "info" : "error");
          if (res.reason === "decision_gate" || res.reason === "no_profile") {
            openOwnerDm(member.stepIndex);
          }
          return;
        }
        await invoke("assistant_log_append_member", {
          projectRoot: project.path,
          question: `启动第 ${member.stepN} 步「${member.shortName}」`,
          answer: res.note,
          member: {
            stepIndex: member.stepIndex,
            name: member.name,
            shortName: member.shortName,
            modelLabel: member.connectionLabel || "已开工",
            how: "inbox_assign",
            askId: `kickoff-${Date.now().toString(36)}-${member.stepIndex}`,
          },
          costUsd: null,
        }).catch(() => {});
        toast(res.note, "success");
      }
      useAppStore.getState().bumpAssistantEchoTick();
      setLocalTick((n) => n + 1);
      onRefreshProject();
    } catch (reason) {
      toast(`启动「${member.shortName}」失败：${String(reason)}`, "error");
    } finally {
      setLaunchingStepIndex(null);
    }
  }

  async function handleAssignOwnerFromComposer(stepIndex: number, text: string): Promise<boolean> {
    const target = overview?.members.find((m) => m.stepIndex === stepIndex);
    const trimmed = text.trim();
    if (!target || !trimmed) return false;
    setLaunchingStepIndex(stepIndex);
    try {
      const read = await invoke<ProjectConfigReadDto>("read_project_config", { path: project.path });
      const cfgStep = read.config.steps[stepIndex];
      const allWs = await invoke<WorkspaceDto[]>("list_workspaces");
      const hasAnyWs = Boolean(
        cfgStep &&
          allWs.some(
            (w) => w.name === cfgStep.workspaceName && samePath(w.repoPath, project.path, IS_WINDOWS),
          ),
      );
      let receiptText = "";
      let badgeLabel = "已开工";
      if (cfgStep && hasAnyWs) {
        const { step, ws } = await stepWorkspace(project.path, target.stepN);
        const sent = await sendToWorkspace(project.path, ws, step.name, trimmed, {
          latest: true,
          background: true,
        });
        receiptText =
          sent.mode === "mail"
            ? `已转告正在干活的「${target.shortName}」，本轮空闲时会立刻接着办。`
            : `已直接拉起「${target.shortName}」开始执行，可在群聊下方查看实时进展。`;
        badgeLabel = sent.mode === "mail" ? "已转告" : "干活中";
      } else if (cfgStep) {
        const started = await kickoffUnstartedStepFromGroup({
          projectPath: project.path,
          project,
          step: cfgStep,
          cfg: read.config,
          instruction: trimmed,
          background: true,
        });
        if (started.launched) {
          receiptText = started.note;
          badgeLabel = "已开工";
        } else {
          await invoke("owner_inbox_add", {
            projectRoot: project.path,
            input: {
              stepKey: target.workspaceName || target.name,
              stepName: target.name,
              source: "you",
              kind: "instruction",
              summary: trimmed,
            },
          });
          receiptText = `${started.note}（已收入「${target.shortName}」待办箱，点上方成员名确认后立刻开工）。`;
          badgeLabel = "待办箱";
        }
      } else {
        await invoke("owner_inbox_add", {
          projectRoot: project.path,
          input: {
            stepKey: target.workspaceName || target.name,
            stepName: target.name,
            source: "you",
            kind: "instruction",
            summary: trimmed,
          },
        });
        receiptText = `已收入「${target.shortName}」待办箱，将在下一次开工或处理待办时执行。`;
        badgeLabel = "待办箱";
      }
      await invoke("assistant_log_append_member", {
        projectRoot: project.path,
        question: `@${target.shortName} ${trimmed}`,
        answer: receiptText,
        member: {
          stepIndex: target.stepIndex,
          name: target.name,
          shortName: target.shortName,
          modelLabel: badgeLabel,
          how: "inbox_assign",
          askId: `inbox-${Date.now().toString(36)}-${target.stepIndex}`,
        },
        costUsd: null,
      }).catch(() => {});
      useAppStore.getState().bumpAssistantEchoTick();
      setLocalTick((n) => n + 1);
      onRefreshProject();
      return true;
    } catch (reason) {
      toast(`交代给「${target.shortName}」失败：${String(reason)}`, "error");
      return false;
    } finally {
      setLaunchingStepIndex(null);
    }
  }

  // 仅全新无进展项目才显示极简开场卡；有任意保存步或历史线程的成熟项目不再糊新手教程
  const showWelcomeCard =
    !overview.welcomeDismissed &&
    !overview.isLegacyProject &&
    overview.members.every((m) => !m.saved) &&
    overview.activeThreads.length === 0 &&
    overview.archivedThreads.length === 0;
  const activeSpecialistTasks = (overview.specialistTasks ?? []).filter(
    (t) => t.status === "active",
  );
  const totalPendingInbox = overview.members.reduce(
    (sum, m) => sum + (m.inboxPendingCount ?? 0),
    0,
  );
  const inProgressBadgeCount =
    overview.activeThreads.length + activeSpecialistTasks.length + totalPendingInbox;

  // 中间聊天区保持纯粹：所有在办状态、待批单、流程外的活与定时动态统一收归右侧「概况」仪表板；
  // 聊天顶部只保留新项目开场卡、老项目一次提示、3 次放开授权建议与负责人间问事一行摘要
  const hasStreamTop =
    (overview.isLegacyProject && !legacyNoticeHidden) ||
    (overview.delegationPromotions?.length ?? 0) > 0 ||
    (overview.peerMailSummaries?.length ?? 0) > 0 ||
    showWelcomeCard;

  const streamTop = hasStreamTop ? (
    <div className="space-y-2.5">
      {/* 老项目一次性激活推荐授权清单卡（§18.2，P2） */}
      {overview.isLegacyProject && !legacyNoticeHidden && (
        <section
          aria-label="老项目开启推荐授权清单"
          className="ccode-well rounded-lg border border-hairline px-3 py-2.5 text-xs"
        >
          <p className="font-medium text-l1">这是已有项目，目前全部改动仍由你手动确认</p>
          <p className="mt-1 text-micro leading-4 text-l3">
            点「按推荐开启」可让负责人自己办补检、补读、保存后下游跟进、交前自查等低风险小事；改大纲/初稿/实验仍由你拍板，随时可在成员页调整或暂停自动。
          </p>
          <div className="mt-2 flex items-center gap-2">
            <button
              type="button"
              disabled={delegBusy}
              onClick={() => void handleActivateLegacyDelegation()}
              className={`${compactPrimaryActionClass} !h-7 !px-2.5 !text-micro`}
            >
              按推荐开启
            </button>
            <button
              type="button"
              onClick={() => setLegacyNoticeHidden(true)}
              className={`${ghostActionClass} !h-7 !px-2 !text-micro`}
            >
              以后再说
            </button>
          </div>
        </section>
      )}

      {/* 连续 3 次原样批准后建议放开授权卡（拍板第 64 条，P2） */}
      {(overview.delegationPromotions?.length ?? 0) > 0 && (
        <section aria-label="授权清单放开建议" className="space-y-2">
          {overview.delegationPromotions!.map((promo) => (
            <div
              key={promo.orderKind}
              className="ccode-well rounded-xl border border-hairline px-3.5 py-2.5 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="min-w-0 flex-1 text-l1">
                  你连续 3 次原样批准了「<span className="font-medium">{promo.label}</span>」，以后这类要改由他自己办吗？
                </p>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    disabled={delegBusy}
                    onClick={() => void handleResolvePromotion(promo.orderKind, true)}
                    className={secondaryActionClass}
                  >
                    改由他自己办
                  </button>
                  <button
                    type="button"
                    disabled={delegBusy}
                    onClick={() => void handleResolvePromotion(promo.orderKind, false)}
                    className={ghostActionClass}
                  >
                    不用
                  </button>
                </div>
              </div>
            </div>
          ))}
        </section>
      )}

      {/* §8.1 负责人间问事折叠行（达 4 条上限时提供「接着送」放行按钮） */}
      {(overview.peerMailSummaries?.length ?? 0) > 0 && (
        <section aria-label="负责人间问事摘要" className="text-micro text-l3">
          <button
            type="button"
            aria-expanded={peerMailOpen}
            onClick={() => setPeerMailOpen((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 transition-colors hover:bg-hover hover:text-l1"
          >
            <MessageSquare size={12} strokeWidth={1.8} aria-hidden="true" />
            <span>
              负责人间问事 ·{" "}
              {overview.peerMailSummaries!
                .slice(0, 2)
                .map((m) => `${m.fromLabel}问了${m.toLabel} ${m.count} 句`)
                .join("，")}
              {overview.peerMailSummaries!.length > 2
                ? ` 等 ${overview.peerMailSummaries!.length} 组`
                : ""}
            </span>
          </button>
          {peerMailOpen && (
            <ul className="mt-1 space-y-1 rounded-lg border border-hairline px-3 py-2 text-micro">
              {overview.peerMailSummaries!.map((m) => (
                <li key={m.pairKey} className="flex items-start justify-between gap-2">
                  <span className="min-w-0 flex-1 text-l2">
                    <span className="font-medium text-l1">
                      {m.fromLabel} ↔ {m.toLabel}（{m.count} 句）
                    </span>
                    ：{m.preview}
                  </span>
                  {m.held && (
                    <span className="flex shrink-0 items-center gap-1.5">
                      <span className="rounded bg-warn-bg px-1.5 py-0.5 text-warn-text">
                        已达 4 条上限
                      </span>
                      {m.fromRun && m.toRun && (
                        <button
                          type="button"
                          onClick={() => {
                            void invoke("mail_release", { a: m.fromRun, b: m.toRun })
                              .then(() => {
                                toast("已放行，这对负责人可继续互相沟通", "success");
                                setLocalTick((n) => n + 1);
                              })
                              .catch((r) => toast(`放行失败：${String(r)}`, "error"));
                          }}
                          className={`${secondaryActionClass} !h-5 !px-1.5 !text-micro`}
                        >
                          接着送
                        </button>
                      )}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {/* 新项目开场卡（仅全新无进展项目） */}
      {showWelcomeCard && (
        <GroupWelcomeCard
          overview={overview}
          project={project}
          onProjectChanged={onProjectChanged}
          onOpenMembersTab={onOpenMembersTab}
          onStartFirstStep={
            overview.members[0]
              ? () => openOwnerDm(overview.members[0].stepIndex)
              : undefined
          }
          onDirectKickoffFirstStep={
            overview.members[0]
              ? () => void handleKickoffStepInGroup(overview.members[0])
              : undefined
          }
          directKickoffBusy={launchingStepIndex === 0}
          onDismiss={() => void handleDismissWelcome()}
          onSettingsUpdated={() => {
            setLocalTick((n) => n + 1);
            onRefreshProject();
          }}
        />
      )}
    </div>
  ) : undefined;

  const closeoutSection =
    groupCfg && hasSavedStep ? (
      <div className="border-t border-hairline pt-2.5">
        <CloseoutPack
          compact
          projectRoot={project.path}
          worktrees={workspaces
            .filter((w) => w.status === "active")
            .map((w) => w.worktreePath)}
          entries={closeoutScanEntries(groupCfg.steps)}
          headerNotice={archiveNotice}
          onDismissHeaderNotice={() => setArchiveNotice(null)}
          headerActions={
            savedActiveStepWorkspaces.length > 0 ? (
              <button
                type="button"
                disabled={archivingSaved}
                onClick={() => void handleArchiveSavedWorkspaces(savedActiveStepWorkspaces)}
                title="收起已保存步骤的临时工作副本以释放磁盘空间；项目成稿、文献、笔记与记录完整保留，需要返工随时可恢复"
                className="inline-flex h-7 w-full items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-hairline/80 bg-canvas/70 px-2.5 text-micro text-l2 transition-colors hover:border-field hover:bg-hover hover:text-l1 disabled:opacity-50"
              >
                <Archive size={11} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
                <span>
                  {archivingSaved
                    ? "收起中…"
                    : `收起临时副本（${savedActiveStepWorkspaces.length}）`}
                </span>
              </button>
            ) : undefined
          }
        />
      </div>
    ) : null;

  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas"
      data-project-group-view
    >
      {/* 顶部一体化紧凑花名册：22px 无字步进器（拍板第 68–69 条），直接并入主框顶部不再套两层卡片 */}
      <div className="flex shrink-0 items-center gap-3 border-b border-hairline bg-inset/25 px-3.5 py-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center">
            <StepperChain dones={dones}>
              <ol
                aria-label="项目步骤负责人进度"
                className="relative grid w-full items-center"
                style={{
                  gridTemplateColumns: `repeat(${Math.max(overview.members.length, 1)}, minmax(0, 1fr))`,
                  columnGap: "6px",
                }}
              >
                {overview.members.map((member, idx) => {
                  const st = stepperStates[idx];
                    const tipLines = [
                      `第 ${member.stepN} 步 · ${member.name}`,
                      st.statusLine ? `状态：${st.statusLine}` : "状态：待开始",
                      member.connectionLabel ? `连接：${member.connectionLabel}` : null,
                      "点击进入负责人私聊与工位",
                    ]
                      .filter(Boolean)
                      .join("\n");
                    return (
                      <StepperCell
                        key={member.id}
                        circleClass={st.circleClass}
                        circleTitle={tipLines}
                        circleWarn={
                          member.staleUpstream
                            ? `上游「${member.staleUpstream}」有新保存内容待跟进`
                            : null
                        }
                        circleLabel={`${member.shortName}${st.statusLine ? `，${st.statusLine}` : ""}`}
                        circleDisabled={false}
                        pulsing={st.pulsing}
                        onCircleClick={() => openOwnerDm(member.stepIndex)}
                      />
                    );
                })}
              </ol>
            </StepperChain>
            {/* 末端 9px 旋转菱形终点标（复用 ProjectGroup 步进器统一定义） */}
            <StepperEndDiamond done={allDone} className="ml-1.5" />
          </div>

          {/* 圆下方：步骤短名 · 状态 写成一行（待开始不写状态字，拍板第 69 条；2026-12-03 用户嫌上方太占地方，两行并一行） */}
          <div
            className="mt-0.5 grid w-full pr-3"
            style={{
              gridTemplateColumns: `repeat(${Math.max(overview.members.length, 1)}, minmax(0, 1fr))`,
              columnGap: "6px",
            }}
          >
            {overview.members.map((member, idx) => {
              const st = stepperStates[idx];
              return (
                  <button
                    key={member.id}
                    type="button"
                    onClick={() => openOwnerDm(member.stepIndex)}
                    className="flex min-w-0 items-baseline justify-center gap-1 text-center transition-colors hover:text-l1"
                    title={`${member.name}${st.statusLine ? ` · ${st.statusLine}` : ""}`}
                  >
                  <span className="shrink-0 text-xs font-medium text-l1">
                    {member.shortName}
                  </span>
                  {(st.statusLine || (member.inboxPendingCount ?? 0) > 0) && (
                    <span
                      className={`min-w-0 truncate text-micro ${
                        member.state === "review" ||
                        member.state === "confirm" ||
                        member.state === "conflict" ||
                        member.state === "failed"
                          ? "text-warn-text"
                          : member.state === "working"
                            ? "text-l2"
                            : "text-l4"
                      }`}
                    >
                      · {st.statusLine || `待办 ${member.inboxPendingCount}`}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* 顶栏右侧：在办计数 + 已暂停提示 + 群对话工具（研讨 / 搜索 / 项目知识 / ⋯，由群对话挂进来）+ 展开右栏。
            原「项目群对话」标题条撤掉、工具并到这里；暂停自动与刷新收进 ⋯，只有已暂停时露琥珀胶囊（2026-12-03 用户） */}
        <div className="flex shrink-0 items-center gap-1.5 border-l border-hairline pl-3">
          {inProgressBadgeCount > 0 && (
            <button
              type="button"
              onClick={() => {
                setRightTab("overview");
                setRightOpen(true);
              }}
              className="rounded-full bg-inset px-2.5 py-1 text-micro font-medium tabular-nums text-l2 transition-colors hover:bg-hover hover:text-l1"
              title="在右栏概况查看所有在办线程、流程外的活与待办项"
            >
              在办 {inProgressBadgeCount} 件
            </button>
          )}
          {overview.delegationConfigured && overview.delegationPaused && (
            <button
              type="button"
              disabled={delegBusy}
              aria-pressed
              onClick={() => void handleToggleDelegationPaused()}
              className="inline-flex items-center gap-1 rounded-full bg-warn-bg px-2.5 py-1 text-micro font-medium text-warn-text transition-colors hover:opacity-90"
              title="已暂停本项目自动流转，点此恢复"
            >
              <PlayCircle size={12} strokeWidth={1.8} aria-hidden="true" />
              <span>已暂停自动</span>
            </button>
          )}
          <div ref={setChatToolsHost} className="flex items-center gap-1" />
          {!rightOpen && (
            <button
              type="button"
              onClick={() => setRightOpen(true)}
              aria-label="展开右栏概况"
              title="展开右栏概况"
              className={iconActionClass}
            >
              <PanelRightOpen size={14} strokeWidth={1.8} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {/* 下半双栏：中间项目群对话 + 右栏方案 D 概况/文件 */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <ProjectAssistantPanel
            embedded
            hideDesk
            open
            onClose={() => {}}
            projectPath={project.path}
            projectName={project.name}
            project={project}
            stepCount={overview.members.length}
            steps={stepItems}
            ask={assistantAsk}
            where={`项目群 · ${project.name}`}
            embeddedStreamTop={streamTop}
            embeddedStreamBottom={
              <GroupLiveActivityStrip
                overview={overview}
                launchingStepIndex={launchingStepIndex}
                onOpenStep={(idx) => openOwnerDm(idx)}
                onReviewStep={(m) => {
                  if (m.workspaceId) handleOpenReviewById(m.workspaceId);
                  else openOwnerDm(m.stepIndex);
                }}
                onKickoffStep={(m) => void handleKickoffStepInGroup(m)}
                onOpenThread={(tid) => setOpenThreadId(tid)}
              />
            }
            embeddedOwners={embeddedOwners}
            embeddedExperts={embeddedExperts}
            onAssignOwner={handleAssignOwnerFromComposer}
            onAskOwners={handleAskOwnersFromComposer}
            onAskOwner={(idx) => openOwnerDm(idx)}
            onQuickKickoffOwner={(idx) => {
              const target = overview.members.find((m) => m.stepIndex === idx);
              if (target) void handleKickoffStepInGroup(target);
            }}
            embeddedToolsHost={chatToolsHost}
            embeddedMenuExtra={[
              ...(overview.delegationConfigured
                ? [
                    {
                      key: "pause",
                      label: overview.delegationPaused ? "恢复自动" : "暂停自动",
                      icon: overview.delegationPaused ? (
                        <PlayCircle size={13} strokeWidth={1.8} />
                      ) : (
                        <PauseCircle size={13} strokeWidth={1.8} />
                      ),
                      title: overview.delegationPaused
                        ? "恢复本项目的自动派单与自动跟进"
                        : "暂停本项目所有自动派单与自动跟进",
                      disabled: delegBusy,
                      onSelect: () => void handleToggleDelegationPaused(),
                    },
                  ]
                : []),
              {
                key: "refresh",
                label: "刷新项目群",
                icon: <RefreshCw size={13} strokeWidth={1.8} />,
                title: "重新读取项目群状态",
                onSelect: () => setLocalTick((n) => n + 1),
              },
            ]}
            embeddedHeaderExtra={
              <button
                type="button"
                onClick={() =>
                  openConsult({
                    projectRoot: project.path,
                    step: overview.members[0]?.name,
                  })
                }
                className="inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
                title="请 2–4 位（可以是本项目的专家）在群里开一场只读研讨，谁都不改文件"
              >
                <Users size={13} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
                <span>研讨</span>
              </button>
            }
            onAction={(action, turn) => {
              if (action.kind === "step" && action.step) {
                openOwnerDm(Math.max(0, action.step - 1));
                return;
              }
              void runAssistantAction(action, turn, { path: project.path, project });
            }}
            onDispatch={async (order) => {
              const res = await dispatchWorkOrder({
                order,
                projectPath: project.path,
                project,
                background: true,
              });
              setLocalTick((n) => n + 1);
              onRefreshProject();
              return res;
            }}
            onDispatched={() => {
              setLocalTick((n) => n + 1);
              onRefreshProject();
            }}
            onSettingsChanged={() => {
              setLocalTick((n) => n + 1);
              onRefreshProject();
            }}
            onProjectChanged={onProjectChanged}
          />
        </div>

        {rightOpen && (
          <GroupOverviewPane
            overview={overview}
            activeTab={rightTab}
            previewRelPath={previewRelPath}
            onSelectTab={setRightTab}
            onCloseFileTab={() => {
              setPreviewRelPath(null);
              setRightTab("overview");
            }}
            onCollapse={() => setRightOpen(false)}
            onTodoAction={handleTodoAction}
            onOpenThread={(tid) => setOpenThreadId(tid)}
            onOpenConsult={(cid) => showConsult(project.path, cid)}
            onOpenStep={openOwnerDm}
            onOpenMembersTab={onOpenMembersTab}
            onOpenMemberTerminal={handleOpenMemberTerminal}
            onContinueResume={() => {
              const first = overview.pendingResumes[0];
              if (!first) return;
              if (first.nextStepN) openOwnerDm(first.nextStepN - 1);
              else setOpenThreadId(first.threadId);
            }}
            onDismissResumes={() => void handleDismissResumes()}
            onResolvePendingOrder={(orderId, approve) =>
              void handleResolvePendingOrder(orderId, approve)
            }
            onReviewSpecialistTask={(goalTaskId) =>
              useAppStore.getState().setTaskReviewReq({
                projectRoot: project.path,
                taskId: goalTaskId,
              })
            }
            onRetrySpecialistTask={(task) => {
              launchingRef.current.add(task.id);
              void launchSpecialistTask({
                task,
                projectPath: project.path,
                project,
                retry: true,
              })
                .then((note) => {
                  if (note) toast(`「${task.ownerName}」开工：${note}`, "success");
                })
                .catch((r) => toast(`还是没开起来：${String(r)}`, "error"))
                .finally(() => {
                  launchingRef.current.delete(task.id);
                  setLocalTick((n) => n + 1);
                });
            }}
            onCompleteSpecialistTask={(task) => {
              void invoke("specialist_task_resolve", {
                projectRoot: project.path,
                taskId: task.id,
                status: "done",
              })
                .then(() => {
                  toast(`已完结「${task.title}」`, "success");
                  setLocalTick((n) => n + 1);
                })
                .catch((r) => toast(`操作失败：${String(r)}`, "error"));
            }}
            onStopSpecialistTask={(task) => {
              void stopSpecialistTask(task, project.path)
                .then(() => {
                  toast(`已停掉「${task.title}」`, "info");
                  setLocalTick((n) => n + 1);
                })
                .catch((r) => toast(`操作失败：${String(r)}`, "error"));
            }}
            launchingSpecialistIds={launchingRef.current}
            delegBusy={delegBusy}
            closeoutSection={closeoutSection}
            todayUsage={todayUsage}
          />
        )}
      </div>
    </div>
  );
}
