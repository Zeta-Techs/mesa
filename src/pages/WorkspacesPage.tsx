import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { sendSystemNotification } from "../system-notification";
import {
  Archive,
  ArchiveRestore,
  ClipboardCheck,
  Copy,
  Eraser,
  FolderOpen,
  GitPullRequest,
  Link,
  LocateFixed,
  MessagesSquare,
  Play,
  Plus,
  RotateCw,
  Trash2,
} from "lucide-react";
import { startProjectChat } from "../components/AskAiModal";
import InboxPopover from "../components/InboxPopover";
import WorkbenchApprovalPanel from "../components/WorkbenchApprovalPanel";
import { useInboxDecisionQueue } from "../use-inbox-queue";
import {
  runInboxAction,
  useAppStore,
  type InboxItem,
} from "../store";
import { absTime, relTime } from "../rel-time";
import {
  groupInbox,
  helpNotifyKeys,
  inboxTaskLabel,
  inboxTaskLine,
  isHelpDismissed,
  filterDismissed,
} from "../inbox";
import ContextMenu, { type ContextMenuItem } from "../components/ContextMenu";
import { computeAnchoredMenuPos } from "../context-menu";
import { confirmDialog } from "../components/ConfirmDialog";
import {
  helpInboxLine,
  helpItemsSignature,
  helpNotDismissed,
  helpPendingByRoot,
} from "../help-requests";
import ProjectGroup from "../components/ProjectGroup";
import ArtifactChecklist, {
  type ArtifactChecklistMeta,
} from "../components/ArtifactChecklist";
import { REVIEW_SAVE } from "../review-save-copy";
import ProjectAgentsView from "../components/ProjectAgentsView";
import MesaBuddyIcon from "../components/MesaBuddyIcon";
import ProjectFilesView from "../components/ProjectFilesView";
import {
  slotPrefs,
  DISCUSS_BINDING_SLOT,
} from "../project-agents";
import ProjectSurfaceTabs from "../components/ProjectSurfaceTabs";
import ProjectIdentityHeader, {
  type ProjectChromeAction,
} from "../components/ProjectIdentityHeader";
import ProjectUserTasksView from "../components/ProjectUserTasksView";
import ProjectSettingsDrawer from "../components/ProjectSettingsDrawer";
import TemplatePickModal from "../components/TemplatePickModal";
import { Modal } from "../components/Modal";
import { cloudSyncHint, loadNewProjectParent, saveNewProjectParent } from "../new-project-parent";
import {
  filterFocusedStepWorkspaces,
  filterOutsideFlowWorkspaces,
  filterWorkspacesByFocus,
} from "../workspace-visibility";
import { buildWorkspaceTerminalRequest } from "../pipeline-start";
import {
  EmptyState,
  fieldClass,
  hoverRevealClass,
  iconActionClass,
  inlineActionClass,
  NoticeBar,
  PageFrame,
  primaryActionClass,
  quietActionClass,
  rowActionClass,
  secondaryActionClass,
  InlineNotice,
} from "../components/PageFrame";
import {
  buildRunOverview,
  runIdForPath,
  workspaceAgentBusy,
  workspaceReviewInboxEligible,
} from "../run-overview";
import { depInboxItem, type DepCheckDto } from "../dep-check";
import { bulkReadableItems } from "../inbox";
import {
  litInboxCandidates,
  litInboxForRegisteredProjects,
  type LitInboxCandidate,
} from "../lit-watch";
import {
  scheduleInboxCandidates,
  type ScheduleInboxCandidate,
} from "../schedule-tasks";
import { IS_MAC, IS_WINDOWS } from "../hotkeys";
import type {
  HelpRequestDto,
  PendingArtifactDto,
  DiscoveredResourceDto,
  ProjectConfigReadDto,
  ProjectDto,
  RunScriptDto,
  ScheduleDto,
  SchedulerRunDonePayload,
  WorkspaceDto,
  WorkspaceDriftDto,
  WorkspaceHealthDto,
  WsSettingsDto,
} from "../types";
import { CodingTeamFrame } from "../components/CodingTeamView";
import CodingProjectView, {
  prefetchCodingOverview,
} from "../components/CodingProjectView";
import { normalizeWorkMode } from "../work-mode";
import {
  TEAM_CHOICE_LABEL,
  lockTeamFromConfig,
  teamChoiceOf,
  type TeamChoice,
} from "../project-kind";
import { sortWorkspacesByAttention } from "../project-status";
import { abbrevHome, pathKey, samePath as samePathKey } from "../path-utils";
import { toast } from "../toast";
import { GitInstallOffer } from "../dep-install";
import {
  DEFAULT_PROJECT_SURFACE_TAB,
  defaultProjectSurfaceTab,
  projectSurfaceStorageKey,
  projectSurfaceTabsForMode,
  readProjectSurfaceTab,
  type ProjectSurfaceTab,
} from "../project-surface";
import { hasPipelineGroup } from "../project-group";
import ProjectTeamPicker from "../components/ProjectTeamPicker";
import { applyTeamToProject, listResearchTeams } from "../team-apply";
import type { ExpertTeamViewModel } from "../expert-teams";
import ProjectGroupView from "../components/ProjectGroupView";
import GoalsTeamView, { GoalsTeamFrame } from "../components/GoalsTeamView";
import ProjectSchedulesView from "../components/ProjectSchedulesView";
import { petSpeaksInstead, readPetDnd } from "../desk-pet";

/** 保留工作区的合并已完成，且分支尚未产生新的待合并提交。 */
function isMerged(
  ws: WorkspaceDto,
  health: WorkspaceHealthDto | undefined,
): boolean {
  return ws.status === "active" && !!ws.mergedAt && health?.ahead === 0;
}

/** 与后端 sanitize 一致：非 [A-Za-z0-9-] → -，去掉首尾 - */
function sanitizeBranch(name: string): string {
  return name.replace(/[^A-Za-z0-9-]/g, "-").replace(/^-+|-+$/g, "");
}

/** 项目注册路径与工作区路径来自不同后端来源；按平台统一分隔符、大小写和 verbatim 前缀。 */
function samePath(a: string, b: string): boolean {
  return samePathKey(a, b, IS_WINDOWS);
}

function pathBaseName(path: string): string {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/** 人工请求新来源的系统通知（权限申请与提示音在 system-notification.ts）。
    复用「长任务 OS 通知」设置开关，不新增设置项。 */
function fireHelpNotification(sourceCount: number) {
  // 桌宠开着且会说话：新的人工请求由小桌报，不再另弹系统通知（2026-11-09 桌宠第二期）
  if (petSpeaksInstead(useAppStore.getState().settings, readPetDnd(), Date.now())) return Promise.resolve();
  return sendSystemNotification({
    title: "人工请求",
    body: `${sourceCount} 个来源有人工请求`,
  });
}

/** 添加项目：顶上选请谁来做（只要对话 / 研究流程团 / 编程团 / 办公团，2026-12-04 用户「弹框里就选团」），下面名字与位置。
 *  path 为 null = 「新建项目」：不弹系统选目录窗，填名字 + 位置（默认「文档」），提交时先建文件夹再走同一套注册；
 *  选了研究流程团就在注册后直接套上那一套（专家团页「用这个团开项目」也开这一个弹框，预选好） */
function AddProjectModal({
  path: pickedPath,
  existingMode,
  initialMode,
  initialSkipTemplate = false,
  initialTeamId = null,
  submission = { mode: "initial", round: 1 },
  onClose,
  onPickExisting,
  onRegistered,
}: {
  path: string | null;
  /** 新建弹窗底部「添加已有文件夹…」选好了目录：宿主换成添加那一份（2026-11-16 两条路并进一个弹窗），带上已选的团 */
  onPickExisting?: (path: string, keep: { mode: TeamChoice; teamId: string | null }) => void;
  /** 已注册项目的专家团（work_mode 原值）；有值则照旧不改 */
  existingMode: TeamChoice | null;
  /** 从专家团页「编程团 / 办公团 / 只要对话」小卡进来时预选的团 */
  initialMode?: TeamChoice | null;
  /** 从「不套流程」进来时直接跳过套研究流程 */
  initialSkipTemplate?: boolean;
  /** 预选的研究流程团（专家团页「用这个团开项目」） */
  initialTeamId?: string | null;
  /** 投稿与返修那一套的初投 / 返修与轮次（专家团页上选的） */
  submission?: { mode: "initial" | "revision"; round: number };
  onClose: () => void;
  onRegistered: (
    project: ProjectDto,
    scan: { added: number; total: number },
    mode: TeamChoice,
    skipTemplate: boolean,
    pickTemplateNow?: boolean,
    /** 已套上的研究流程团名 */
    appliedTeam?: string,
  ) => void;
}) {
  const depCheck = useAppStore((s) => s.depCheck);
  const creating = pickedPath === null;
  const [name, setName] = useState(pickedPath ? pathBaseName(pickedPath) : "");
  // 新建：父目录（上次新建用的，没有或不在了回落系统「文档」）；建好文件夹后 createdPath 生效，注册失败重试不再重复建
  const [parent, setParent] = useState("");
  const [syncProvider, setSyncProvider] = useState<string | null>(null);
  const [createdPath, setCreatedPath] = useState<string | null>(null);
  const path = pickedPath ?? createdPath ?? "";
  // 「建在」一行把家目录折成 ~，拿不到就照原样显示
  const [homeDir, setHomeDir] = useState("");
  useEffect(() => {
    if (!creating) return;
    invoke<string>("home_dir").then(setHomeDir).catch(() => {});
  }, [creating]);
  useEffect(() => {
    if (!creating) return;
    invoke<string>("default_project_parent", { remembered: loadNewProjectParent() })
      .then((dir) => setParent((cur) => cur || dir))
      .catch(() => {});
  }, [creating]);
  useEffect(() => {
    if (!creating || !parent) return;
    let cancelled = false;
    invoke<string | null>("cloud_sync_provider", { path: parent })
      .then((p) => !cancelled && setSyncProvider(p))
      .catch(() => !cancelled && setSyncProvider(null));
    return () => {
      cancelled = true;
    };
  }, [creating, parent]);
  // 附录 B（2026-12-03 用户定）：建项目不再问工作方式，默认是对话文件夹；要项目页到专家团页请团。
  // 从专家团页编程团 / 办公团卡进来的带着那个团；文件夹档案卡里已定了的照旧
  const [mode, setMode] = useState<TeamChoice>(existingMode ?? initialMode ?? "chat");
  const [modeLocked, setModeLocked] = useState(existingMode != null);
  void initialSkipTemplate;
  const [teams, setTeams] = useState<ExpertTeamViewModel[]>([]);
  const [teamId, setTeamId] = useState<string | null>(initialTeamId);
  useEffect(() => {
    let stale = false;
    void listResearchTeams(submission.mode, submission.round).then((list) => {
      if (stale) return;
      setTeams(list);
      setTeamId((cur) => (cur && list.some((t) => t.id === cur) ? cur : (list[0]?.id ?? null)));
    });
    return () => {
      stale = true;
    };
    // 只在打开时读一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const team = teams.find((t) => t.id === teamId) ?? null;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!path) return;
    let cancelled = false;
    invoke<ProjectConfigReadDto>("read_project_config", { path })
      .then((read) => {
        if (cancelled) return;
        const lock = lockTeamFromConfig({
          existingMode,
          fileMode: read.config.workMode,
          stepCount: read.config.steps?.length ?? 0,
          pipelineOptOut: !!read.config.pipelineOptOut,
        });
        if (lock.locked) {
          setMode(lock.mode);
          setModeLocked(true);
        }
      })
      .catch(() => {
        if (!cancelled) {
          toast("项目配置未检测到，将使用默认工作方式", "warning");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [path, existingMode]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    let path = pickedPath ?? createdPath ?? "";
    if (!path) {
      // 新建：项目名即文件夹名（文件名规则由后端 validate_fs_name 把关，报错原样给出）
      try {
        path = await invoke<string>("fs_create_dir", { root: parent, name: name.trim() });
        setCreatedPath(path);
        saveNewProjectParent(parent);
      } catch (reason) {
        setError(String(reason));
        setBusy(false);
        return;
      }
    }
    try {
      // 提交时再读一遍档案卡：弹窗打开后立刻点添加时，预填 effect 可能还没回来，
      // 不能把已是编程/工作的项目静默写回科研。
      let chosen = mode;
      let skipTemplate = modeLocked;
      try {
        const probe = await invoke<ProjectConfigReadDto>("read_project_config", {
          path,
        });
        const lock = lockTeamFromConfig({
          existingMode,
          fileMode: probe.config.workMode,
          stepCount: probe.config.steps?.length ?? 0,
          pipelineOptOut: !!probe.config.pipelineOptOut,
        });
        if (lock.locked) {
          chosen = lock.mode;
          skipTemplate = true;
          setMode(lock.mode);
          setModeLocked(true);
        }
      } catch {
        /* 尚无档案卡：用弹窗里选的 */
      }
      if (chosen === "coding") {
        let dep = depCheck;
        if (!dep) {
          try {
            dep = await invoke<DepCheckDto>("check_dependencies");
          } catch {
            setError(
              "无法检测 Git 是否可用。请到设置页「诊断」里检查依赖后再添加。",
            );
            setBusy(false);
            return;
          }
        }
        if (dep.git.status === "clt_stub") {
          setError(
            "需要先安装 Xcode 命令行工具才能使用 Git。请到设置页「诊断」里安装。",
          );
          setBusy(false);
          return;
        }
        const isRepo = await invoke<boolean>("git_is_repo", { path });
        if (!isRepo) {
          const ok = await confirmDialog(
            "把这个文件夹初始化为 Git 仓库？\n\n编程项目要靠它建工作树、管分支。",
            { confirmText: "初始化 git 并继续" },
          );
          if (!ok) {
            setBusy(false);
            return;
          }
          await invoke("ensure_git_repo", { path, workMode: "coding" });
        }
      }
      const project = await invoke<ProjectDto>("register_project", {
        path,
        name: name.trim(),
      });
      let autoAdded = 0;
      let totalResources = 0;
      try {
        const read = await invoke<ProjectConfigReadDto>("read_project_config", {
          path,
        });
        const found =
          chosen === "research"
            ? await invoke<DiscoveredResourceDto[]>("discover_resources", {
                path,
              })
            : [];
        const fresh = found.filter((d) => !d.exists);
        const next = {
          ...read.config,
          workMode: chosen,
          pipelineOptOut: read.config.pipelineOptOut,
          resources: [
            ...read.config.resources,
            ...fresh.map((d) => ({
              name: d.path.split(/[\\/]/).pop() ?? d.path,
              path: d.path,
              type: d.type,
              readonly: false,
              note: "",
            })),
          ],
        };
        autoAdded = fresh.length;
        totalResources = next.resources.length;
        await invoke("write_project_config", { path, config: next });
      } catch (reason) {
        try {
          await invoke("set_work_mode", { projectRoot: path, mode: chosen });
        } catch {
          /* 注册已成功 */
        }
        setError(
          `项目已注册，但写入 project.toml 失败：${String(reason)}`,
        );
        return;
      }
      let appliedTeam: string | undefined;
      if (chosen === "research" && !skipTemplate && team) {
        const ok = await applyTeamToProject(
          team,
          { ...project, workMode: "research", stepCount: 0 },
          submission.mode,
          submission.round,
          { quiet: true },
        );
        if (ok) appliedTeam = team.name;
      }
      onRegistered(
        project,
        { added: autoAdded, total: totalResources },
        chosen,
        skipTemplate,
        false,
        appliedTeam,
      );
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open title={creating ? "新建项目" : "添加项目"} onClose={onClose} size="md">
      <form onSubmit={submit}>
        <h2 className="sr-only">{creating ? "新建项目" : "添加项目"}</h2>
        {/* 2026-12-04 用户给参考稿「简约风格」：顶上一排铺满的分段控件选请谁来做、一句说明，下面名字与位置，不写大段说明。
            文件夹已定了团（档案卡里有）就只写一句照旧 */}
        {modeLocked ? (
          <p className="mb-4 text-xs text-l3">这个文件夹已是「{TEAM_CHOICE_LABEL[mode]}」，加进来照旧。</p>
        ) : (
          <div className="mb-4">
            <ProjectTeamPicker mode={mode} onMode={setMode} teams={teams} teamId={teamId} onTeam={setTeamId} />
          </div>
        )}
        <input
          className={fieldClass}
          required
          aria-label="项目名"
          value={name}
          onChange={(e) => setName(e.target.value)}
          disabled={creating && createdPath !== null}
          placeholder="项目名"
          autoFocus
        />
        {creating ? (
          <>
          <div className={`${syncProvider && !createdPath ? "mb-1" : ""} mt-1.5 flex items-center gap-2 text-xs text-l3`}>
            <span className="shrink-0">建在</span>
            {/* 截断只截父目录，末段（项目名）恒可见；没填名字时末段是浅灰「项目名」占位，不用「…」（像被截断） */}
            <span
              className="flex min-w-0 flex-1 font-mono"
              title={createdPath ?? (parent ? `${parent.replace(/[\\/]+$/, "")}/${name.trim()}` : "")}
            >
              {createdPath ? (
                <span className="truncate">{abbrevHome(createdPath, homeDir, IS_WINDOWS)}</span>
              ) : parent ? (
                <>
                  <span className="min-w-0 truncate">
                    {abbrevHome(parent.replace(/[\\/]+$/, ""), homeDir, IS_WINDOWS)}/
                  </span>
                  {name.trim()
                    ? <span className="max-w-[60%] shrink-0 truncate text-l2">{name.trim()}</span>
                    : <span className="shrink-0 font-sans text-l4">项目名</span>}
                </>
              ) : null}
            </span>
            {!createdPath && (
              <button
                type="button"
                className="-my-1 shrink-0 rounded-md px-2 py-1 text-xs text-l2 hover:bg-hover hover:text-l1"
                onClick={() =>
                  void open({ directory: true, multiple: false }).then((dir) => {
                    if (typeof dir === "string" && dir.trim()) setParent(dir);
                  })
                }
              >
                更改位置…
              </button>
            )}
          </div>
          {!createdPath && cloudSyncHint(syncProvider) && (
            <p className="text-micro text-warn-text">{cloudSyncHint(syncProvider)}</p>
          )}
          </>
        ) : (
          <p
            className="mt-1.5 truncate font-mono text-xs text-l3"
            title={path}
          >
            {path}
          </p>
        )}
        {error && <NoticeBar tone="err" className="mt-3">{error}</NoticeBar>}
        <div className="mt-5 flex items-center justify-end gap-2">
          {creating && !createdPath && onPickExisting && (
            <button
              type="button"
              className={`${quietActionClass} -ml-3 mr-auto gap-1.5`}
              title="文献、数据或稿子已经在一个文件夹里：选它登记成项目，Mesa 自动认出里面的文献和数据"
              onClick={() =>
                void open({ directory: true, multiple: false }).then((dir) => {
                  if (typeof dir === "string" && dir.trim()) onPickExisting(dir, { mode, teamId });
                })
              }
            >
              <FolderOpen size={14} strokeWidth={1.8} aria-hidden="true" />
              添加已有文件夹…
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className={secondaryActionClass}
          >
            取消
          </button>
          <button
            type="submit"
            disabled={busy || !name.trim()}
            className={primaryActionClass}
          >
            {busy ? (creating ? "创建中…" : "添加中…") : creating ? "创建" : "添加"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** 工作区 → 终端的交接：取端口段 env，交给终端页开新标签；预填该目录上次使用的配置（W3-C）。
 *  initialPrompt：一键开步的首条指令，启动时注入 CLI（一次性） */
function useOpenInTerminal() {
  const setPendingTerminal = useAppStore((s) => s.setPendingTerminal);
  const setPage = useAppStore((s) => s.setPage);
  // 交接构造单一出处在 pipeline-start.ts（reuseKey 找回同工作区标签 + 无 prompt 时 resume 最近会话）
  return async (
    ws: WorkspaceDto,
    initialPrompt?: string,
    opts?: Parameters<typeof buildWorkspaceTerminalRequest>[2],
  ) => {
    setPendingTerminal(
      await buildWorkspaceTerminalRequest(ws, initialPrompt, opts),
    );
    setPage("terminal");
  };
}

/** 新建工作区（入口收进项目分组的工作区列表头部）：仓库固定为发起分组的路径，
 *  弹窗只剩任务名 + 分支预览，不再提供仓库下拉/自定义路径（避免建错项目） */
function NewWorkspaceModal({
  repoPath,
  onClose,
  onCreated,
}: {
  /** 发起分组的仓库路径（项目注册路径或未注册分组的 repo 路径），弹窗内不可改 */
  repoPath: string;
  onClose: () => void;
  onCreated: (ws: WorkspaceDto) => void;
}) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const branch = `ccode/${sanitizeBranch(name)}`;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setCreating(true);
    setError(null);
    try {
      const ws = await invoke<WorkspaceDto>("create_workspace", {
        repoPath,
        name: name.trim(),
      });
      onCreated(ws);
    } catch (err) {
      setError(String(err));
    } finally {
      setCreating(false);
    }
  }

  return (
    <Modal open title="新建工作区" onClose={onClose} size="md">
      <form onSubmit={submit}>
        <h2 className="sr-only">新建工作区</h2>
        <p className="mb-3 truncate font-mono text-xs text-l3" title={repoPath}>
          {repoPath}
        </p>
        <label className="mb-4 block text-sm">
          <span className="mb-1 block text-xs text-l3">任务名</span>
          <input
            className={fieldClass}
            required
            autoFocus
            placeholder="如 fix-login"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          {name.trim() && (
            <span className="mt-1 block font-mono text-xs text-l4">
              分支：{branch}
            </span>
          )}
        </label>
        {error && <NoticeBar tone="err" className="mb-3">{error}</NoticeBar>}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className={secondaryActionClass}
          >
            取消
          </button>
          <button
            type="submit"
            disabled={creating || !name.trim()}
            className={primaryActionClass}
          >
            {creating ? "创建中…" : "创建"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

type WorkspaceState = {
  label: string;
  dotClass: string;
  textClass: string;
  details: string[];
};

/** 并发上限版 map：避免多工作区同时拉起几十个 git 子进程，撞文件描述符或 CPU 尖峰。 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, limit), items.length) },
    async () => {
      while (true) {
        const idx = next++;
        if (idx >= items.length) return;
        results[idx] = await worker(items[idx]);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

function formatDiagError(err: unknown): string {
  const text = (err instanceof Error ? err.message : String(err ?? "")).trim();
  return text || "未知错误";
}

const WORKSPACE_DRIFT_CONCURRENCY = 4;
const WORKSPACE_HEALTH_CONCURRENCY = 3;

/**
 * 筛选本轮常规刷新需要跑 drift / health 诊断的工作区：
 * - 当前打开项目的全部工作区（确保当前页面立即拿到最新状态）
 * - 任一项目中尚未保存进项目（!mergedAt）或非 active（如 creating）的工作区（收件箱待评审/冲突不漏报）
 * - 当前有活跃终端落在该工作树内的工作区（已保存步骤若刚被继续改动也能及时察觉）
 * 其他未选中老项目里「已保存且无活跃终端」的工作区延后到点进该项目时按需检查，
 * 避免开多个已完结项目后每次刷新触发数百次 git 子进程。
 */
export function selectWorkspacesForRefresh<
  T extends {
    repoPath: string;
    worktreePath: string;
    status: string;
    mergedAt?: string | null;
  },
>(
  list: readonly T[],
  selectedRepoPath: string | null,
  activeTerminalCwds: readonly string[],
  isWindows: boolean,
): T[] {
  return list.filter((w) => {
    if (selectedRepoPath && samePathKey(w.repoPath, selectedRepoPath, isWindows)) {
      return true;
    }
    if (w.status === "archived") return false;
    if (w.status !== "active" || !w.mergedAt) return true;
    return activeTerminalCwds.some((cwd) =>
      samePathKey(cwd, w.worktreePath, isWindows),
    );
  });
}

export function workspaceState(
  workspace: WorkspaceDto,
  health: WorkspaceHealthDto | undefined,
  drift: WorkspaceDriftDto | undefined,
  healthError?: string,
  agentBusy = false,
): WorkspaceState {
  if (workspace.status === "creating") {
    return {
      label: "创建未完成",
      dotClass: "bg-warn-text",
      textClass: "text-warn-text",
      details: ["工作区创建流程尚未完成，请在更多操作中修复或清理记录。"],
    };
  }
  // 未完成 merge 是可继续的冲突流程，不应被泛化成“需要修复”而藏进更多菜单。
  if (drift?.canResolveMerge) {
    return {
      label: "有冲突",
      dotClass: "bg-err-text",
      textClass: "text-l2",
      details:
        health?.conflictFiles.length
          ? [`冲突文件：${health.conflictFiles.join("、")}`]
          : drift.issues.map((issue) => issue.message),
    };
  }
  if (drift && !drift.healthy) {
    return {
      label: "需要修复",
      dotClass: "bg-warn-text",
      textClass: "text-warn-text",
      details: drift.issues.map((issue) => issue.message),
    };
  }
  if (workspace.status === "archived") {
    if (workspace.mergedAt) {
      return {
        label: "已保存 · 已收起",
        dotClass: "bg-ok-text",
        textClass: "text-l3",
        details: [
          "成果已保存进项目主文件夹；临时工作副本已收起释放空间，历史分支仍保留，需要返工随时可恢复。",
        ],
      };
    }
    return {
      label: "已归档",
      dotClass: "bg-l4",
      textClass: "text-l3",
      details: ["临时工作副本已收起，历史分支仍保留，可恢复后继续工作。"],
    };
  }
  if (!health) {
    if (healthError) {
      return {
        label: "检查失败",
        dotClass: "bg-warn-text",
        textClass: "text-warn-text",
        details: [
          "无法读取工作区与主仓库状态，请重试。",
          `原因：${healthError}`,
        ],
      };
    }
    return {
      label: "检查中",
      dotClass: "bg-l4",
      textClass: "text-l3",
      details: ["正在读取工作区与主仓库状态。"],
    };
  }
  // 冲突判定优先于主仓脏/偏离：行内主按钮按冲突展示，pill 不能把它掩盖成「需要处理」
  if (health.conflict === true) {
    return {
      label: "有冲突",
      dotClass: "bg-err-text",
      textClass: "text-l2",
      details: [
        ...(health.conflictFiles.length
          ? [`冲突文件：${health.conflictFiles.join("、")}`]
          : [`与 ${workspace.baseBranch} 改了同一处内容，进入评审后选一边保留。`]),
        // 基准已前进＝这轮是在跟「之后的主仓」撞：多半是旧轮被重跑取代，明说可选删除
        ...(health.behind > 0
          ? [
              `主仓已前进 ${health.behind} 个提交：这一轮的产物和主仓的新版本改了同一批文件。若这一轮已被后面的重跑取代，直接删除工作区即可，不必解决冲突。`,
            ]
          : []),
        // 主仓问题与冲突并存时一并列出，避免漏掉合并阻塞项
        ...(health.mainDirty
          ? ["主文件夹里还有没保存的改动，提交保存后才能合并。"]
          : []),
        ...(health.mainOffBase
          ? [`主文件夹当前不在 ${workspace.baseBranch} 分支上。`]
          : []),
      ],
    };
  }
  // 正在出字时不把主仓脏 / 待提交 / 可评审当成「要你现在处理」
  if (agentBusy) {
    return {
      label: "进行中",
      dotClass: "bg-ok-text",
      textClass: "text-l3",
      details: [
        "Agent 正在这个任务里工作。",
        ...(health.mainDirty
          ? ["主文件夹里还有没保存的改动，保存进历史后才能合并。"]
          : []),
        ...(health.mainOffBase
          ? [`主文件夹当前不在 ${workspace.baseBranch} 分支上。`]
          : []),
      ],
    };
  }
  if (health.mainDirty || health.mainOffBase) {
    return {
      label: "需要处理",
      dotClass: "bg-warn-text",
      textClass: "text-warn-text",
      details: [
        ...(health.mainDirty
          ? ["主文件夹里还有没保存的改动，提交保存后才能合并。"]
          : []),
        ...(health.mainOffBase
          ? [`主文件夹当前不在 ${workspace.baseBranch} 分支上。`]
          : []),
      ],
    };
  }
  if (health.uncommitted) {
    return {
      label: "待提交",
      dotClass: "bg-warn-text",
      textClass: "text-l2",
      details: ["任务里还有没保存的改动，进入评审后可提交。"],
    };
  }
  if (health.readyToMerge) {
    return {
      label: "可评审",
      dotClass: "bg-ok-text",
      textClass: "text-l2",
      details: [REVIEW_SAVE.workspaceReady],
    };
  }
  if (isMerged(workspace, health)) {
    return {
      label: REVIEW_SAVE.done,
      dotClass: "bg-ok-text",
      textClass: "text-ok-text",
      details: [REVIEW_SAVE.workspaceDone],
    };
  }
  return {
    label: "进行中",
    dotClass: "bg-ok-text",
    textClass: "text-l3",
    details: [REVIEW_SAVE.workspaceIdle],
  };
}

function WorkspaceDetailsPopover({
  x,
  y,
  workspace,
  health,
  state,
  diagFailed,
  diagErrors,
  onRetry,
  onClose,
}: {
  x: number;
  y: number;
  workspace: WorkspaceDto;
  health: WorkspaceHealthDto | undefined;
  state: WorkspaceState;
  /** 漂移诊断/健康检查失败：行内不再放重试按钮，收进本详情层 */
  diagFailed: boolean;
  /** 未包含在 state.details 里的诊断失败原因（如 drift 失败或有旧健康快照时刷新失败） */
  diagErrors?: string[];
  onRetry: () => void;
  onClose: () => void;
}) {
  // 每行可带白话悬浮 title：↑↓ 等技术记号 hover 时给「保存点」解释（双层呈现，不删技术信息）
  const rows: [string, string, string?][] = [
    ["分支", `${workspace.branch} → ${workspace.baseBranch}`],
    ["工作树", workspace.worktreePath],
    ["端口", `${workspace.portBase}–${workspace.portBase + 9}`],
    ...(health
      ? ([
          [
            "提交",
            `↑${health.ahead} ↓${health.behind}`,
            `比主分支多出 ${health.ahead} 个保存点；主分支新增 ${health.behind} 个保存点`,
          ],
        ] as [string, string, string][])
      : []),
  ];
  const overlayRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const [pos, setPos] = useState(() => ({
    left: Math.max(8, Math.min(x, window.innerWidth - 328)),
    top: y,
  }));
  // 与 ContextMenu 一致：Escape / 任意滚动即关闭
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const onScroll = () => onClose();
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [onClose]);
  // 详情长度不固定，按实测尺寸与遮罩起点钳制，避免 Windows 标题栏偏移及底部溢出
  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const box = overlayRef.current?.getBoundingClientRect();
    setPos(
      computeAnchoredMenuPos({
        x,
        y,
        width: rect.width,
        height: rect.height,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        originLeft: box?.left ?? 0,
        originTop: box?.top ?? 0,
        margin: 8,
      }),
    );
  }, [x, y, state, health]);
  return (
    <div ref={overlayRef} className="fixed inset-0 z-50" onClick={onClose}>
      <section
        ref={panelRef}
        className="absolute w-80 rounded-sm border border-field ccode-float-surface p-3 text-xs"
        style={pos}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="mb-2 flex items-center gap-2">
          <span className={`size-2 rounded-full ${state.dotClass}`} />
          <span className={`font-medium ${state.textClass}`}>
            {state.label}
          </span>
        </div>
        {/* 上游漂移提醒（启发式，只提醒不阻断）：上游步骤晚于本步最后推进时间合并 */}
        {workspace.staleUpstream && (
          <InlineNotice tone="warn" className="mb-2">上游「{workspace.staleUpstream}」有更新，产物可能过期</InlineNotice>
        )}
        <dl className="space-y-1.5 border-t border-hairline pt-2 text-l3">
          {rows.map(([label, value, hint]) => (
            <div
              key={label}
              className="grid grid-cols-[42px_minmax(0,1fr)] gap-2"
            >
              <dt className="text-l4">{label}</dt>
              <dd className="truncate font-mono text-l2" title={hint ?? value}>
                {value}
              </dd>
            </div>
          ))}
        </dl>
        {(state.details.length > 0 || (diagErrors && diagErrors.length > 0)) && (
          <ul className="mt-2 space-y-1 border-t border-hairline pt-2 text-l3">
            {state.details.map((detail) => (
              <li key={detail} className="break-words">
                • {detail}
              </li>
            ))}
            {diagErrors?.map((detail) => (
              <li key={detail} className="break-words text-warn-text">
                • {detail}
              </li>
            ))}
          </ul>
        )}
        {diagFailed && (
          <div className="mt-2 border-t border-hairline pt-2">
            <button
              type="button"
              onClick={() => {
                onClose();
                onRetry();
              }}
              className="inline-flex h-7 items-center rounded-md px-2 text-xs text-warn-text hover:bg-hover"
            >
              诊断失败 · 重新检查
            </button>
          </div>
        )}
      </section>
    </div>
  );
}

export default function WorkspacesPage({ visible }: { visible: boolean }) {
  const [workspaces, setWorkspaces] = useState<WorkspaceDto[]>([]);
  const [settings, setSettings] = useState<Record<string, WsSettingsDto>>({});
  const [health, setHealth] = useState<Record<string, WorkspaceHealthDto>>({});
  const [drift, setDrift] = useState<Record<string, WorkspaceDriftDto>>({});
  // 逐工作区记录诊断/健康检查失败原因：失败时降级展示并给出重试入口与具体报错，不静默吞掉
  const [driftFailed, setDriftFailed] = useState<Record<string, string>>({});
  const [healthFailed, setHealthFailed] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  // 一般操作成功提示（清除 Mesa 痕迹等）：10s 自动消退
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 10_000);
    return () => clearTimeout(t);
  }, [notice]);
  // 新建工作区弹窗：携带发起分组的仓库路径（入口在各分组的工作区列表头部）
  const [newWsRepoPath, setNewWsRepoPath] = useState<string | null>(null);
  // 「套一整套流程」选择层：从无流程科研项目的目标空态打开（2026-11-08 起注册后不再自动弹）
  const [templatePick, setTemplatePick] = useState<{
    path: string;
    name: string;
  } | null>(null);
  const [created, setCreated] = useState<WorkspaceDto | null>(null);
  // 创建成功横幅是瞬态反馈：10s 自动消退（setup 失败除外——失败详情要人看，不自动收）
  useEffect(() => {
    if (!created || (created.setupResult && !created.setupResult.ok)) return;
    const t = setTimeout(() => setCreated(null), 10_000);
    return () => clearTimeout(t);
  }, [created]);
  // P1b 项目分组：注册项目列表 + 每次刷新自增的令牌（触发各分组重读 project.toml）
  const [projects, setProjects] = useState<ProjectDto[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [projectsRefreshSeq, setProjectsRefreshSeq] = useState(0);
  const refreshCallIdRef = useRef(0);
  const repoProbeCallIdRef = useRef(0);
  const selectedRepoPathRef = useRef<string | null>(null);
  const lastProbedRepoRef = useRef<string | null>(null);
  const terminalCwdsRef = useRef<string[]>([]);
  const selectRetryRef = useRef<{ path: string; afterSeq: number } | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const [homeDir, setHomeDir] = useState("");
  useEffect(() => {
    invoke<string>("home_dir")
      .then(setHomeDir)
      .catch(() => toast("无法读取主目录，部分路径提示可能不完整", "warning"));
  }, []);
  const [addProjectPath, setAddProjectPath] = useState<string | null>(null);
  const [creatingProject, setCreatingProject] = useState(false);
  // 刚注册的项目路径：对应分组显示一次性 git 初始化引导
  const [freshProjectPath, setFreshProjectPath] = useState<string | null>(null);
  /** 注册时的扫描结果拼成一句话，接在注册提示后面。
   *  0 条也要说——用户得知道「扫过了、确实没有」，而不是以为系统什么都没做 */
  function scanSuffix(v: { added: number; total: number } | null): string {
    if (v === null) return "";
    // total = 该项目当前登记的资源总数，added = 本次新登记的。
    // 只看 added 会在「重复添加已有项目」时报「没扫到」，而资源面板明明有一堆——
    // 与项目内的「已自动扫描：N」自相矛盾（v3.88 修）
    if (v.total > 0)
      return v.added > 0
        ? `；扫到并登记了 ${v.added} 个文献/数据文件`
        : `；已有 ${v.total} 个文献/数据文件`;
    return "；没扫到 PDF / 数据 / 引文，可在「文献与数据」导入";
  }

  const [workspaceMenu, setWorkspaceMenu] = useState<{
    x: number;
    y: number;
    ws: WorkspaceDto;
    label?: string;
  } | null>(null);
  const [detailsPopover, setDetailsPopover] = useState<{
    x: number;
    y: number;
    ws: WorkspaceDto;
  } | null>(null);
  const [selectedGroupKey, setSelectedGroupKey] = useState<string | null>(null);
  // 项目头那一行给页签留的槽位（标题行与页签行合一，2026-12-03 用户）
  const [projectTabsSlot, setProjectTabsSlot] = useState<HTMLDivElement | null>(null);
  const [projectSurfaceTabs, setProjectSurfaceTabs] = useState<
    Record<string, ProjectSurfaceTab>
  >({});
  // 任务行产物清单手风琴：按工作区 id 记忆展开态，切项目时清空
  const [artifactsOpen, setArtifactsOpen] = useState<Set<string>>(new Set());
  const [artifactRefreshNonce, setArtifactRefreshNonce] = useState<
    Record<string, number>
  >({});
  const [artifactMeta, setArtifactMeta] = useState<
    Record<string, ArtifactChecklistMeta>
  >({});
  const openInTerminal = useOpenInTerminal();
  const setPendingTerminal = useAppStore((s) => s.setPendingTerminal);
  const setWorkspaceReviewRequest = useAppStore(
    (s) => s.setWorkspaceReviewRequest,
  );
  const setPage = useAppStore((s) => s.setPage);
  const setSessionsQuery = useAppStore((s) => s.setSessionsQuery);
  const runningScripts = useAppStore((s) => s.runningScripts);
  // 终端标签运行状态镜像（TerminalPage 写入，首页「待你处理」用）；跳转派发统一走 runInboxAction
  const terminalRunInputs = useAppStore((s) => s.terminalRunInputs);
  // 收件箱条目数镜像给侧栏「工作区」徽标 + 标题栏收件箱（本页唯一写入方，签名变更才写）
  const setInboxItems = useAppStore((s) => s.setInboxItems);
  const skillAdaptJobs = useAppStore((s) => s.skillAdaptJobs);
  // profile 三层验证失败镜像（ProfilesPage 写入），收件箱只读；已删除的 profile 惰性剔除
  const profileIssues = useAppStore((s) => s.profileIssues);
  const profiles = useAppStore((s) => s.profiles);
  // 依赖体检镜像（store，启动时探测一次）：git 非 ok → 收件箱常驻「依赖」条目
  const depCheck = useAppStore((s) => s.depCheck);
  // 收件箱「去核验」一次性请求：选中该工作区所属项目并展开其任务行的产物清单
  const artifactCheckReq = useAppStore((s) => s.artifactCheckReq);
  const setArtifactCheckReq = useAppStore((s) => s.setArtifactCheckReq);
  // 对话页卡片 chip → 选中对应项目的一次性请求（项目根路径）
  const selectProjectReq = useAppStore((s) => s.selectProjectReq);
  const setSelectProjectReq = useAppStore((s) => s.setSelectProjectReq);
  const projectFocusReq = useAppStore((s) => s.projectFocusReq);
  const setProjectFocusReq = useAppStore((s) => s.setProjectFocusReq);
  const openAssistant = useAppStore((s) => s.openAssistant);
  const closeAssistant = useAppStore((s) => s.closeAssistant);
  const assistantPath = useAppStore((s) => s.assistantReq?.path ?? null);
  const inboxDismissed = useAppStore((s) => s.inboxDismissed);
  // 产物待核验（后端只读检查，随 refresh 同频次拉取）：绑定步骤的预期产物全部产出且够新
  const [artifactReady, setArtifactReady] = useState<PendingArtifactDto[]>([]);
  // agent 人工请求（.ccode/help-wanted.md，随 refresh 同频次拉取；失败静默下轮重试）
  const [helpRequests, setHelpRequests] = useState<HelpRequestDto[]>([]);
  // 文献雷达新命中（收件箱「文献」胶囊）：随 refresh 同频次拉 schedules，判定纯逻辑在 lit-watch.ts
  const [litCandidates, setLitCandidates] = useState<LitInboxCandidate[]>([]);
  // 定时任务条目（其他巡检待评审 / 自动暂停）：同一次 list_schedules 现算，纯逻辑在 schedule-tasks.ts
  const [schedCandidates, setSchedCandidates] = useState<ScheduleInboxCandidate[]>([]);

  async function loadLitInbox() {
    try {
      const list = await invoke<ScheduleDto[]>("list_schedules");
      setLitCandidates(litInboxCandidates(list));
      setSchedCandidates(scheduleInboxCandidates(list));
    } catch {
      /* 下轮重试 */
    }
  }
  // help: 条目屏蔽表（store 镜像 localStorage）：签名一致不生成条目，内容变了自动复现
  const helpDismissed = useAppStore((s) => s.helpDismissed);
  const dismissHelpRequest = useAppStore((s) => s.dismissHelpRequest);
  const dismissInbox = useAppStore((s) => s.dismissInbox);
  const dismissInboxBulk = useAppStore((s) => s.dismissInboxBulk);
  // 人工请求卡片弹层全局挂在 App（HelpRequestDialog）；答过 / 送过后它 bump，这里重拉收件箱数据源
  const helpRefreshTick = useAppStore((s) => s.helpRefreshTick);
  const setHelpPending = useAppStore((s) => s.setHelpPending);
  useEffect(() => {
    setHelpPending(helpPendingByRoot(helpNotDismissed(helpRequests, helpDismissed)));
  }, [helpRequests, helpDismissed, setHelpPending]);
  useEffect(() => {
    if (helpRefreshTick === 0) return;
    invoke<HelpRequestDto[]>("list_help_requests")
      .then(setHelpRequests)
      .catch(() => {
        /* 下轮刷新重试 */
      });
  }, [helpRefreshTick]);
  // 会话清单（启动即加载）：外部 live 会话的收件箱入口
  const sessions = useAppStore((s) => s.sessions);
  // 外部 live 会话（无终端标签可跳）的尾部注意力：后端直查 session_tail_state，
  // 补齐收件箱在终端页未挂载时的盲区；只查 live 且非内部的少量会话（上限 10 条）
  // 收件箱条目只由本页派生（store.inboxItems 唯一写入方），而工作台是默认首页：
  // 开机时 App 会把本页隐藏挂上，这里在工作台可见时也刷新，否则冷启动「待你处理」恒空、
  // 停在工作台时状态也不再更新（2026-10-17 修）
  const workbenchVisible = useAppStore((s) => s.page === "workbench");
  const inboxLive = visible || workbenchVisible;
  const [liveTail, setLiveTail] = useState<Record<string, string>>({});
  const liveSig = sessions
    .filter((s) => s.live && !s.internal)
    .map((s) => `${s.agent}:${s.sessionId}`)
    .join("\n");
  useEffect(() => {
    if (!inboxLive) return;
    const targets = sessions
      .filter((s) => s.live && !s.internal)
      .slice(0, 10);
    let cancelled = false;
    void Promise.all(
      targets.map(async (s) => {
        try {
          const state = await invoke<string>("session_tail_state", {
            agent: s.agent,
            filePath: s.filePath,
          });
          return [`${s.agent}:${s.sessionId}`, state] as const;
        } catch {
          return null;
        }
      }),
    ).then((entries) => {
      if (cancelled) return;
      const map: Record<string, string> = {};
      for (const e of entries) if (e) map[e[0]] = e[1];
      setLiveTail(map);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inboxLive, liveSig]);

  /** 对指定工作区集合跑 drift / settings / health 探测，按 ID 增量合并回 state（不抹掉未探测项目的缓存）。 */
  async function probeWorkspaces(
    targets: WorkspaceDto[],
    liveIds: Set<string> | null,
    isStale: () => boolean,
  ): Promise<string[]> {
    const targetIds = new Set(targets.map((w) => w.id));
    const driftFailures: Record<string, string> = {};
    const driftEntries = await mapWithConcurrency(
      targets,
      WORKSPACE_DRIFT_CONCURRENCY,
      async (workspace) => {
        try {
          return [
            workspace.id,
            await invoke<WorkspaceDriftDto>("workspace_drift", {
              id: workspace.id,
            }),
          ] as const;
        } catch (e) {
          driftFailures[workspace.id] = formatDiagError(e);
          return null;
        }
      },
    );
    if (isStale()) return [];
    setDrift((prev) => {
      const next: Record<string, WorkspaceDriftDto> = {};
      for (const [k, v] of Object.entries(prev)) {
        if ((!liveIds || liveIds.has(k)) && !targetIds.has(k)) next[k] = v;
      }
      for (const e of driftEntries) {
        if (e) next[e[0]] = e[1];
      }
      return next;
    });
    setDriftFailed((prev) => {
      const next: Record<string, string> = {};
      for (const [k, v] of Object.entries(prev)) {
        if ((!liveIds || liveIds.has(k)) && !targetIds.has(k)) next[k] = v;
      }
      return { ...next, ...driftFailures };
    });
    // 活跃工作区所在仓库的 settings（按 repoPath 缓存，不重复拉取）
    const repos = [
      ...new Set(
        targets.filter((w) => w.status === "active").map((w) => w.repoPath),
      ),
    ];
    const settingsFailures: string[] = [];
    const entries = await Promise.all(
      repos.map(async (r) => {
        try {
          return [
            r,
            await invoke<WsSettingsDto>("workspace_settings", {
              repoPath: r,
            }),
          ] as const;
        } catch {
          settingsFailures.push(r);
          return null; // 无 settings.toml 仍允许工作区列表继续展示
        }
      }),
    );
    if (isStale()) return [];
    setSettings((prev) => {
      const next = { ...prev };
      for (const e of entries) {
        // 每次刷新无条件覆盖：settings.toml 新建/修改后回到本页即生效
        if (e) next[e[0]] = e[1];
      }
      return next;
    });
    // 活跃工作区的健康度（每次刷新覆盖，ReadyToMerge 判定随提交/合并变化）；
    // 每个 workspace_health 内部并行 9 路 git，这里限并发防多工作区同时扇出撞文件描述符上限
    const activeIds = targets
      .filter((w) => w.status === "active")
      .map((w) => w.id);
    const activeIdSet = new Set(activeIds);
    const healthFailures: Record<string, string> = {};
    const healthEntries = await mapWithConcurrency(
      activeIds,
      WORKSPACE_HEALTH_CONCURRENCY,
      async (id) => {
        try {
          return [
            id,
            await invoke<WorkspaceHealthDto>("workspace_health", { id }),
          ] as const;
        } catch (e) {
          healthFailures[id] = formatDiagError(e);
          return null;
        }
      },
    );
    if (isStale()) return [];
    setHealth((prev) => {
      const next: Record<string, WorkspaceHealthDto> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (!liveIds || liveIds.has(k)) next[k] = v;
      }
      for (const e of healthEntries) {
        if (e) next[e[0]] = e[1];
      }
      return next;
    });
    setHealthFailed((prev) => {
      const next: Record<string, string> = {};
      for (const [k, v] of Object.entries(prev)) {
        if ((!liveIds || liveIds.has(k)) && !activeIdSet.has(k)) next[k] = v;
      }
      return { ...next, ...healthFailures };
    });
    return settingsFailures;
  }

  async function refresh() {
    const callId = ++refreshCallIdRef.current;
    try {
      // 工作区与项目表并行拉取、同批落 state（2026-11-20 修）：原先先 await list_workspaces
      // 再异步拉 list_projects，导致有工作区的项目先落进 groups（length > 0），首次点击其他无工作区项目时
      // selectProjectReq 被误判为「不存在」直接清空并跳到第一个有工作区的项目
      const [wsResult, projResult] = await Promise.allSettled([
        invoke<WorkspaceDto[]>("list_workspaces"),
        invoke<ProjectDto[]>("list_projects"),
      ]);
      if (callId !== refreshCallIdRef.current) return;
      if (wsResult.status === "rejected") throw wsResult.reason;
      const list = wsResult.value;
      setWorkspaces(list);
      // 项目注册表：失败不阻断工作区列表，分组退化为仅按 repo 归组
      let projList: ProjectDto[] = [];
      if (projResult.status === "fulfilled") {
        projList = projResult.value;
        setProjects(projList);
        useAppStore.getState().setProjectPaths(projList.map((p) => p.path));
        for (const p of projList) {
          if (normalizeWorkMode(p.workMode) === "coding") {
            prefetchCodingOverview(p.path);
          }
        }
      } else {
        toast("项目注册表读取失败，已按工作区列表继续显示", "warning");
      }
      setProjectsLoaded(true);
      setProjectsRefreshSeq((s) => s + 1);
      setRefreshToken((t) => t + 1);
      const req = useAppStore.getState().selectProjectReq;
      const focusRepoPath =
        (req
          ? (projList.find((p) => samePath(p.path, req))?.path ??
              list.find(
                (w) => samePath(w.repoPath, req) || samePath(w.worktreePath, req),
              )?.repoPath ??
              req)
          : null) ??
        selectedRepoPathRef.current ??
        projList[0]?.path ??
        list[0]?.repoPath ??
        null;
      lastProbedRepoRef.current = focusRepoPath;
      const targets = selectWorkspacesForRefresh(
        list,
        focusRepoPath,
        terminalCwdsRef.current,
        IS_WINDOWS,
      );
      const settingsFailures = await probeWorkspaces(
        targets,
        new Set(list.map((w) => w.id)),
        () => callId !== refreshCallIdRef.current,
      );
      if (callId !== refreshCallIdRef.current) return;
      // 产物待核验：与健康度同频次（页可见刷新/事件驱动），失败静默（下轮重试）
      invoke<PendingArtifactDto[]>("pending_artifact_checks")
        .then(setArtifactReady)
        .catch(() => toast("产物核验状态未检测到，刷新后可重试", "warning"));
      // agent 人工请求（.ccode/help-wanted.md）：同频次拉取，失败静默（下轮重试）
      invoke<HelpRequestDto[]>("list_help_requests")
        .then(setHelpRequests)
        .catch(() => toast("人工请求未检测到，刷新后可重试", "warning"));
      // 文献雷达新命中（收件箱「文献」胶囊）：同频次拉取，失败静默（下轮重试）
      void loadLitInbox();
      setError(
        settingsFailures.length > 0
          ? `部分工作区设置加载失败：${settingsFailures
              .map(pathBaseName)
              .join("、")}。请刷新后重试。`
          : null,
      );
    } catch (e) {
      setError(String(e));
      if (callId === refreshCallIdRef.current) {
        setProjectsLoaded(true);
        setProjectsRefreshSeq((s) => s + 1);
      }
    }
  }

  /** run 脚本：开 shell 标签并立即执行命令；wsId 用于 nonconcurrent 互斥 */
  async function runScript(ws: WorkspaceDto, script: RunScriptDto) {
    try {
      const pairs = await invoke<[string, string][]>("workspace_env_for", {
        worktreePath: ws.worktreePath,
      });
      setPendingTerminal({
        cwd: ws.worktreePath,
        extraEnv: Object.fromEntries(pairs),
        title: `run: ${script.name}`,
        prefillCommand: script.command,
        shellOnly: true,
        wsId: ws.id,
      });
      setPage("terminal");
    } catch (e) {
      setError(`无法启动脚本「${script.name}」：${String(e)}`);
    }
  }

  useEffect(() => {
    if (!inboxLive) return;
    void refresh();
  }, [inboxLive]);

  // 侧栏项目树的管理动作（重命名/移除/清除痕迹/删除）后自增的代数：重拉本页全部数据。
  // 初值直接记档不触发（挂载时 visible 效应已刷过一次，避免双拉）
  const projectsVersion = useAppStore((s) => s.projectsVersion);
  const lastVersionRef = useRef<number | null>(null);
  useEffect(() => {
    if (lastVersionRef.current === null) {
      lastVersionRef.current = projectsVersion;
      return;
    }
    if (lastVersionRef.current === projectsVersion) return;
    lastVersionRef.current = projectsVersion;
    void refresh();
  }, [projectsVersion]);
  // 侧栏「＋ 添加项目」的一次性请求：完整注册流程（选目录→命名→模板）在本页，消费后清空
  const addProjectOpenReq = useAppStore((s) => s.addProjectOpenReq);
  useEffect(() => {
    if (!addProjectOpenReq) return;
    useAppStore.getState().setAddProjectOpenReq(null);
    void onAddProject();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addProjectOpenReq]);
  const [newProjectPreset, setNewProjectPreset] = useState<{
    workMode?: TeamChoice;
    skipTemplate?: boolean;
    teamId?: string | null;
    submissionMode?: "initial" | "revision";
    submissionRound?: number;
  } | null>(null);
  // 「新建项目…」的一次性请求：打开新建弹窗（不弹系统选目录窗）
  const newProjectOpenReq = useAppStore((s) => s.newProjectOpenReq);
  useEffect(() => {
    if (!newProjectOpenReq) return;
    useAppStore.getState().setNewProjectOpenReq(null);
    newProjectReturnRef.current = newProjectOpenReq.returnTabId ?? null;
    setNewProjectPreset(
      newProjectOpenReq.workMode || newProjectOpenReq.skipTemplate
        ? {
            workMode: newProjectOpenReq.workMode,
            skipTemplate: newProjectOpenReq.skipTemplate,
            teamId: newProjectOpenReq.teamId ?? null,
            submissionMode: newProjectOpenReq.submissionMode,
            submissionRound: newProjectOpenReq.submissionRound,
          }
        : null,
    );
    setCreatingProject(true);
  }, [newProjectOpenReq]);
  // 从聊天 / 终端标签发起的新建：建好就回那个标签（用户：新建完要回到原来的聊天框）
  const newProjectReturnRef = useRef<string | null>(null);

  // 「agent 已跑完」跃迁触发一次 refresh（v3.97）：步骤状态只从 git 派生，agent 干完若已提交，
  // 不重拉 health 就永远停在「进行中」。terminalRunInputs 是 TerminalPage 镜像进 store 的既有信号，
  // 这里只认「上次非 done → 本次 done」的跃迁（按 cwd 记已触发，回落后再 done 可再触发），不轮询。
  const doneSeenRef = useRef<Record<string, boolean>>({});
  useEffect(() => {
    if (!inboxLive) return;
    let hit = false;
    for (const input of terminalRunInputs) {
      const cwd = input.cwd;
      const isDone = input.attention === "done";
      if (isDone && !doneSeenRef.current[cwd]) hit = true;
      doneSeenRef.current[cwd] = isDone;
    }
    if (hit) void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inboxLive, terminalRunInputs]);

  // 人工请求不等本页或工作台可见（2026-11-05 用户问「接上了吗」）：AI 写 .ccode/help-wanted.md 时人多半正看着聊天页，
  // 原先只在本页 / 工作台可见时才重拉，标题栏收件箱、聊天里的「等你回答」都要等切页才出现。
  // 任一对话的注意力一变就重拉；有 AI 在干活时每 20 秒轻量重拉（只读各工作副本的那一个文件），内容没变不触发重渲
  const helpAttentionSig = terminalRunInputs.map((i) => `${i.cwd}:${i.attention ?? ""}`).join("\n");
  const helpAnyWorking = terminalRunInputs.some((i) => i.running && i.attention === "working");
  useEffect(() => {
    let cancelled = false;
    const pull = () =>
      invoke<HelpRequestDto[]>("list_help_requests")
        .then((next) => {
          if (cancelled) return;
          setHelpRequests((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
        })
        .catch(() => {
          /* 下次再拉 */
        });
    void pull();
    const timer = helpAnyWorking ? window.setInterval(() => void pull(), 20_000) : null;
    return () => {
      cancelled = true;
      if (timer !== null) window.clearInterval(timer);
    };
  }, [helpAttentionSig, helpAnyWorking]);

  // 定时巡检跑完：重拉 schedules 刷新收件箱「文献」胶囊（ScheduleSection 同款监听模式；
  // 全局 OS 通知在 App.tsx 另行监听，这里只管收件箱条目）
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    const reloadLit = () => {
      void loadLitInbox();
    };
    listen<SchedulerRunDonePayload>("scheduler-run-done", reloadLit)
      .then((u) => (unlisten = u))
      .catch(() => toast("定时任务完成事件监听失败，收件箱可能不会自动刷新", "warning"));
    let unlistenAdopt: (() => void) | undefined;
    listen("watch-run-adopted", reloadLit)
      .then((u) => (unlistenAdopt = u))
      .catch(() => {});
    return () => {
      unlisten?.();
      unlistenAdopt?.();
    };
  }, []);

  const [archivingSaved, setArchivingSaved] = useState(false);
  const [archiveNotice, setArchiveNotice] = useState<{
    repoPath: string;
    tone: "ok" | "warn" | "err";
    text: string;
  } | null>(null);

  function pendingHelpCountFor(worktreePath: string): number {
    const activeReqs = helpNotDismissed(helpRequests, helpDismissed);
    const byRoot = helpPendingByRoot(activeReqs);
    for (const [root, count] of Object.entries(byRoot)) {
      if (samePath(root, worktreePath)) return count;
    }
    return 0;
  }

  /** 对已保存进项目的单个工作区直接做无损归档（收起临时副本目录，保留主仓成果与分支）。 */
  async function onArchiveSavedWorkspace(ws: WorkspaceDto, displayName?: string) {
    if (archivingSaved) return;
    const label = displayName || ws.name;
    const openHelp = pendingHelpCountFor(ws.worktreePath);
    const helpWarn =
      openHelp > 0
        ? `\n\n注意：该副本里还有 ${openHelp} 条未回答的人工请求，收起后收件箱将不再列出。`
        : "";
    if (
      !(await confirmDialog(
        `收起「${label}」的临时工作副本以释放空间？\n\n• 仅移除临时工作副本目录，减少磁盘占用与后台检查\n• 已保存进项目的成果与历史分支全部保留，以后要返工随时可恢复${helpWarn}`,
      ))
    ) {
      return;
    }
    setArchivingSaved(true);
    setArchiveNotice(null);
    try {
      await invoke("archive_workspace", { id: ws.id });
      const msg = `已收起「${label}」的临时工作副本，项目里的成果与历史均完整保留`;
      setNotice(msg);
      setError(null);
      toast(msg, "success");
      await refresh();
    } catch (e) {
      const msg = `暂无法收起「${label}」：${String(e)}`;
      setError(msg);
      setArchiveNotice({ repoPath: ws.repoPath, tone: "err", text: msg });
      toast(msg, "error");
    } finally {
      setArchivingSaved(false);
    }
  }

  /** 完结项目一键收起所有已保存步骤的临时工作副本（逐个走后端无损归档守卫，有未提交或运行中任务的自动跳过并说明）。 */
  async function onArchiveSavedWorkspaces(
    targets: { ws: WorkspaceDto; label: string }[],
  ) {
    if (archivingSaved || targets.length === 0) return;
    const repoPath = targets[0].ws.repoPath;
    const openHelp = targets.reduce(
      (sum, t) => sum + pendingHelpCountFor(t.ws.worktreePath),
      0,
    );
    const helpWarn =
      openHelp > 0
        ? `\n\n注意：这些副本里还有 ${openHelp} 条未回答的人工请求，收起后收件箱将不再列出。`
        : "";
    if (
      !(await confirmDialog(
        `收起本项目的 ${targets.length} 个已保存步骤临时工作副本？\n\n• 仅移除临时工作副本目录，释放磁盘空间并减少后台检查\n• 项目主文件夹里的成稿、文献、笔记与历史记录全部保留\n• 以后要返工任一步骤时，点「恢复副本」随时可恢复${helpWarn}`,
      ))
    ) {
      return;
    }
    setArchivingSaved(true);
    setArchiveNotice(null);
    try {
      const done: string[] = [];
      const failed: string[] = [];
      for (const target of targets) {
        try {
          await invoke("archive_workspace", { id: target.ws.id });
          done.push(target.label);
        } catch (e) {
          failed.push(`${target.label}（${String(e)}）`);
        }
      }
      if (done.length > 0 && failed.length === 0) {
        const msg = `已收起 ${done.length} 个临时工作副本，项目成稿与历史记录均完整保留`;
        setNotice(msg);
        setError(null);
        setArchiveNotice({ repoPath, tone: "ok", text: msg });
        toast(msg, "success");
      } else if (done.length > 0) {
        const msg = `已收起 ${done.length} 个临时工作副本；另有 ${failed.length} 个未收起（已保留不动）：${failed.join("；")}`;
        setNotice(`已收起 ${done.length} 个临时工作副本；另有 ${failed.length} 个已保留不动`);
        setError(`以下副本暂未收起：${failed.join("；")}`);
        setArchiveNotice({ repoPath, tone: "warn", text: msg });
        toast(`已收起 ${done.length} 个，另有 ${failed.length} 个未收起，详见完结文件栏提示`, "warning");
      } else if (failed.length > 0) {
        const msg = `暂无法收起临时副本：${failed.join("；")}`;
        setError(msg);
        setArchiveNotice({ repoPath, tone: "err", text: msg });
        toast(msg, "error");
      }
      await refresh();
    } finally {
      setArchivingSaved(false);
    }
  }

  async function onRestore(ws: WorkspaceDto) {
    try {
      await invoke("restore_workspace", { id: ws.id });
      await refresh();
    } catch (e) {
      setError(String(e));
    }
  }

  async function onDelete(ws: WorkspaceDto) {
    if (
      !(await confirmDialog(
        `将删除 worktree、分支 ${ws.branch} 和元数据，不可恢复。继续？`,
        { danger: true },
      ))
    )
      return;
    try {
      await invoke("delete_workspace", { id: ws.id });
      // 清掉指向该工作区的「已创建」横幅，避免删除后残留
      setCreated((c) => (c?.id === ws.id ? null : c));
      await refresh();
    } catch (e) {
      setError(String(e));
    }
  }

  async function onRepairRemount(ws: WorkspaceDto) {
    try {
      await invoke<WorkspaceDto>("workspace_repair_remount", { id: ws.id });
      await refresh();
      setError(null);
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function onRelocate(ws: WorkspaceDto) {
    const selected = await open({ directory: true, multiple: false });
    if (!selected || Array.isArray(selected)) return;
    try {
      await invoke<WorkspaceDto>("workspace_relocate_repo", {
        id: ws.id,
        newRepoPath: selected,
      });
      await refresh();
      setError(null);
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function onMarkArchived(ws: WorkspaceDto) {
    if (!(await confirmDialog("仅把 Mesa 记录标记为已归档，不删除分支。继续？")))
      return;
    try {
      await invoke("workspace_mark_archived", { id: ws.id });
      await refresh();
      setError(null);
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function onCleanRecord(ws: WorkspaceDto) {
    if (
      !(await confirmDialog(
        `从 Mesa 里移除「${ws.name}」？\n\n只去掉记录，磁盘上的文件夹和分支都不动。`,
      ))
    )
      return;
    try {
      await invoke("workspace_clean_record", { id: ws.id });
      setCreated((current) => (current?.id === ws.id ? null : current));
      await refresh();
      setError(null);
    } catch (reason) {
      setError(String(reason));
    }
  }

  const active = workspaces.filter(
    (workspace) => workspace.status === "active",
  );
  // 分组 = 注册项目（last_opened 降序）∪ 未注册的工作区 repo 组；注册项目没有工作区也显示
  const repoPaths = [...new Set(workspaces.map((w) => w.repoPath))];
  const groups: {
    key: string;
    project: ProjectDto | null;
    repoPath: string;
    repoName: string;
    list: WorkspaceDto[];
  }[] = [
    ...projects.map((project) => ({
      key: `p:${project.path}`,
      project,
      repoPath: project.path,
      repoName: project.name,
      list: workspaces.filter(
        (w) =>
          (project.id && w.projectId === project.id) ||
          samePath(w.repoPath, project.path),
      ),
    })),
    ...repoPaths
      .filter((rp) => !projects.some((p) => samePath(p.path, rp)))
      .map((repoPath) => ({
        key: `r:${repoPath}`,
        project: null,
        repoPath,
        repoName: workspaces.find((w) => w.repoPath === repoPath)!.repoName,
        list: workspaces.filter((w) => w.repoPath === repoPath),
      })),
  ];
  const selectedGroup =
    (selectProjectReq
      ? groups.find(
          (gr) =>
            samePath(gr.repoPath, selectProjectReq) ||
            gr.list.some((w) => samePath(w.worktreePath, selectProjectReq)),
        )
      : undefined) ??
    groups.find((group) => group.key === selectedGroupKey) ??
    (selectedGroupKey
      ? groups.find((group) => samePath(group.repoPath, selectedGroupKey.replace(/^[pr]:/, "")))
      : undefined) ??
    groups[0] ??
    null;
  const selectedProjectPath = selectedGroup?.project?.path ?? null;
  const selectedRepoPath = selectedGroup?.repoPath ?? null;
  selectedRepoPathRef.current = selectedRepoPath;
  terminalCwdsRef.current = terminalRunInputs.map((i) => i.cwd);
  // 切到另一个项目时按需补探该项目的工作区（此前常规刷新跳过了未选中老项目的已保存工作区）
  useEffect(() => {
    if (!inboxLive || !selectedRepoPath) return;
    if (
      lastProbedRepoRef.current &&
      samePath(lastProbedRepoRef.current, selectedRepoPath)
    ) {
      return;
    }
    const repoWorkspaces = workspaces.filter((w) =>
      samePath(w.repoPath, selectedRepoPath),
    );
    if (repoWorkspaces.length === 0) return;
    lastProbedRepoRef.current = selectedRepoPath;
    const probeId = ++repoProbeCallIdRef.current;
    const refreshIdAtStart = refreshCallIdRef.current;
    void probeWorkspaces(
      repoWorkspaces,
      null,
      () =>
        probeId !== repoProbeCallIdRef.current ||
        refreshIdAtStart !== refreshCallIdRef.current,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inboxLive, selectedRepoPath, workspaces]);
  const assistantOn = !!selectedProjectPath && !!assistantPath && samePath(assistantPath, selectedProjectPath);
  const projectKinds = useAppStore((s) => s.projectKinds);
  const projectSurfaceReq = useAppStore((s) => s.projectSurfaceReq);
  const setProjectSurfaceReq = useAppStore((s) => s.setProjectSurfaceReq);
  const selectedProjectKey = selectedProjectPath ? pathKey(selectedProjectPath, IS_WINDOWS) : "";
  // 按项目路径缓存步骤数，切回已看过的项目群或从侧栏刚进来（projectKinds 已判为 "group"）首帧即知是否有项目群，
  // 避免先按 0 步渲染成「目标」页再异步跳变成「项目群」（2026-12-05 用户反馈）
  const [stepCountByPath, setStepCountByPath] = useState<Record<string, number>>({});
  useEffect(() => {
    if (!selectedProjectPath || !selectedGroup?.project) return;
    const key = pathKey(selectedProjectPath, IS_WINDOWS);
    let cancelled = false;
    invoke<ProjectConfigReadDto>("read_project_config", { path: selectedProjectPath })
      .then((read) => {
        if (cancelled) return;
        const count = read.config.steps?.length ?? 0;
        setStepCountByPath((prev) => (prev[key] === count ? prev : { ...prev, [key]: count }));
      })
      .catch(() => {
        if (cancelled) return;
        setStepCountByPath((prev) => (prev[key] === 0 ? prev : { ...prev, [key]: 0 }));
      });
    return () => {
      cancelled = true;
    };
  }, [selectedProjectPath, selectedGroup?.project, refreshToken]);
  const selectedStepCount =
    selectedProjectKey && selectedProjectKey in stepCountByPath
      ? stepCountByPath[selectedProjectKey]
      : selectedProjectKey && projectKinds[selectedProjectKey] === "pipeline"
        ? 1
        : 0;
  const selectedHasGroup = hasPipelineGroup(
    selectedGroup?.project?.workMode,
    selectedStepCount,
  );
  const selectedSurfaceTab: ProjectSurfaceTab =
    selectedProjectPath && selectedGroup?.project
      ? (() => {
          const tabs = projectSurfaceTabsForMode(
            selectedGroup.project.workMode,
            selectedHasGroup,
          );
          // 侧栏点「项目群」等一次性跳转请求在渲染期立即生效，不等 layoutEffect，杜绝先闪一帧旧页签再跳变
          const requested =
            projectSurfaceReq && tabs.includes(projectSurfaceReq) ? projectSurfaceReq : null;
          const stored =
            requested ??
            projectSurfaceTabs[selectedProjectPath] ??
            readProjectSurfaceTab(
              selectedProjectPath,
              undefined,
              selectedGroup.project.workMode,
              selectedHasGroup,
            );
          return tabs.includes(stored)
            ? stored
            : defaultProjectSurfaceTab(selectedGroup.project.workMode, selectedHasGroup);
        })()
      : DEFAULT_PROJECT_SURFACE_TAB;
  const selectedWorkMode = selectedGroup?.project
    ? normalizeWorkMode(selectedGroup.project.workMode)
    : null;
  // 对话文件夹（没请专家团）没有项目页（附录 B）：被选中时只给一张兜底卡
  const selectedIsChatFolder = Boolean(
    selectedGroup?.project && projectKinds[pathKey(selectedGroup.project.path, IS_WINDOWS)] === "chat",
  );
  // 办公团与记过目标的无流程科研：「目标」页签是目标条 + 项目对话 + 概况（design-team-project-shell.md §4.1），原页面收进「全部」
  const selectedGoalsTeam = Boolean(
    selectedGroup?.project &&
      !selectedIsChatFolder &&
      !selectedHasGroup &&
      (selectedWorkMode === "office" || selectedWorkMode === "research"),
  );
  // 编程团：「编程」页签是车道条 + 项目对话 + 概况（同 §4.1），原编程页收进「全部」
  const selectedCodingTeam = Boolean(
    selectedGroup?.project && !selectedIsChatFolder && selectedWorkMode === "coding",
  );
  // 「目标」「编程」页签中间嵌着项目助手（三种团同一种页面）
  const teamPageOnTasks = (selectedGoalsTeam || selectedCodingTeam) && selectedSurfaceTab === "tasks";
  useEffect(() => {
    // 切进「项目群」或目标页 / 编程页（中间嵌着项目助手）时收起浮层项目助手抽屉，避免两份项目助手并排（拍板第 67 条）
    if (visible && (selectedSurfaceTab === "group" || teamPageOnTasks) && assistantOn) {
      closeAssistant();
    }
  }, [visible, selectedSurfaceTab, teamPageOnTasks, assistantOn, closeAssistant]);
  const [identityChrome, setIdentityChrome] = useState<{
    action: ProjectChromeAction;
    token: number;
  } | null>(null);
  const [nonResearchSettingsOpen, setNonResearchSettingsOpen] = useState(false);
  const [researchOverlayOnOtherTab, setResearchOverlayOnOtherTab] = useState(false);
  useEffect(() => {
    setIdentityChrome(null);
    setNonResearchSettingsOpen(false);
    setResearchOverlayOnOtherTab(false);
  }, [selectedGroupKey]);
  useEffect(() => {
    if (visible) return;
    setIdentityChrome(null);
    setNonResearchSettingsOpen(false);
    setResearchOverlayOnOtherTab(false);
  }, [visible]);
  function requestIdentityChrome(action: ProjectChromeAction) {
    if (action !== "rename" && action !== "topic" && selectedSurfaceTab !== "tasks") {
      if (selectedWorkMode === "research") {
        setResearchOverlayOnOtherTab(true);
      } else if (action === "settings") {
        setNonResearchSettingsOpen(true);
        return;
      }
    }
    setIdentityChrome({ action, token: Date.now() });
  }
  function consumeIdentityChrome() {
    setIdentityChrome(null);
  }
  const filePreviewReq = useAppStore((s) => s.filePreviewReq);
  const setFilePreviewReq = useAppStore((s) => s.setFilePreviewReq);
  // 一次性跳转请求用 layout effect 在绘制前消费（2026-11-05 用户：从别的页切到定时任务会一闪别的画面）：
  // 切页与请求同一批写进 store，普通 effect 在首帧绘制之后才换项目 / 页签，旧画面先露一帧
  useLayoutEffect(() => {
    if (!projectSurfaceReq || !selectedProjectPath) return;
    try {
      localStorage.setItem(
        projectSurfaceStorageKey(selectedProjectPath),
        projectSurfaceReq,
      );
    } catch {
      /* 存储不可用只影响本次页签 */
    }
    setProjectSurfaceTabs((current) => ({
      ...current,
      [selectedProjectPath]: projectSurfaceReq,
    }));
    setProjectSurfaceReq(null);
  }, [projectSurfaceReq, selectedProjectPath, setProjectSurfaceReq]);
  function selectProjectSurface(tab: ProjectSurfaceTab) {
    if (!selectedProjectPath) return;
    try {
      localStorage.setItem(projectSurfaceStorageKey(selectedProjectPath), tab);
    } catch {
      /* 隐私模式或存储不可用时仍保持本次页面状态 */
    }
    setProjectSurfaceTabs((current) => ({
      ...current,
      [selectedProjectPath]: tab,
    }));
  }
  useEffect(() => {
    if (!filePreviewReq || !selectedProjectPath) return;
    if (!samePath(filePreviewReq.projectRoot, selectedProjectPath)) return;
    selectProjectSurface("files");
  }, [filePreviewReq, selectedProjectPath]);
  // 顶栏上下文镜像（v3.88）：本页是唯一写入方，顶栏跨页只读消费，不新增任何请求
  const setContextLabel = useAppStore((s) => s.setContextLabel);
  const contextProject = selectedGroup
    ? (selectedGroup.project?.name ?? pathBaseName(selectedGroup.repoPath))
    : null;
  const contextProjectPath = selectedGroup
    ? (selectedGroup.project?.path ?? selectedGroup.repoPath)
    : null;
  useEffect(() => {
    setContextLabel(
      contextProject
        ? {
            project: contextProject,
            projectPath: contextProjectPath,
            step: null,
            hasPipelineGroup: selectedHasGroup,
            embeddedAssistantTab: selectedHasGroup ? "group" : selectedGoalsTeam || selectedCodingTeam ? "tasks" : null,
          }
        : null,
    );
  }, [contextProject, contextProjectPath, selectedHasGroup, selectedGoalsTeam, selectedCodingTeam, setContextLabel]);
  const groupKeySignature = groups.map((group) => group.key).join("\n");
  useEffect(() => {
    if (groups.length === 0) {
      if (selectedGroupKey !== null) setSelectedGroupKey(null);
      return;
    }
    // 正在等一次性切项目请求落地时，不先回落成 groups[0]
    if (selectProjectReq) return;
    if (!groups.some((group) => group.key === selectedGroupKey)) {
      // 选中的分组换了键（启动时工作区先到、项目表后到：先选上的 r:<路径> 变成 p:<路径>）：按同一路径接上，
      // 找不到才退回第一个。原先直接退回第一个（最近打开的项目），点 HER 催化综述跳到了刚建的聊天层测试（2026-11-09 用户）
      const prevPath = selectedGroupKey?.replace(/^[pr]:/, "") ?? null;
      const same = prevPath ? groups.find((group) => samePath(group.repoPath, prevPath)) : undefined;
      setSelectedGroupKey((same ?? groups[0]).key);
    }
  }, [groupKeySignature, selectedGroupKey, selectProjectReq]);
  // 切项目（含分组表重算后的被动切换）时收起所有产物清单
  const shownGroupKey = selectedGroup?.key ?? null;
  useEffect(() => {
    setArtifactsOpen(new Set());
    setArtifactRefreshNonce({});
    setArtifactMeta({});
  }, [shownGroupKey]);

  function toggleArtifacts(wsId: string) {
    setArtifactsOpen((prev) => {
      const next = new Set(prev);
      if (next.has(wsId)) next.delete(wsId);
      else next.add(wsId);
      return next;
    });
  }
  const actionBtn = inlineActionClass;
  // hover 才现的低频操作：键盘 Tab 聚焦（focus-visible）同样显示，保持可达
  const hoverReveal = hoverRevealClass;
  // 行内唯一实心主动作：普通评审 cta 实心；冲突场景 warn 色实心
  const reviewCta =
    "inline-flex h-7 items-center justify-center rounded-md border border-cta-bd bg-cta px-2 text-xs text-cta-text hover:brightness-110";
  const reviewWarn =
    "inline-flex h-7 items-center justify-center rounded-md border border-warn-text/40 bg-warn px-2 text-xs text-warn-text hover:brightness-110";

  function openReview(
    workspace: WorkspaceDto,
    action?: "pr" | "archive" | "resolve-conflict",
  ) {
    setWorkspaceReviewRequest({
      worktreePath: workspace.worktreePath,
      runId: runIdForPath(terminalRunInputs, workspace.worktreePath, IS_WINDOWS),
      action,
      requestId: crypto.randomUUID(),
    });
    setPage("terminal");
  }

  // 「待你处理」首页聚合（v3.39）：打开应用第一眼看到要拍板的事——
  // 工作区冲突/可合并（health 随页加载）+ 终端标签待确认（store 镜像，跨页可读）。
  // 排序：冲突 > 待确认 > 可合并；为空时整个区块不渲染（零噪音）。
  // 「已回复」不进收件箱——回合结束每轮都发生、不阻塞决策（同口径：标签/项目区/通知均不打点）。
  const runItems = buildRunOverview(terminalRunInputs).items;

  // 收件箱条目为可序列化数据（action 描述而非闭包）：镜像进 store 供 App 标题栏收件箱共用，
  // 点击统一走 store.ts 的 runInboxAction 派发
  const depItem = depInboxItem(depCheck);
  const inboxItems = [
    ...active
      .filter((w) => health[w.id]?.conflict)
      .map((w) => ({
        key: `conflict:${w.id}`,
        dot: "bg-warn-text",
        // 基准已前进：继续按旧两侧选边是在解过期冲突，必须先重新同步
        text: health[w.id]?.staleBase
          ? inboxTaskLine(w.name, "需重新同步")
          : inboxTaskLine(w.name, "有冲突"),
        actionLabel: health[w.id]?.staleBase ? "重新同步" : "解决冲突",
        action: {
          type: "review" as const,
          worktreePath: w.worktreePath,
          runId: runIdForPath(terminalRunInputs, w.worktreePath, IS_WINDOWS),
          intent: "resolve-conflict" as const,
        },
      })),
    ...runItems
      .filter((it) => it.attention === "confirm")
      .map((it) => ({
        key: `confirm:${it.runId ?? it.tabId}`,
        dot: "bg-warn-text",
        text: inboxTaskLine(
          inboxTaskLabel({ title: it.title, cwdLabel: it.cwdLabel }),
          "待确认",
        ),
        actionLabel: "去处理",
        action: it.runId
          ? { type: "run" as const, runId: it.runId }
          : { type: "run" as const, tabId: it.tabId },
      })),
    // 外部运行（无终端标签）的会话：后端直查尾部状态，待确认时进收件箱
    ...sessions
      .filter(
        (s) =>
          s.live &&
          !s.internal &&
          liveTail[`${s.agent}:${s.sessionId}`] === "confirm",
      )
      .map((s) => ({
        key: `live:${s.agent}:${s.sessionId}`,
        dot: "bg-warn-text",
        text: inboxTaskLine(
          inboxTaskLabel({
            title: s.customTitle ?? s.title,
            cwdLabel: pathBaseName(s.projectPath),
          }),
          "待确认",
        ),
        actionLabel: "去查看",
        action: {
          type: "session" as const,
          agent: s.agent,
          sessionId: s.sessionId,
        },
      })),
    // 文献雷达新命中（lit:<scheduleId>:<lastRunAt>；24h 窗口与 newEntries 判定在
    // lit-watch.ts 的 litInboxCandidates）：一次推送只出一条（2026-10-15 拍板，
    // 不再按篇展开——逐篇的加积累/开读在雷达卡里由人发起，收件箱只报数和带路）。
    // 点击经 selectProjectReq 跳该项目详情并聚焦雷达卡。
    // 已删项目的定时任务可能还在 schedules.json，不能拿文件夹名继续提示。
    ...litInboxForRegisteredProjects(
      litCandidates,
      projects.map((p) => p.path),
      IS_WINDOWS,
    ).map((c): InboxItem => {
      const projectName =
        projects.find((p) => samePath(p.path, c.projectRoot))?.name ??
        pathBaseName(c.projectRoot);
      if (c.isolationPath && !c.adopted) {
        return {
          key: `lit:${c.scheduleId}:${c.at}`,
          dot: "bg-ok-text",
          text: inboxTaskLine(projectName, `有${c.count}条新命中待评审`),
          actionLabel: "去评审",
          action: {
            type: "review" as const,
            worktreePath: c.isolationPath,
            runId: c.runId ?? null,
          },
        };
      }
      return {
        key: `lit:${c.scheduleId}:${c.at}`,
        dot: "bg-ok-text",
        text: inboxTaskLine(projectName, `有${c.count}条新命中`),
        actionLabel: "去看看",
        action: { type: "litWatch" as const, projectRoot: c.projectRoot },
      };
    }),
    // 定时任务：其他巡检有新产物待评审（去评审）、任务被自动暂停（去项目定时任务页看原因）。
    // 已删项目的任务不出（与文献条目同口径）
    ...schedCandidates
      .filter((c) => projects.some((p) => samePath(p.path, c.projectRoot)))
      .map((c): InboxItem => {
        const projectName =
          projects.find((p) => samePath(p.path, c.projectRoot))?.name ??
          pathBaseName(c.projectRoot);
        if (c.kind === "stalled") {
          // 卡住检测（2026-11-02）：输出、隔离副本、会话文件都没动静；只提示，停不停由人定
          return {
            key: `sched:stalled:${c.scheduleId}`,
            dot: "bg-warn-text",
            text: inboxTaskLine(projectName, `「${c.scheduleName}」可能卡住了：${c.count} 分钟没有动静`),
            actionLabel: "去看看",
            action: { type: "schedules" as const, projectRoot: c.projectRoot },
          };
        }
        if (c.kind === "paused") {
          return {
            key: `sched:paused:${c.scheduleId}`,
            dot: "bg-warn-text",
            text: inboxTaskLine(projectName, `「${c.scheduleName}」已自动暂停`),
            actionLabel: "去看看",
            action: { type: "schedules" as const, projectRoot: c.projectRoot },
          };
        }
        return {
          key: `sched:review:${c.scheduleId}:${c.runId ?? ""}`,
          dot: "bg-ok-text",
          text: inboxTaskLine(
            projectName,
            `「${c.scheduleName}」有新产物待评审${c.count ? `（评审完另有 ${c.count} 批事件接着处理）` : ""}`,
          ),
          actionLabel: "去评审",
          action: {
            type: "review" as const,
            worktreePath: c.isolationPath ?? "",
            runId: c.runId ?? null,
          },
        };
      }),
    ...active
      .filter((w) =>
        workspaceReviewInboxEligible({
          readyToMerge: health[w.id]?.readyToMerge,
          conflict: health[w.id]?.conflict,
          agentBusy: workspaceAgentBusy(
            w.worktreePath,
            terminalRunInputs,
            IS_WINDOWS,
          ),
        }),
      )
      .map((w) => ({
        key: `ready:${w.id}`,
        dot: "bg-ok-text",
        text: inboxTaskLine(w.name, "待评审"),
        actionLabel: "去评审",
        action: {
          type: "review" as const,
          worktreePath: w.worktreePath,
          runId: runIdForPath(terminalRunInputs, w.worktreePath, IS_WINDOWS),
        },
      })),
    // 产物待核验：预期产物已全部产出但尚无提交（可合并/冲突已覆盖的情形不重复报）——
    // 产物多为 gitignore 的文件（*.pdf 等），git 状态永远看不见，不提醒就是黑洞
    ...artifactReady
      .filter((a) => {
        const h = health[a.workspaceId];
        return !h?.readyToMerge && !h?.conflict;
      })
      .map((a) => ({
        key: `artifacts:${a.workspaceId}`,
        dot: "bg-ok-text",
        text: inboxTaskLine(a.workspaceName, "待核验"),
        actionLabel: "去核验",
        action: { type: "artifacts" as const, workspaceId: a.workspaceId },
      })),
    // agent 人工请求（.ccode/help-wanted.md）：插在可合并/待核验之后；
    // dismiss 后签名一致不生成，文件内容变了（签名不同）自动复现
    // 没答的、或答了还没交给 Agent 的才算；全部送出后条目消失
    ...helpRequests
      .flatMap((h) => {
        const line = helpInboxLine(h);
        return line ? [{ h, line }] : [];
      })
      .filter(
        ({ h }) => !isHelpDismissed(helpDismissed, h.root, helpItemsSignature(h.items)),
      )
      .map(({ h, line }) => ({
        key: `help:${h.root}`,
        dot: "bg-warn-text",
        text: inboxTaskLine(h.workspaceName ?? "主仓", line),
        actionLabel: "去回答",
        dismissSignature: helpItemsSignature(h.items),
        action: { type: "help" as const, projectRoot: h.root },
      })),
    ...Object.values(skillAdaptJobs)
      .filter((job) => job.status !== "running" && !job.opened)
      .map((job) => ({
        key: `skill:${job.skillId}`,
        dot: job.status === "ready" ? "bg-ok-text" : "bg-warn-text",
        text: inboxTaskLine(
          job.skillName,
          job.status === "ready" ? "适配稿已生成" : "适配稿生成失败",
        ),
        actionLabel: "去查看",
        action: { type: "skillAdapt" as const, skillId: job.skillId },
      })),
    // profile 验证失败：agent 起不来 = 停工；只镜像用户触发的验证结果，不新增后台轮询
    ...Object.entries(profileIssues)
      .filter(([id]) => profiles.some((p) => p.id === id))
      .map(([id, issue]) => ({
        key: `profile:${id}`,
        dot: "bg-warn-text",
        text: `配置「${issue.name}」验证失败：${issue.reason}`,
        actionLabel: "去修复",
        action: { type: "profiles" as const },
      })),
    // 缺 git 的常驻提醒（node 缺失不进收件箱——它只是 npm 渠道依赖，装 CLI 时才提示）：
    // 装好后 depCheck 刷新为 ok，条目自动消失；dismiss 走现成签名机制
    ...(depItem
      ? [
          {
            key: depItem.key,
            dot: "bg-warn-text",
            text: depItem.text,
            actionLabel: "去处理",
            action: { type: "settings" as const, section: "diag" },
          },
        ]
      : []),
  ] as InboxItem[];

  // 收件箱条目镜像进 store（App 开机即隐藏挂载本页、此后常驻；签名变更才写，防每 render 抖动订阅方）
  const inboxSig = inboxItems.map((it) => `${it.key}=${it.text}`).join("|");
  useEffect(() => {
    setInboxItems(filterDismissed(inboxItems, useAppStore.getState().inboxDismissed));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inboxSig, setInboxItems]);

  // 收件箱「去核验」一次性请求：选中该工作区所属项目并展开其任务行的产物清单；
  // v3.97 补强——原实现只改选中态，已选中/已展开时毫无视觉反馈（用户实测「点了没反应」）：
  // ① 聚焦切到该工作区所属步骤（否则聚焦过滤会把目标行藏掉）② 行滚动进视野 + 短暂高亮
  const [focusStepReq, setFocusStepReq] = useState<{
    wsName?: string;
    stepIndex?: number;
    token: number;
  } | null>(null);
  const [flashWsId, setFlashWsId] = useState<string | null>(null);
  useEffect(() => {
    if (!artifactCheckReq) return;
    const g = groups.find((gr) =>
      gr.list.some((w) => w.id === artifactCheckReq),
    );
    if (!g && !projectsLoaded) return;
    if (g) {
      const ws = g.list.find((w) => w.id === artifactCheckReq)!;
      setSelectedGroupKey(g.key);
      setArtifactsOpen((prev) => new Set(prev).add(artifactCheckReq));
      setFocusStepReq({ wsName: ws.name, token: Date.now() });
      setFlashWsId(ws.id);
    }
    setArtifactCheckReq(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [artifactCheckReq, groups, projectsLoaded]);

  // 高亮闪烁 2.5s 自动消退（与「文献与数据」进料口 ring 口径一致）；渲染后滚动进视野
  useEffect(() => {
    if (!flashWsId) return;
    const t = window.setTimeout(() => setFlashWsId(null), 2500);
    // 等聚焦切换+手风琴展开渲染完再滚
    requestAnimationFrame(() => {
      document
        .querySelector(`[data-ws-row="${CSS.escape(flashWsId)}"]`)
        ?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    return () => window.clearTimeout(t);
  }, [flashWsId]);

  // 对话页卡片 chip / 收件箱「去查看」/ 侧栏点项目的一次性跳转：按项目根或工作树根选中分组
  //（无对应分组时先确认项目表已就位并补拉一轮，仍不存在才静默清空，避免首次点无工作区或新建项目被吞掉并回落到第一个项目）
  useLayoutEffect(() => {
    if (!selectProjectReq) {
      selectRetryRef.current = null;
      return;
    }
    const g = groups.find(
      (gr) =>
        samePath(gr.repoPath, selectProjectReq) ||
        gr.list.some((w) => samePath(w.worktreePath, selectProjectReq)),
    );
    if (!g) {
      if (!projectsLoaded) return;
      if (selectRetryRef.current?.path !== selectProjectReq) {
        selectRetryRef.current = { path: selectProjectReq, afterSeq: projectsRefreshSeq };
        void refresh();
        return;
      }
      if (projectsRefreshSeq <= selectRetryRef.current.afterSeq) return;
      selectRetryRef.current = null;
      setSelectProjectReq(null);
      return;
    }
    selectRetryRef.current = null;
    setSelectedGroupKey(g.key);
    setSelectProjectReq(null);
    // 工作台「待你验收」同行还派了 taskReviewReq：消费它的 ProjectUserTasksView
    // 只在「任务」页签挂载——若该项目上次停在「文件/Agents」，请求会永远无人消费。
    // 这里一并把该项目切到任务页（写持久键 + 内存态，与 selectProjectSurface 同口径）
    const reviewReq = useAppStore.getState().taskReviewReq;
    const focusReq = useAppStore.getState().projectFocusReq;
    let tab: ProjectSurfaceTab | null = null;
    if (reviewReq && g.project && samePath(reviewReq.projectRoot, g.repoPath)) {
      // 有流程的科研项目没有「任务」页签，由项目群同级挂载的 reviewModalOnly 原地弹验收窗
      const gKey = pathKey(g.project.path, IS_WINDOWS);
      const gStepCount =
        gKey in stepCountByPath
          ? stepCountByPath[gKey]
          : projectKinds[gKey] === "pipeline"
            ? 1
            : 0;
      const hasGroup = hasPipelineGroup(g.project.workMode, gStepCount);
      tab = hasGroup ? "group" : "tasks";
    } else if (
      focusReq &&
      g.project &&
      samePath(focusReq.projectRoot, g.repoPath) &&
      (focusReq.focus === "lit" || focusReq.focus === "schedule")
    ) {
      tab = "schedules";
    } else if (focusReq?.focus === "step" && g.project && samePath(focusReq.projectRoot, g.repoPath)) {
      // P1a：科研项目切到项目群并打开对应负责人的私聊（无步骤项目会自动回落 tasks + focusStepReq）
      const isResearch = normalizeWorkMode(g.project.workMode) === "research";
      if (isResearch) {
        tab = "group";
        useAppStore.getState().setOwnerDmReq({
          projectRoot: g.repoPath,
          stepIndex: focusReq.stepIndex ?? 0,
          nonce: focusReq.token,
        });
      } else {
        tab = "tasks";
      }
      setFocusStepReq({ stepIndex: focusReq.stepIndex ?? 0, token: focusReq.token });
      useAppStore.getState().setProjectFocusReq(null);
    }
    if (tab) {
      try {
        localStorage.setItem(projectSurfaceStorageKey(g.repoPath), tab);
      } catch {
        /* 存储不可用只影响下次进来时的页签记忆 */
      }
      setProjectSurfaceTabs((current) => ({
        ...current,
        [g.repoPath]: tab,
      }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectProjectReq, groups, projectsLoaded, projectsRefreshSeq]);

  // Linux 页内收件箱：与标题栏同一套「待处理 N」单入口，点开列出按项目分组的拍板队列
  const [inboxOpen, setInboxOpen] = useState(false);
  const visibleWorkspaceInbox = filterDismissed(inboxItems, inboxDismissed);
  const inboxGroups = groupInbox(visibleWorkspaceInbox);
  const bulkInboxItems = bulkReadableItems(visibleWorkspaceInbox);
  const workspaceInboxQueue = useInboxDecisionQueue({
    open: inboxOpen,
    inboxItems: visibleWorkspaceInbox,
    onRunAction: (item) => {
      setInboxOpen(false);
      runInboxAction(item);
    },
    onDismiss: (item) => {
      if (item.key.startsWith("help:")) {
        dismissHelpRequest(item.key.slice("help:".length), item.dismissSignature ?? "");
      } else {
        dismissInbox(item);
      }
    },
  });
  useEffect(() => {
    if (inboxOpen && inboxGroups.length === 0) setInboxOpen(false);
  }, [inboxGroups, inboxOpen]);
  useEffect(() => {
    if (!inboxOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setInboxOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [inboxOpen]);

  // 人工请求 OS 通知（复用「长任务 OS 通知」开关，不新增设置项）：help 条目集合出现新
  // 来源（edge-trigger，对比上一轮 key 集合）且窗口隐藏时发一条系统通知；同一来源 30s
  // 去抖。判定纯逻辑在 inbox.ts（helpNotifyKeys），首轮刷新只建基线不通知。
  const notificationsEnabled = useAppStore(
    (s) => s.settings?.notificationsEnabled ?? true,
  );
  const helpPrevKeysRef = useRef<Set<string> | null>(null);
  const helpNotifySentRef = useRef(new Map<string, number>());
  const helpKeys = inboxItems
    .filter((it) => it.key.startsWith("help:"))
    .map((it) => it.key);
  const helpKeysSig = helpKeys.join("\n");
  useEffect(() => {
    // 已消失来源的清掉去抖记录，防 root 复用时沿用旧时间
    for (const key of [...helpNotifySentRef.current.keys()]) {
      if (!helpKeys.includes(key)) helpNotifySentRef.current.delete(key);
    }
    const prev = helpPrevKeysRef.current;
    helpPrevKeysRef.current = new Set(helpKeys);
    if (!notificationsEnabled) return;
    if (!document.hidden) return;
    const now = Date.now();
    const fresh = helpNotifyKeys(prev, helpKeys, helpNotifySentRef.current, now);
    if (fresh.length === 0) return;
    for (const key of fresh) helpNotifySentRef.current.set(key, now);
    void fireHelpNotification(fresh.length);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [helpKeysSig, notificationsEnabled]);

  function workspaceMenuItems(workspace: WorkspaceDto, displayLabel?: string) {
    const workspaceHealth = health[workspace.id];
    const workspaceDrift = drift[workspace.id];
    // drift 诊断失败时降级按 healthy 处理，行内另有「诊断失败」提示与重试
    const healthy =
      workspaceDrift?.healthy === true || !!driftFailed[workspace.id];
    const healthUnknown =
      !!healthFailed[workspace.id] && !workspaceHealth;
    const conflict =
      workspaceDrift?.canResolveMerge === true || workspaceHealth?.conflict === true;
    const canOpenWorkspace =
      workspace.status === "active" &&
      (workspaceDrift?.healthy === true ||
        conflict ||
        !!driftFailed[workspace.id]);
    const merged = isMerged(workspace, workspaceHealth);
    const items: ContextMenuItem[] = [];

    // 普通评审收进更多；正在发生的冲突保留行内直达入口。
    if (canOpenWorkspace && !merged && !conflict) {
      items.push({
        icon: ClipboardCheck,
        label: "评审",
        onSelect: () => openReview(workspace),
      });
    }

    if (workspace.status === "active" && healthy) {
      const workspaceSettings = settings[workspace.repoPath];
      const scripts = workspaceSettings?.run ?? [];
      const scriptsBlocked =
        workspaceSettings?.runMode === "nonconcurrent" &&
        !!runningScripts[workspace.id];
      if (scriptsBlocked) {
        // nonconcurrent 互斥时渲染禁用项并说明原因，不静默消失
        items.push(
          ...scripts.map((script) => ({
            icon: Play,
            label: `运行：${script.name}`,
            disabled: true,
            title: "已有运行中的脚本（nonconcurrent 模式）",
          })),
        );
      } else {
        items.push(
          ...scripts.map((script) => ({
            icon: Play,
            label: `运行：${script.name}`,
            onSelect: () => void runScript(workspace, script),
          })),
        );
      }
      // 健康检查失败导致 ahead 未知时也保留入口，由评审视图按实际状态处理
      if ((workspaceHealth?.ahead ?? 0) > 0 || healthUnknown) {
        items.push({
          icon: GitPullRequest,
          label: "在评审中创建 PR",
          onSelect: () => openReview(workspace, "pr"),
        });
      }
      if (!workspaceHealth?.conflict) {
        if (
          merged &&
          !workspaceHealth?.uncommitted &&
          !workspaceHealth?.ledgerPending
        ) {
          items.push({
            icon: Archive,
            label: "收起临时副本",
            title:
              "移除该步临时工作副本以释放空间；已保存进项目的成果与历史分支全部保留，随时可恢复",
            onSelect: () => void onArchiveSavedWorkspace(workspace, displayLabel),
          });
        } else {
          items.push({
            icon: Archive,
            label: "在评审中归档",
            onSelect: () => openReview(workspace, "archive"),
          });
        }
      }
    }

    if (workspaceDrift && !workspaceDrift.healthy) {
      items.push({ separator: true });
      if (workspaceDrift.canRemount) {
        items.push({
          icon: Link,
          label: "重新挂载工作树",
          onSelect: () => void onRepairRemount(workspace),
        });
      }
      if (workspaceDrift.canRelocate) {
        items.push({
          icon: LocateFixed,
          label: "重新定位仓库",
          onSelect: () => void onRelocate(workspace),
        });
      }
      if (workspaceDrift.canMarkArchived) {
        items.push({
          icon: Archive,
          label: "标记为已归档",
          onSelect: () => void onMarkArchived(workspace),
        });
      }
      if (workspaceDrift.canCleanRecord) {
        items.push({
          icon: Eraser,
          label: "清理 Mesa 记录",
          onSelect: () => void onCleanRecord(workspace),
        });
      }
    }

    if (workspace.status === "archived" && healthy) {
      items.push({
        icon: ArchiveRestore,
        label: "恢复",
        onSelect: () => void onRestore(workspace),
      });
    }

    items.push(
      { separator: true },
      {
        icon: MessagesSquare,
        label: "查看对话",
        onSelect: () => {
          setSessionsQuery(workspace.name);
          setPage("sessions");
        },
      },
      {
        icon: Copy,
        label: "复制工作树路径",
        onSelect: () => {
          void navigator.clipboard
            .writeText(workspace.worktreePath)
            .catch(() => {
              setError("复制工作树路径失败");
            });
        },
      },
      {
        icon: Plus,
        label: "另建工作区…",
        onSelect: () => setNewWsRepoPath(workspace.repoPath),
      },
    );
    if (healthy) {
      items.push({
        icon: Trash2,
        label: "删除工作区",
        danger: true,
        onSelect: () => void onDelete(workspace),
      });
    }
    return items;
  }

  /** 添加项目主操作：系统对话框选目录 → 弹窗内联命名 → register_project */
  async function onAddProject() {
    const selected = await open({ directory: true, multiple: false });
    if (!selected || Array.isArray(selected)) return;
    setAddProjectPath(selected);
  }

  return (
    <div className="relative flex h-full flex-col bg-rail2">
      {/* 待你处理（全局收件箱）：文档流单行 strip（只占 32px，不顶开工作台）；
          全空不渲染。按类别拆胶囊，点胶囊展开该类明细（悬浮下拉，遮罩/Esc 关闭）。
          macOS / Windows 上收件箱收进自绘标题栏（Ghostty 式），页内 strip 不渲染（仅 Linux 保留本 strip） */}
      {!IS_MAC && !IS_WINDOWS && inboxOpen && (
        <div
          className="fixed inset-0 z-10"
          onClick={() => setInboxOpen(false)}
        />
      )}
      {!IS_MAC && !IS_WINDOWS && visibleWorkspaceInbox.length > 0 && (
        <section className="relative z-20 shrink-0 px-6 pt-2">
          <div className="relative mx-auto w-full">
            <button
              type="button"
              onClick={() => setInboxOpen((v) => !v)}
              aria-expanded={inboxOpen}
              className="flex h-7 items-center gap-1.5 rounded-md px-2 text-micro text-l3 hover:bg-hover hover:text-l1"
            >
              <span
                className={`size-1.5 shrink-0 rounded-full ${inboxGroups[0]?.items[0]?.dot ?? "bg-l4"}`}
              />
              待处理 {visibleWorkspaceInbox.length}
              <span className="text-l4">{inboxOpen ? "▴" : "▾"}</span>
            </button>
            {inboxOpen && (
              <InboxPopover
                groups={inboxGroups}
                totalCount={visibleWorkspaceInbox.length}
                bulkItems={bulkInboxItems}
                queueRows={workspaceInboxQueue.rows}
                queueGroups={workspaceInboxQueue.projectGroups}
                align="left"
                onClose={() => setInboxOpen(false)}
                onOpenQueueRow={(row) => {
                  if (row.kind !== "inbox" || !row.approval) setInboxOpen(false);
                  workspaceInboxQueue.openQueueRow(row);
                }}
                onAnswerApproval={(row, decision) =>
                  workspaceInboxQueue.answerApproval(row, decision)
                }
                onDismissQueueRow={(row) => workspaceInboxQueue.dismissQueueRow(row)}
                onRunAction={(item) => {
                  setInboxOpen(false);
                  runInboxAction(item);
                }}
                onDismiss={(item) => {
                  if (item.key.startsWith("help:")) {
                    dismissHelpRequest(
                      item.key.slice("help:".length),
                      item.dismissSignature ?? "",
                    );
                  } else {
                    dismissInbox(item);
                  }
                }}
                onDismissBulk={(items) => {
                  dismissInboxBulk([...items]);
                  setInboxOpen(false);
                }}
              />
            )}
            <WorkbenchApprovalPanel
              approval={
                workspaceInboxQueue.openApprovalRow?.kind === "inbox"
                  ? workspaceInboxQueue.openApprovalRow.approval
                  : null
              }
              project={workspaceInboxQueue.openApprovalRow?.project ?? null}
              onClose={workspaceInboxQueue.closeApprovalPanel}
              onAnswer={(decision) => {
                if (workspaceInboxQueue.openApprovalRow) {
                  workspaceInboxQueue.answerApproval(
                    workspaceInboxQueue.openApprovalRow,
                    decision,
                  );
                }
              }}
              onConversation={() => {
                const row = workspaceInboxQueue.openApprovalRow;
                workspaceInboxQueue.closeApprovalPanel();
                setInboxOpen(false);
                if (row?.kind === "inbox") runInboxAction(row.item);
              }}
            />
          </div>
        </section>
      )}
      {/* 课题列表已上移侧栏项目树（ProjectTree）：本页只保留选中课题的详情 */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <PageFrame width="fluid" surface="workspace" fill>
      {selectedGroup && !selectedIsChatFolder && (
        <ProjectIdentityHeader
          project={selectedGroup.project}
          repoPath={selectedGroup.repoPath}
          repoName={selectedGroup.repoName}
          homeDir={homeDir}
          refreshToken={refreshToken}
          chromeReq={identityChrome}
          onRegisterProject={setAddProjectPath}
          onRefresh={refresh}
          onError={setError}
          onChromeAction={requestIdentityChrome}
          tabsSlotRef={setProjectTabsSlot}
        />
      )}
      {error && (
        <NoticeBar tone="err" className="mb-4" onDismiss={() => setError(null)}>
          {error}
          {/* 开步时缺 Git（ensure_git_repo 报「找不到 git 可执行文件」）：就地一键安装，装好再开工 */}
          <GitInstallOffer
            error={error}
            onInstalled={() => setError(null)}
            retryHint="Git 装好了，再点一次「开工」即可"
          />
        </NoticeBar>
      )}
      {notice && (
        <NoticeBar className="mb-4" onDismiss={() => setNotice(null)}>
          {notice}
        </NoticeBar>
      )}
      {created && (
        <div className="mb-4 flex flex-wrap items-center gap-3 rounded-md ccode-well px-3 py-2.5 text-xs text-l2">
          <span>
            <span className="mr-1 text-ok-text">✓</span>
            工作区「{created.name}」已创建 · 分支 {created.branch}
          </span>
          {created.setupResult?.ok && (
            <span className="text-l3">setup 脚本执行成功</span>
          )}
          {created.setupResult && !created.setupResult.ok && (
            <details className="text-err-text">
              <summary className="cursor-pointer">setup 脚本失败</summary>
              <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono text-l3">
                {created.setupResult.outputTail}
              </pre>
            </details>
          )}
          <button
            type="button"
            onClick={() => {
              const workspace = created;
              setCreated(null);
              void openInTerminal(workspace);
            }}
            className="ml-auto inline-flex h-7 shrink-0 items-center justify-center rounded-md border border-cta-bd bg-cta px-2 text-xs text-cta-text hover:brightness-110"
          >
            打开终端
          </button>
          <button
            type="button"
            onClick={() => setCreated(null)}
            aria-label="关闭"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-l3 hover:bg-hover hover:text-l1"
          >
            ×
          </button>
        </div>
      )}
      {groups.length === 0 ? (
        <EmptyState
          title="从一个项目文件夹开始"
          detail="选一个文件夹添加进来装对话；想要项目页，再请一个专家团进来。"
          action={
            <div className="flex items-center justify-center gap-2">
              <button
                type="button"
                onClick={() => {
                  newProjectReturnRef.current = null;
                  setCreatingProject(true);
                }}
                className={primaryActionClass}
              >
                新建项目…
              </button>
              <button
                type="button"
                onClick={() => void onAddProject()}
                className={secondaryActionClass}
              >
                添加已有文件夹…
              </button>
            </div>
          }
        />
      ) : selectedGroup?.project && selectedIsChatFolder ? (
        <EmptyState
          title={`「${selectedGroup.project.name}」只装对话`}
          detail="还没请专家团的文件夹没有项目页，它的对话都在左侧栏里。想要项目群、编程或目标页，请一个专家团进来。"
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={() => selectedGroup.project && startProjectChat(selectedGroup.project)}
                className={primaryActionClass}
              >
                新对话
              </button>
              <button
                type="button"
                onClick={() => {
                  const st = useAppStore.getState();
                  if (!selectedGroup.project) return;
                  st.setTeamTargetProject({
                    path: selectedGroup.project.path,
                    name: selectedGroup.project.name,
                  });
                  st.setPage("workbench");
                }}
                className={secondaryActionClass}
              >
                请专家团进来…
              </button>
              <button
                type="button"
                onClick={() =>
                  selectedGroup.project &&
                  useAppStore
                    .getState()
                    .setProjectSettingsReq({ path: selectedGroup.project.path, nonce: Date.now() })
                }
                className={secondaryActionClass}
              >
                项目设置…
              </button>
            </div>
          }
        />
      ) : selectedGroup ? (
        <ProjectSurfaceTabs
          barHost={projectTabsSlot}
          project={selectedGroup.project}
          hasSteps={selectedHasGroup}
          active={selectedSurfaceTab}
          onChange={selectProjectSurface}
          framed={teamPageOnTasks}
          taskPanel={
            selectedGroup.project && selectedWorkMode === "office" ? (
              <GoalsTeamView
                project={selectedGroup.project}
                visible={visible}
                chromeReq={identityChrome}
                onProjectChanged={(next) =>
                  setProjects((current) =>
                    current.map((item) => (samePath(item.path, next.path) ? next : item)),
                  )
                }
              >
                <ProjectUserTasksView
                  project={selectedGroup.project}
                  chromeReq={identityChrome}
                  onChromeConsumed={consumeIdentityChrome}
                  coexistsWithNewChat={visible && selectedSurfaceTab === "tasks"}
                />
              </GoalsTeamView>
            ) : undefined
          }
          trailing={
            // 「对话」页签撤掉后（2026-10-23，对话挂在侧栏项目树下面），从项目里开聊留这一个入口；
            // 停在「项目群」或目标页（中间已嵌着项目助手）时不再重复放右上角「项目助手」抽屉按钮
            selectedGroup.project ? (
              <>
                {selectedSurfaceTab !== "group" && !teamPageOnTasks && (
                  <button
                    type="button"
                    aria-pressed={assistantOn}
                    onClick={() => {
                      if (!selectedGroup.project) return;
                      if (assistantOn) closeAssistant();
                      else openAssistant(selectedGroup.project.path);
                    }}
                    title={
                      assistantOn
                        ? "收起项目助手"
                        : "项目助手：问进度、哪里出错、Mesa 怎么用，也可以交代要做的事——它起草派活单，你点了才派；它自己不改文件"
                    }
                    className={`inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs transition-colors ${
                      assistantOn ? "bg-seg-sel text-l1" : "text-l3 hover:bg-hover hover:text-l1"
                    }`}
                  >
                    <MesaBuddyIcon size={14} strokeWidth={1.8} aria-hidden="true" />
                    项目助手
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => selectedGroup.project && startProjectChat(selectedGroup.project)}
                  title={`在「${selectedGroup.project.name}」里开一段新对话：发第一句才启动，临时提问、讨论或顺手小改用这个（直接在项目文件夹里改）；要交付正式成果并验收后再进项目，用下方的步骤或目标`}
                  className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-l3 transition-colors hover:bg-hover hover:text-l1"
                >
                  <Plus size={13} strokeWidth={1.8} aria-hidden="true" />
                  新对话
                </button>
              </>
            ) : undefined
          }
        >
        {selectedGroup.project && selectedHasGroup && selectedSurfaceTab === "group" ? (
          <ProjectGroupView
            project={selectedGroup.project}
            workspaces={selectedGroup.list}
            refreshToken={refreshToken}
            onOpenReviewWorkspace={(workspaceId) => {
              const target = selectedGroup.list.find((w) => w.id === workspaceId);
              if (target) openReview(target);
            }}
            onOpenMembersTab={() => selectProjectSurface("agents")}
            onRequestChrome={(action) => requestIdentityChrome(action)}
            onRefreshProject={() => void refresh()}
            onProjectChanged={(next) =>
              setProjects((current) =>
                current.map((item) => (samePath(item.path, next.path) ? next : item)),
              )
            }
          />
        ) : selectedGroup.project && selectedSurfaceTab === "schedules" ? (
          <ProjectSchedulesView
            project={selectedGroup.project}
            focusToken={
              projectFocusReq?.focus === "lit" ? projectFocusReq.token : null
            }
            onError={setError}
            onFocusHandled={() => setProjectFocusReq(null)}
          />
        ) : selectedGroup.project && selectedSurfaceTab === "files" ? (
          <ProjectFilesView
            projectPath={selectedGroup.repoPath}
            workMode={selectedGroup.project.workMode}
            {...slotPrefs(profiles, selectedGroup.project, DISCUSS_BINDING_SLOT)}
            onError={setError}
            focusPath={
              filePreviewReq &&
              samePath(filePreviewReq.projectRoot, selectedGroup.repoPath)
                ? filePreviewReq.path
                : null
            }
            focusToken={
              filePreviewReq &&
              samePath(filePreviewReq.projectRoot, selectedGroup.repoPath)
                ? filePreviewReq.token
                : null
            }
            onFocusHandled={() => setFilePreviewReq(null)}
          />
        ) : selectedGroup.project && selectedSurfaceTab === "agents" ? (
          <ProjectAgentsView
            project={selectedGroup.project}
            onProjectChanged={(next) =>
              setProjects((current) =>
                current.map((item) =>
                  samePath(item.path, next.path) ? next : item,
                ),
              )
            }
            onOpenGoals={() => selectProjectSurface(selectedHasGroup ? "group" : "tasks")}
            onError={setError}
          />
        ) : selectedWorkMode === "coding" ? (
          <CodingTeamFrame
            project={selectedIsChatFolder ? null : selectedGroup.project}
            repoPath={selectedGroup.repoPath}
            visible={visible}
            chromeReq={identityChrome}
            onProjectChanged={(next) =>
              setProjects((current) =>
                current.map((item) => (samePath(item.path, next.path) ? next : item)),
              )
            }
          >
          <CodingProjectView
            project={selectedGroup.project}
            repoPath={selectedGroup.repoPath}
            homeDir={homeDir}
            chromeReq={identityChrome}
            onChromeConsumed={consumeIdentityChrome}
            onError={setError}
            onNotice={setNotice}
          />
          </CodingTeamFrame>
        ) : selectedWorkMode === "office" ? null : (
          <GoalsTeamFrame
            project={selectedGroup.project}
            enabled={selectedGoalsTeam}
            visible={visible}
            chromeReq={identityChrome}
            onProjectChanged={(next) =>
              setProjects((current) =>
                current.map((item) => (samePath(item.path, next.path) ? next : item)),
              )
            }
          >
          <ProjectGroup
            key={selectedGroup.key}
            project={selectedGroup.project}
            repoPath={selectedGroup.repoPath}
            repoName={selectedGroup.repoName}
            workspaces={selectedGroup.list}
            health={health}
            drift={drift}
            refreshToken={refreshToken}
          focusStepReq={focusStepReq}
            pageVisible={visible}
            freshGitGuide={
              !!selectedGroup.project &&
              !!freshProjectPath &&
              samePath(selectedGroup.project.path, freshProjectPath)
            }
            onDismissGitGuide={() => setFreshProjectPath(null)}
            onRefresh={refresh}
            onOpenTerminal={(ws, initialPrompt, opts) =>
              void openInTerminal(ws, initialPrompt, opts)
            }
            onError={setError}
            chromeReq={identityChrome}
            onOpenAgents={() => selectProjectSurface("agents")}
            onOpenSchedules={
              selectedGroup.project
                ? () => {
                    selectProjectSurface("schedules");
                    setProjectFocusReq({
                      projectRoot: selectedGroup.project!.path,
                      focus: "lit",
                      token: Date.now(),
                    });
                  }
                : undefined
            }
            onChromeConsumed={consumeIdentityChrome}
            onPickTemplate={
              selectedGroup.project
                ? () => {
                    const p = selectedGroup.project!;
                    setTemplatePick({ path: p.path, name: p.name });
                  }
                : undefined
            }
            onArchiveSavedWorkspaces={(targets) =>
              void onArchiveSavedWorkspaces(targets)
            }
            archivingSaved={archivingSaved}
            archiveNotice={
              archiveNotice && samePath(archiveNotice.repoPath, selectedGroup.repoPath)
                ? { tone: archiveNotice.tone, text: archiveNotice.text }
                : null
            }
            onDismissArchiveNotice={() => setArchiveNotice(null)}
          >
            {(wsView) => {
            // 步骤工作区与「流程之外」严格分离（纯逻辑 src/workspace-visibility.ts）：
            // - scope="step"：当前聚焦步骤绑定的工作区（归属流程内当前步骤，紧跟步骤卡下方；
            //   完整保留工作区状态、「继续」「本步文件」「⋯」，不塞进「流程之外」）
            // - scope="outside"：仅未绑定任何研究步骤的手动独立工作区（放进「流程之外」）
            // - scope="all"：无研究步骤项目的全量工作区
            const focusStepName = wsView.focusStepName;
            const scope = wsView.scope ?? "all";
            const closeoutVisible = Boolean(wsView.closeoutVisible);
            const rawList =
              scope === "step"
                ? filterFocusedStepWorkspaces(
                    selectedGroup.list,
                    wsView.steps,
                    focusStepName,
                  )
                : scope === "outside"
                  ? filterOutsideFlowWorkspaces(
                      selectedGroup.list,
                      wsView.steps,
                    )
                  : filterWorkspacesByFocus(
                      selectedGroup.list,
                      wsView.steps,
                      focusStepName,
                    );
            const wsList = sortWorkspacesByAttention(
              rawList,
              (workspace) => ({
                ahead: health[workspace.id]?.ahead,
                conflict: health[workspace.id]?.conflict,
                canResolveMerge: drift[workspace.id]?.canResolveMerge,
                readyToMerge: health[workspace.id]?.readyToMerge,
              }),
            );
            if ((scope === "step" || scope === "outside") && wsList.length === 0) {
              return null;
            }
            return (
            <div className={scope === "step" ? "mt-3" : undefined}>
            {/* 聚焦步骤且刚好已有 1 个绑定工作区时，收掉冗余的外层标题行（另建工作区在卡片 ⋯ 菜单里），
                彻底消除「外层工作区标题 + 工作区卡头 + 内层本步文件头」三层套娃；
                无步骤项目、多工作区并列或流程外独立工作区列表时照常显示头部行。 */}
            {!(scope === "step" && wsList.length === 1) && (
              <div className="flex items-center gap-2 pt-1 text-xs">
                <span className="font-medium text-l3">
                  {scope === "outside"
                    ? `流程外工作区（${wsList.length}）`
                    : focusStepName
                      ? `${focusStepName} · 工作区（${wsList.length}）`
                      : `工作区（${wsList.length}）`}
                </span>
                <div className="ml-auto flex items-center gap-1">
                  {wsList.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setNewWsRepoPath(selectedGroup.repoPath)}
                      className={
                        focusStepName || scope === "outside"
                          ? "shrink-0 rounded-md px-2 py-1 text-xs text-l4 transition-colors hover:bg-hover hover:text-l2"
                          : `${actionBtn} shrink-0`
                      }
                    >
                      新建工作区
                    </button>
                  )}
                </div>
              </div>
            )}
            {wsList.length === 0 ? (
              /* 空状态改虚线引导卡（v3.92 走查）：纯文字行看起来像「没加载完」，
                 虚线框 + 内嵌动作既填补视觉空白又直接给出下一步 */
              <div className="mt-2 flex flex-col items-center gap-2 rounded-lg border border-dashed border-field px-4 py-6 text-center">
                <p className="text-xs text-l3">
                  {selectedGroup.list.length === 0
                    ? wsView.steps.length > 0
                      ? "该项目还没有工作区。在上方研究步骤上点「开始」，或直接新建一个："
                      : "该项目还没有工作区。"
                    : "该步骤还没有工作区。在步骤卡上点「开始」，或直接新建一个："}
                </p>
                <button
                  type="button"
                  onClick={() => setNewWsRepoPath(selectedGroup.repoPath)}
                  className={`${actionBtn} border border-field`}
                >
                  ＋ 新建工作区
                </button>
              </div>
            ) : (
            /* 工作区列表改卡片（去线条化，v3.85）：原 divide-y 细行叠成一串横线，
               是「界面很线条化」的主要来源之一。改为统一内容井底色的独立卡 + 卡间留白，
               靠底色差成块、不靠分隔线；对象少时保留连续画布不铺满 */
            <ul className="mt-2 flex flex-col gap-2">
              {wsList.map((workspace) => {
                const workspaceHealth = health[workspace.id];
                const workspaceDrift = drift[workspace.id];
                const isDriftFailed = !!driftFailed[workspace.id];
                const healthError = healthFailed[workspace.id];
                const isHealthFailed = !!healthError;
                const state = workspaceState(
                  workspace,
                  workspaceHealth,
                  workspaceDrift,
                  healthError,
                  workspaceAgentBusy(
                    workspace.worktreePath,
                    terminalRunInputs,
                    IS_WINDOWS,
                  ),
                );
                const canResolveConflict =
                  workspace.status === "active" &&
                  workspaceDrift?.canResolveMerge === true;
                const merged = isMerged(workspace, workspaceHealth);
                // drift 诊断失败时降级按健康处理，行内操作不整体消失
                const canOpenWorkspace =
                  workspace.status === "active" &&
                  (workspaceDrift?.healthy === true ||
                    canResolveConflict ||
                    isDriftFailed);
                // 还没保存进项目时，终端入口在上面的步骤卡（继续 / 去终端看看），
                // 这一行不再重复。已经保存进项目后，步骤卡不再提供回终端，
                // 工作区还留着，这里要能继续改，改完再评审。
                const stepOwnsTerminal =
                  !merged &&
                  !!focusStepName &&
                  wsView.steps.some(
                    (step) =>
                      step.name === focusStepName &&
                      step.workspaceName === workspace.name,
                  );
                const boundStep = wsView.steps.find(
                  (step) => step.workspaceName === workspace.name,
                );
                const savedArchived =
                  workspace.status === "archived" && !!workspace.mergedAt;
                const canViewArtifacts =
                  workspace.status === "active" || savedArchived;
                const isArtOpen =
                  artifactsOpen.has(workspace.id) && canViewArtifacts;
                const artSummary = isArtOpen
                  ? artifactMeta[workspace.id]
                  : undefined;
                const artRootLabel =
                  merged || savedArchived
                    ? REVIEW_SAVE.artifactRootMerged
                    : "工作区";
                return (
                  <li
                    key={workspace.id}
                    data-ws-row={workspace.id}
                    className={`ccode-well group rounded-lg p-3 ${flashWsId === workspace.id ? "ring-2 ring-cta" : ""}`}
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <span className="truncate text-sm font-medium text-l1">
                            {boundStep
                              ? isArtOpen
                                ? `${boundStep.name} · 本步文件`
                                : boundStep.name
                              : workspace.name}
                          </span>
                          {boundStep &&
                            boundStep.name !== workspace.name &&
                            !isArtOpen && (
                              <span className="shrink-0 font-mono text-xs text-l4">
                                {workspace.name}
                              </span>
                            )}
                          {artSummary && artSummary.total > 0 && (
                            <span
                              className={
                                artSummary.produced === artSummary.total
                                  ? "shrink-0 rounded-full bg-ok px-2 py-0.5 font-mono text-micro font-medium tabular-nums text-ok-text"
                                  : "shrink-0 rounded-full bg-inset px-2 py-0.5 font-mono text-micro tabular-nums text-l3"
                              }
                            >
                              {artSummary.produced === artSummary.total
                                ? `✓ ${artSummary.produced} / ${artSummary.total} 已产出`
                                : `${artSummary.produced} / ${artSummary.total}`}
                            </span>
                          )}
                          {merged ? (
                            // 「已保存进项目」是终态提示：行内小字 + ok 色小点，不占按钮位；
                            // 有新提交（ahead > 0）后恢复状态 pill 与评审入口
                            <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-l4">
                              <span className="size-2 rounded-full bg-ok-text" />
                              {REVIEW_SAVE.done}
                            </span>
                          ) : (
                          <button
                            type="button"
                            onClick={(event) => {
                              const rect =
                                event.currentTarget.getBoundingClientRect();
                              setDetailsPopover({
                                x: rect.left,
                                y: rect.bottom + 4,
                                ws: workspace,
                              });
                            }}
                            className={`inline-flex h-6 shrink-0 items-center gap-1 rounded-full bg-raised px-2 text-micro ${state.textClass} hover:bg-seg-sel`}
                            title={
                              isDriftFailed || isHealthFailed
                                ? "状态诊断失败，点开查看详情并重试"
                                : "查看状态详情"
                            }
                          >
                            <span
                              className={`size-1.5 rounded-full ${state.dotClass}`}
                            />
                            {state.label}
                            {(isDriftFailed || isHealthFailed) && (
                              <span className="text-warn-text">!</span>
                            )}
                          </button>
                          )}
                        </div>
                        {/* 副行：相对时间主显；展开本步文件时并入来源（工作区 / 主文件夹），不再在下方另起一行头 */}
                        <p
                          className="mt-0.5 truncate text-micro text-l4"
                          title={`${workspace.branch}\n${workspace.worktreePath}\n创建于 ${absTime(workspace.createdAt)}`}
                        >
                          {isArtOpen ? `${artRootLabel} · ` : ""}
                          {workspace.branch === `ccode/${workspace.name}`
                            ? `创建于 ${relTime(workspace.createdAt)}`
                            : `${workspace.branch} · ${relTime(workspace.createdAt)}`}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {canOpenWorkspace && (
                          <>
                            {!stepOwnsTerminal && (
                              <button
                                type="button"
                                onClick={() => void openInTerminal(workspace)}
                                className={rowActionClass}
                              >
                                继续
                              </button>
                            )}
                            {(canResolveConflict || workspaceHealth?.conflict) && !merged && (
                              <button
                                type="button"
                                onClick={() =>
                                  openReview(
                                    workspace,
                                    canResolveConflict || workspaceHealth?.conflict
                                      ? "resolve-conflict"
                                      : undefined,
                                  )
                                }
                                title={
                                  canResolveConflict || workspaceHealth?.conflict
                                    ? "两边改了同一个地方，需要你逐个文件选一边"
                                    : "审阅任务改动并合并回主文件夹"
                                }
                                className={
                                  canResolveConflict || workspaceHealth?.conflict
                                    ? reviewWarn
                                    : reviewCta
                                }
                              >
                                {canResolveConflict || workspaceHealth?.conflict
                                  ? "解决冲突"
                                  : "评审"}
                              </button>
                            )}
                          </>
                        )}
                        {isArtOpen && (
                          <button
                            type="button"
                            className={iconActionClass}
                            disabled={artSummary?.loading}
                            title="刷新本步文件"
                            aria-label="刷新本步文件"
                            onClick={() =>
                              setArtifactRefreshNonce((prev) => ({
                                ...prev,
                                [workspace.id]: (prev[workspace.id] ?? 0) + 1,
                              }))
                            }
                          >
                            <RotateCw
                              size={13.5}
                              strokeWidth={1.8}
                              className={
                                artSummary?.loading ? "animate-spin" : undefined
                              }
                              aria-hidden="true"
                            />
                          </button>
                        )}
                        {workspace.status === "archived" &&
                          workspaceDrift?.healthy !== false && (
                            <button
                              type="button"
                              onClick={() => void onRestore(workspace)}
                              title="重新展开这一步的工作副本，以便继续修改或返工"
                              className={rowActionClass}
                            >
                              恢复副本
                            </button>
                          )}
                        {/* 本步文件：活跃工作区或已保存并收起的工作区均可展开（后者直读项目主文件夹） */}
                        {canViewArtifacts && (
                          <button
                            type="button"
                            onClick={() => toggleArtifacts(workspace.id)}
                            aria-expanded={isArtOpen}
                            title="打开这一步已经写出的文件"
                            className={`${actionBtn} ${
                              isArtOpen ? "text-l1" : ""
                            }`}
                          >
                            {isArtOpen ? "收起文件" : "本步文件"}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={(event) => {
                            const rect =
                              event.currentTarget.getBoundingClientRect();
                            setWorkspaceMenu({
                              x: rect.right,
                              y: rect.bottom + 4,
                              ws: workspace,
                              label: boundStep?.name,
                            });
                          }}
                          title="更多操作"
                          aria-label={`更多操作：${workspace.name}`}
                          className={`flex h-7 w-7 items-center justify-center rounded-md text-sm text-l3 hover:bg-hover hover:text-l1 ${
                            boundStep || isArtOpen ? "" : hoverReveal
                          }`}
                        >
                          ⋯
                        </button>
                      </div>
                    </div>
                    {/* 产物清单：已合并读项目根（main），其余读工作树；frameless 消除内层重复头与二层底盒 */}
                    {isArtOpen && (
                      <ArtifactChecklist
                        frameless
                        compactDeliverables={closeoutVisible}
                        projectPath={selectedGroup.repoPath}
                        workspaceName={workspace.name}
                        root={
                          merged || savedArchived
                            ? selectedGroup.repoPath
                            : workspace.worktreePath
                        }
                        rootLabel={artRootLabel}
                        refreshNonce={artifactRefreshNonce[workspace.id] ?? 0}
                        onMeta={(meta) =>
                          setArtifactMeta((prev) => {
                            const cur = prev[workspace.id];
                            if (
                              cur &&
                              cur.produced === meta.produced &&
                              cur.total === meta.total &&
                              cur.loading === meta.loading
                            ) {
                              return prev;
                            }
                            return { ...prev, [workspace.id]: meta };
                          })
                        }
                      />
                    )}
                  </li>
                );
              })}
            </ul>
            )}
            </div>
            );
            }}
          </ProjectGroup>
          </GoalsTeamFrame>
        )}
        </ProjectSurfaceTabs>
      ) : null}
      {selectedGroup?.project && selectedHasGroup && (
        <ProjectUserTasksView
          key={`review-modal:${selectedGroup.key}`}
          project={selectedGroup.project}
          reviewModalOnly
          onTaskAdopted={(adoptedTaskId) => {
            const root = selectedGroup.project!.path;
            void invoke<{ specialistTasks?: { id: string; status: string; goalTaskId?: string | null }[] }>(
              "group_overview",
              { projectRoot: root },
            )
              .then(async (ov) => {
                const matched = (ov.specialistTasks ?? []).filter(
                  (t) => t.status === "active" && t.goalTaskId === adoptedTaskId,
                );
                for (const t of matched) {
                  await invoke("specialist_task_resolve", {
                    projectRoot: root,
                    taskId: t.id,
                    status: "done",
                  }).catch(() => {});
                }
              })
              .catch(() => {})
              .finally(() => {
                void refresh();
              });
          }}
        />
      )}
      {selectedGroup?.project &&
        selectedWorkMode !== "research" &&
        selectedSurfaceTab !== "tasks" && (
          <ProjectSettingsDrawer
            open={nonResearchSettingsOpen}
            onClose={() => setNonResearchSettingsOpen(false)}
            projectPath={selectedGroup.project.path}
            projectName={selectedGroup.project.name}
            workMode={selectedGroup.project.workMode}
            onProjectChanged={() => void refresh()}
            onError={setError}
          />
        )}
      {selectedGroup?.project &&
        selectedWorkMode === "research" &&
        selectedSurfaceTab !== "tasks" &&
        researchOverlayOnOtherTab && (
          <ProjectGroup
            key={`overlay:${selectedGroup.key}`}
            surfaceHidden
            onOverlayIdle={() => setResearchOverlayOnOtherTab(false)}
            project={selectedGroup.project}
            repoPath={selectedGroup.repoPath}
            repoName={selectedGroup.repoName}
            workspaces={selectedGroup.list}
            health={health}
            drift={drift}
            refreshToken={refreshToken}
            pageVisible={visible}
            freshGitGuide={false}
            onDismissGitGuide={() => {}}
            onRefresh={refresh}
            onOpenTerminal={(ws, initialPrompt, opts) =>
              void openInTerminal(ws, initialPrompt, opts)
            }
            onError={setError}
            chromeReq={identityChrome}
            onOpenAgents={() => selectProjectSurface("agents")}
            onOpenSchedules={
              selectedGroup.project
                ? () => {
                    selectProjectSurface("schedules");
                    setProjectFocusReq({
                      projectRoot: selectedGroup.project!.path,
                      focus: "lit",
                      token: Date.now(),
                    });
                  }
                : undefined
            }
            onChromeConsumed={consumeIdentityChrome}
            onPickTemplate={() => {
              const p = selectedGroup.project!;
              setTemplatePick({ path: p.path, name: p.name });
            }}
          >
            {() => null}
          </ProjectGroup>
        )}
      {/* 挂到 body：从别的页就地弹出，不切到项目页（见 project-add.ts） */}
      {(addProjectPath || creatingProject) && createPortal(
        <AddProjectModal
          // 新建弹窗里选了已有文件夹：换 key 重挂成添加那一份（名字从文件夹名预填、读它的档案卡）
          key={addProjectPath ?? `new:${newProjectPreset?.workMode ?? "chat"}:${newProjectPreset?.teamId ?? ""}:${newProjectPreset?.skipTemplate ? "1" : "0"}`}
          path={addProjectPath}
          initialMode={newProjectPreset?.workMode ?? null}
          initialSkipTemplate={Boolean(newProjectPreset?.skipTemplate)}
          initialTeamId={newProjectPreset?.teamId ?? null}
          submission={{
            mode: newProjectPreset?.submissionMode ?? "initial",
            round: newProjectPreset?.submissionRound ?? 1,
          }}
          onPickExisting={(dir, keep) => {
            setCreatingProject(false);
            setNewProjectPreset((cur) => ({ ...cur, workMode: keep.mode, teamId: keep.teamId }));
            setAddProjectPath(dir);
          }}
          onClose={() => {
            setAddProjectPath(null);
            setCreatingProject(false);
            setNewProjectPreset(null);
            newProjectReturnRef.current = null;
          }}
          existingMode={
            addProjectPath && projects.find((p) => samePath(p.path, addProjectPath))
              ? teamChoiceOf(
                  projects.find((p) => samePath(p.path, addProjectPath))
                    ?.workMode,
                )
              : null
          }
          onRegistered={(project, scan, mode, skipTemplate, pickTemplateNow, appliedTeam) => {
            setAddProjectPath(null);
            setCreatingProject(false);
            setNewProjectPreset(null);
            const returnTabId = newProjectReturnRef.current;
            newProjectReturnRef.current = null;
            // 从聊天标签新建且只要对话：回到那个标签接着聊；请了团就去它的项目页
            if (returnTabId && mode === "chat") {
              // 回到发起的标签，目录换成新项目；流程模板之后在项目页挑（科研项目无步骤时项目页有选模板入口）
              const s = useAppStore.getState();
              s.setProjectPaths([
                project.path,
                ...s.projectPaths.filter((p) => !samePath(p, project.path)),
              ]);
              s.bumpProjectsVersion();
              s.setTabCwdReq({ tabId: returnTabId, cwd: project.path });
              s.setPage("terminal");
              return;
            }
            if (mode === "chat") {
              // 对话文件夹没有项目页（附录 B）：落进侧栏，直接在里面开一段新对话，同普通客户端
              const s = useAppStore.getState();
              const next = { ...project, workMode: mode };
              setProjects((prev) => [next, ...prev.filter((p) => !samePath(p.path, next.path))]);
              s.setProjectPaths([next.path, ...s.projectPaths.filter((p) => !samePath(p, next.path))]);
              s.bumpProjectsVersion();
              startProjectChat(next);
              void refresh();
              return;
            }
            useAppStore.getState().setPage("workspaces");
            setFreshProjectPath(project.path);
            // 先落进列表再选中：分组表由 projects 派生，反了会被空表 effect
            // 重置成原来的第一项（示例课题创建已经踩过同一坑）
            const next = { ...project, workMode: mode };
            setProjects((prev) => [
              next,
              ...prev.filter((p) => !samePath(p.path, next.path)),
            ]);
            useAppStore.getState().setProjectPaths(
              [
                next.path,
                ...useAppStore
                  .getState()
                  .projectPaths.filter((p) => !samePath(p, next.path)),
              ],
            );
            setSelectedGroupKey(`p:${next.path}`);
            // 新建的是空文件夹，「没扫到文献」是废话；只有添加已有文件夹才报扫描结果
            const tail =
              mode === "research" && !skipTemplate
                ? scanSuffix(creatingProject ? null : scan)
                : scan.added
                  ? `；扫到并登记了 ${scan.added} 个文献/数据文件`
                  : "";
            // 新建科研项目不报「已添加」：下面目标空态就在问「这次想完成什么」、给了套流程入口，再说一遍是重复（2026-11-16 用户）；
            // 添加已有文件夹扫到文献 / 数据时才报扫描结果
            const notice = appliedTeam
              ? `已请「${appliedTeam}」进「${project.name}」${tail}`
              : skipTemplate
                ? `已更新「${project.name}」${tail}`
                : mode === "research"
                  ? tail
                    ? `已添加为科研项目${tail}`
                    : null
                  : `已添加，请进了「${TEAM_CHOICE_LABEL[mode]}」${tail}`;
            setNotice(notice);
            if (appliedTeam) {
              // 套上了流程：落到项目群页签（同 TemplatePickModal 套用后）
              try {
                localStorage.setItem(projectSurfaceStorageKey(project.path), "group");
              } catch {
                /* 存储不可用只影响本次 */
              }
              setProjectSurfaceTabs((cur) => ({ ...cur, [project.path]: "group" }));
            }
            if (pickTemplateNow) {
              setTemplatePick({ path: project.path, name: project.name });
            }
            void refresh();
          }}
        />,
        document.body,
      )}
      {templatePick && (
        <TemplatePickModal
          projectPath={templatePick.path}
          projectName={templatePick.name}
          onClose={() => setTemplatePick(null)}
          onApplied={(result, templateName) => {
            const appliedPath = templatePick.path;
            setTemplatePick(null);
            // 全部同名跳过 = 项目本来就有这套流程（多为重复添加已有项目），
            // 报「追加 0 个步骤；跳过 5 步（同名）」既像出错又没信息量
            const base =
              result.appended === 0
                ? `项目已有「${templateName}」的全部步骤，没有重复添加`
                : result.skipped.length > 0
                  ? `已添加 ${result.appended} 个步骤；${result.skipped.length} 个同名的跳过了`
                  : `已按「${templateName}」添加 ${result.appended} 个研究步骤`;
            const renamed =
              result.renamed?.length > 0
                ? `；${result.renamed.length} 个工作区名冲突，已自动改名`
                : "";
            setNotice(`${base}${renamed}`);
            // 套用流程后直接落到该项目「项目群」页签
            try {
              localStorage.setItem(projectSurfaceStorageKey(appliedPath), "group");
            } catch {
              /* 存储不可用只影响本次 */
            }
            setProjectSurfaceTabs((cur) => ({ ...cur, [appliedPath]: "group" }));
            useAppStore.getState().bumpProjectsVersion();
            void refresh();
          }}
        />
      )}
      {newWsRepoPath && (
        <NewWorkspaceModal
          repoPath={newWsRepoPath}
          onClose={() => setNewWsRepoPath(null)}
          onCreated={(workspace) => {
            setNewWsRepoPath(null);
            setCreated(workspace);
            void refresh();
          }}
        />
      )}
      {workspaceMenu && (
        <ContextMenu
          x={workspaceMenu.x}
          y={workspaceMenu.y}
          alignRight
          onClose={() => setWorkspaceMenu(null)}
          items={workspaceMenuItems(workspaceMenu.ws, workspaceMenu.label)}
        />
      )}
      {detailsPopover && (() => {
        const popHealth = health[detailsPopover.ws.id];
        const popDriftErr = driftFailed[detailsPopover.ws.id];
        const popHealthErr = healthFailed[detailsPopover.ws.id];
        const popState = workspaceState(
          detailsPopover.ws,
          popHealth,
          drift[detailsPopover.ws.id],
          popHealthErr,
          workspaceAgentBusy(
            detailsPopover.ws.worktreePath,
            terminalRunInputs,
            IS_WINDOWS,
          ),
        );
        const extraDiagErrors = [
          ...(popDriftErr ? [`漂移诊断失败：${popDriftErr}`] : []),
          ...(popHealth && popHealthErr ? [`最近一次状态检查失败：${popHealthErr}`] : []),
        ];
        return (
          <WorkspaceDetailsPopover
            x={detailsPopover.x}
            y={detailsPopover.y}
            workspace={detailsPopover.ws}
            health={popHealth}
            state={popState}
            diagFailed={!!popDriftErr || !!popHealthErr}
            diagErrors={extraDiagErrors}
            onRetry={() => void refresh()}
            onClose={() => setDetailsPopover(null)}
          />
        );
      })()}
        </PageFrame>
      </div>
    </div>
  );
}
