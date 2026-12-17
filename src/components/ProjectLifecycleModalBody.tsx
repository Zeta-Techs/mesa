import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { FolderOpen, PackageOpen } from "lucide-react";
import { confirmDialog } from "./ConfirmDialog";
import { ProjectExitTransferModal } from "./ProjectExitTransferModal";
import { type DepCheckDto } from "../dep-check";
import type { ExpertTeamViewModel } from "../expert-teams";
import { IS_WINDOWS } from "../hotkeys";
import { cloudSyncHint, loadNewProjectParent, saveNewProjectParent } from "../new-project-parent";
import { abbrevHome } from "../path-utils";
import {
  TEAM_CHOICE_LABEL,
  lockTeamFromConfig,
  type TeamChoice,
} from "../project-kind";
import {
  buildProjectLifecyclePreview,
  buildReadOnlyFolderOpenRequest,
  joinPreviewTargetPath,
  normalizeProjectDirInspection,
  type ProjectDirInspectionDto,
} from "../project-lifecycle";
import { openProjectMain } from "../quick-chat-launch";
import { requestRightPaneModule } from "../right-pane";
import { useAppStore } from "../store";
import { applyTeamToProject, listSelectableTeams } from "../team-apply";
import { toast } from "../toast";
import { AGENTS, type DiscoveredResourceDto, type ProjectConfigReadDto, type ProjectDto } from "../types";
import { Modal } from "./Modal";
import {
  fieldClass,
  NoticeBar,
  primaryActionClass,
  quietActionClass,
  secondaryActionClass,
} from "./PageFrame";
import ProjectTeamPicker from "./ProjectTeamPicker";

function pathBaseName(path: string): string {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

export interface ProjectLifecycleModalProps {
  path: string | null;
  onPickExisting?: (path: string, keep: { mode: TeamChoice; teamId: string | null }) => void;
  existingMode: TeamChoice | null;
  initialMode?: TeamChoice | null;
  initialSkipTemplate?: boolean;
  initialTeamId?: string | null;
  submission?: { mode: "initial" | "revision"; round: number };
  onClose: () => void;
  onRegistered: (
    project: ProjectDto,
    scan: { added: number; total: number },
    mode: TeamChoice,
    skipTemplate: boolean,
    pickTemplateNow?: boolean,
    appliedTeam?: string,
  ) => void;
}

/**
 * 项目新建 / 仅打开（零写盘）/ 登记为项目弹窗主体（R06 / V06A / V06B，自 `WorkspacesPage.tsx` 外抽）：
 * - 新建项目：实时预览最终路径与模板影响，取消或半途失败仅安全清理本次新建的空目录，不留幽灵空目录；
 * - 打开已有文件夹：先只读预检目录元数据、路径别名与复制项目身份冲突，提供「仅打开（不改目录）」零写盘入口与「添加」（登记为项目）。
 */
export default function ProjectLifecycleModalBody({
  path: pickedPath,
  existingMode,
  initialMode,
  initialSkipTemplate = false,
  initialTeamId = null,
  submission = { mode: "initial", round: 1 },
  onClose,
  onPickExisting,
  onRegistered,
}: ProjectLifecycleModalProps) {
  const depCheck = useAppStore((s) => s.depCheck);
  const creating = pickedPath === null;
  const [name, setName] = useState(pickedPath ? pathBaseName(pickedPath) : "");
  const [parent, setParent] = useState("");
  const [syncProvider, setSyncProvider] = useState<string | null>(null);
  const [createdPath, setCreatedPath] = useState<string | null>(null);
  const [importBundleOpen, setImportBundleOpen] = useState(false);
  const path = pickedPath ?? createdPath ?? "";
  const [homeDir, setHomeDir] = useState("");
  const [inspection, setInspection] = useState<ProjectDirInspectionDto | null>(null);
  const [copyPolicy, setCopyPolicy] = useState<"fork_new_id" | "block">("fork_new_id");
  const [confirmResearchConvert, setConfirmResearchConvert] = useState(false);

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

  const [mode, setMode] = useState<TeamChoice>(existingMode ?? initialMode ?? "chat");
  const [modeLocked, setModeLocked] = useState(existingMode != null);
  void initialSkipTemplate;
  const [teams, setTeams] = useState<ExpertTeamViewModel[]>([]);
  const [teamId, setTeamId] = useState<string | null>(initialTeamId);

  useEffect(() => {
    let stale = false;
    void listSelectableTeams(submission.mode, submission.round).then((list) => {
      if (stale) return;
      setTeams(list);
      setTeamId((cur) => (cur && list.some((t) => t.id === cur) ? cur : (list[0]?.id ?? null)));
    });
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const team = teams.find((t) => t.id === teamId) ?? null;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // 只读预检：已有目录检查元数据/别名/复制身份/只读权限；新建模式在尚未创建时探测同名目录是否已存在
  const probeTarget = creating
    ? !createdPath && parent && name.trim()
      ? joinPreviewTargetPath(parent, name.trim(), IS_WINDOWS)
      : ""
    : pickedPath ?? "";

  useEffect(() => {
    if (!probeTarget) {
      setInspection(null);
      return;
    }
    let cancelled = false;
    invoke<unknown>("inspect_project_dir", { path: probeTarget })
      .then((raw) => {
        if (cancelled) return;
        const parsed = normalizeProjectDirInspection(raw);
        setInspection(parsed);
        if (!creating && parsed?.copiedFromProject) {
          setCopyPolicy("fork_new_id");
        }
      })
      .catch(() => {
        if (!cancelled) setInspection(null);
      });
    return () => {
      cancelled = true;
    };
  }, [probeTarget, creating]);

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

  const preview = useMemo(
    () =>
      buildProjectLifecyclePreview({
        creating,
        parent,
        name,
        pickedPath,
        createdPath,
        mode,
        modeLocked,
        teamSummary: team
          ? {
              name: team.name,
              stepNames: team.steps?.map((s) => s.name) ?? [],
              source: team.source,
            }
          : null,
        inspection,
        isWindows: IS_WINDOWS,
      }),
    [creating, parent, name, pickedPath, createdPath, mode, modeLocked, team, inspection],
  );

  async function cleanupCreatedEmptyIfNeeded(dirPath: string | null) {
    if (!dirPath) return;
    await invoke("cleanup_empty_new_project_dir", { path: dirPath }).catch(() => {});
  }

  async function handleCancel() {
    if (creating && createdPath) {
      await cleanupCreatedEmptyIfNeeded(createdPath);
      setCreatedPath(null);
    }
    onClose();
  }

  async function handleOpenReadOnly() {
    const targetDir = inspection?.canonicalPath || pickedPath;
    if (!targetDir) return;
    if (inspection?.matchedRegistered) {
      onClose();
      await openProjectMain(inspection.matchedRegistered);
      return;
    }
    const st = useAppStore.getState();
    const defaultAgent =
      st.profiles[0]?.agent ??
      st.agents?.find((a) => a.binaryPath)?.id ??
      AGENTS[0]?.id ??
      "claude-code";
    const defaultProfile = st.profiles.find((p) => p.agent === defaultAgent);
    const req = buildReadOnlyFolderOpenRequest({
      dirPath: targetDir,
      folderName: name.trim() || pathBaseName(targetDir),
      agentId: defaultAgent,
      profileId: defaultProfile?.id,
      model: defaultProfile?.models?.[0],
      isWindows: IS_WINDOWS,
    });
    onClose();
    st.setPendingTerminal(req);
    st.setPage("terminal");
    requestRightPaneModule("files");
    toast(`已仅打开「${req.title}」（未写入项目配置）`, "info");
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (preview.registrationBlockedReason && !inspection?.matchedRegistered) {
      setError(preview.registrationBlockedReason);
      return;
    }
    // 路径别名已命中现有项目：直接复用原身份回到原项目主对话，不重复登记
    if (!creating && inspection?.matchedRegistered) {
      onClose();
      await openProjectMain(inspection.matchedRegistered);
      return;
    }
    if (preview.researchConversionNotice && !confirmResearchConvert) {
      const ok = await confirmDialog(
        `将「${name.trim() || pathBaseName(pickedPath ?? "")}」转为科研模式并登记为项目？\n\n` +
          "将在该目录创建 .ccode/project.toml 记录科研工作方式与资源索引，不会移动或修改已有文件。若只想先阅读文件与对话，请取消并点「仅打开」。",
        { confirmText: "确认登记为科研项目", focusCancel: false },
      );
      if (!ok) return;
      setConfirmResearchConvert(true);
    }

    setBusy(true);
    setError(null);
    let targetPath = pickedPath ?? createdPath ?? "";
    let freshlyCreatedThisAttempt: string | null = createdPath;

    if (!targetPath) {
      try {
        targetPath = await invoke<string>("fs_create_dir", { root: parent, name: name.trim() });
        freshlyCreatedThisAttempt = targetPath;
        setCreatedPath(targetPath);
        saveNewProjectParent(parent);
      } catch (reason) {
        setError(String(reason));
        setBusy(false);
        return;
      }
    }

    try {
      let chosen = mode;
      let skipTemplate = modeLocked;
      try {
        const probe = await invoke<ProjectConfigReadDto>("read_project_config", {
          path: targetPath,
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
            if (creating && freshlyCreatedThisAttempt) {
              await cleanupCreatedEmptyIfNeeded(freshlyCreatedThisAttempt);
              setCreatedPath(null);
            }
            setError("无法检测 Git 是否可用。请到设置页「诊断」里检查依赖后再添加。");
            setBusy(false);
            return;
          }
        }
        if (dep.git.status === "clt_stub") {
          if (creating && freshlyCreatedThisAttempt) {
            await cleanupCreatedEmptyIfNeeded(freshlyCreatedThisAttempt);
            setCreatedPath(null);
          }
          setError("需要先安装 Xcode 命令行工具才能使用 Git。请到设置页「诊断」里安装。");
          setBusy(false);
          return;
        }
        const isRepo = await invoke<boolean>("git_is_repo", { path: targetPath });
        if (!isRepo) {
          const ok = await confirmDialog(
            "把这个文件夹初始化为 Git 仓库？\n\n编程项目要靠它建工作树、管分支。",
            { confirmText: "初始化 git 并继续" },
          );
          if (!ok) {
            if (creating && freshlyCreatedThisAttempt) {
              await cleanupCreatedEmptyIfNeeded(freshlyCreatedThisAttempt);
              setCreatedPath(null);
            }
            setBusy(false);
            return;
          }
          await invoke("ensure_git_repo", { path: targetPath, workMode: "coding" });
        }
      }

      const registerArgs: Record<string, unknown> = {
        path: targetPath,
        name: name.trim(),
      };
      if (!creating && inspection?.copiedFromProject && copyPolicy === "fork_new_id") {
        registerArgs.duplicatePolicy = "fork_new_id";
      }
      const project = await invoke<ProjectDto>("register_project", registerArgs);
      let autoAdded = 0;
      let totalResources = 0;
      try {
        const read = await invoke<ProjectConfigReadDto>("read_project_config", {
          path: targetPath,
        });
        const found =
          chosen === "research"
            ? await invoke<DiscoveredResourceDto[]>("discover_resources", {
                path: targetPath,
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
        await invoke("write_project_config", {
          path: targetPath,
          config: next,
          expectedVersion: read.version ?? null,
        });
      } catch (reason) {
        try {
          await invoke("set_work_mode", { projectRoot: targetPath, mode: chosen });
        } catch {
          /* 注册已成功 */
        }
        setError(`项目已注册，但写入 project.toml 失败：${String(reason)}`);
        return;
      }

      let appliedTeam: string | undefined;
      const shouldApplyTeam =
        !skipTemplate &&
        team &&
        ((chosen === "research" && team.source !== "role") ||
          (team.source === "role" && chosen === (team.workMode ?? "office")));
      if (shouldApplyTeam && team) {
        const ok = await applyTeamToProject(
          team,
          { ...project, workMode: chosen, stepCount: 0 },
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
      if (shouldApplyTeam && team?.deskPaneCount) useAppStore.getState().setPage("terminal");
    } catch (reason) {
      if (creating && freshlyCreatedThisAttempt) {
        await cleanupCreatedEmptyIfNeeded(freshlyCreatedThisAttempt);
        setCreatedPath(null);
      }
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open title={creating ? "新建项目" : "添加项目"} onClose={() => void handleCancel()} size="md">
      <form onSubmit={submit}>
        <h2 className="sr-only">{creating ? "新建项目" : "添加项目"}</h2>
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
                    {name.trim() ? (
                      <span className="max-w-[60%] shrink-0 truncate text-l2">{name.trim()}</span>
                    ) : (
                      <span className="shrink-0 font-sans text-l4">项目名</span>
                    )}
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
          <p className="mt-1.5 truncate font-mono text-xs text-l3" title={preview.targetPath || path}>
            {preview.targetPath || path}
          </p>
        )}

        {preview.metadataBadges.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5" aria-label="目录识别摘要">
            {preview.metadataBadges.map((b) => (
              <span
                key={b}
                className="rounded-md border border-hairline bg-rail/50 px-1.5 py-0.5 text-micro text-l3"
              >
                {b}
              </span>
            ))}
          </div>
        )}

        {!creating && inspection?.copiedFromProject && (
          <div className="mt-2.5 rounded-md border border-amber-500/35 bg-amber-500/[0.06] px-2.5 py-2 text-xs text-l2">
            <p className="font-medium text-l1">
              检测到与已有项目「{inspection.copiedFromProject.name}」相同的身份标识
            </p>
            <p className="mt-0.5 text-micro text-l3">
              原项目文件夹仍存在于 {inspection.copiedFromProject.path}。为防止覆盖原项目或串入历史计划，请选择处理方式：
            </p>
            <div className="mt-1.5 flex flex-wrap gap-3 text-micro">
              <label className="inline-flex cursor-pointer items-center gap-1.5">
                <input
                  type="radio"
                  name="copy-policy"
                  checked={copyPolicy === "fork_new_id"}
                  onChange={() => setCopyPolicy("fork_new_id")}
                />
                <span>作为独立新副本登记（生成新身份，不带旧任务与计划）</span>
              </label>
              <label className="inline-flex cursor-pointer items-center gap-1.5">
                <input
                  type="radio"
                  name="copy-policy"
                  checked={copyPolicy === "block"}
                  onChange={() => setCopyPolicy("block")}
                />
                <span>暂不登记（可用下方「仅打开」零写入查看）</span>
              </label>
            </div>
          </div>
        )}

        <div className="mt-3.5">
          {modeLocked ? (
            <p className="text-xs text-l3">这个文件夹已是「{TEAM_CHOICE_LABEL[mode]}」，加进来照旧。</p>
          ) : (
            <ProjectTeamPicker mode={mode} onMode={setMode} teams={teams} teamId={teamId} onTeam={setTeamId} />
          )}
        </div>

        <p className="mt-2 text-micro leading-5 text-l4" data-testid="project-lifecycle-impact">
          {preview.templateImpact}
        </p>

        {preview.registrationBlockedReason && !error && (
          <NoticeBar tone="warn" className="mt-2.5">
            {preview.registrationBlockedReason}
          </NoticeBar>
        )}
        {error && <NoticeBar tone="err" className="mt-3">{error}</NoticeBar>}

        <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
          {creating && !createdPath && onPickExisting && (
            <div className="-ml-3 mr-auto flex flex-wrap items-center gap-1">
              <button
                type="button"
                className={`${quietActionClass} gap-1.5`}
                title="文献、数据或稿子已经在一个文件夹里：选它仅打开浏览或登记成项目"
                onClick={() =>
                  void open({ directory: true, multiple: false }).then((dir) => {
                    if (typeof dir === "string" && dir.trim()) onPickExisting(dir, { mode, teamId });
                  })
                }
              >
                <FolderOpen size={14} strokeWidth={1.8} aria-hidden="true" />
                添加已有文件夹…
              </button>
              <button
                type="button"
                className={`${quietActionClass} gap-1.5`}
                title="从其他电脑导出的 .ccode-project.zip 移交包：先只读试读校验完整性，再恢复到新目录"
                onClick={() => setImportBundleOpen(true)}
              >
                <PackageOpen size={14} strokeWidth={1.8} aria-hidden="true" />
                导入移交包…
              </button>
            </div>
          )}
          <button
            type="button"
            onClick={() => void handleCancel()}
            className={secondaryActionClass}
          >
            取消
          </button>
          {!creating && preview.canOpenReadOnly && !inspection?.matchedRegistered && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleOpenReadOnly()}
              className={secondaryActionClass}
              title="不在原文件夹写入 .ccode 配置，也不加入项目注册表，直接在工作空间打开对话与文件"
            >
              仅打开
            </button>
          )}
          <button
            type="submit"
            disabled={
              busy ||
              !name.trim() ||
              Boolean(preview.registrationBlockedReason && !inspection?.matchedRegistered) ||
              Boolean(!creating && inspection?.copiedFromProject && copyPolicy === "block")
            }
            className={primaryActionClass}
          >
            {busy
              ? creating
                ? "创建中…"
                : "添加中…"
              : creating
                ? "创建"
                : inspection?.matchedRegistered
                  ? "打开原项目"
                  : "添加"}
          </button>
        </div>
      </form>
      <ProjectExitTransferModal
        mode={importBundleOpen ? "import" : null}
        projectPath=""
        projectName=""
        onClose={() => setImportBundleOpen(false)}
        onProjectMutated={(ev) => {
          if (ev?.notice) toast(ev.notice);
          useAppStore.getState().bumpProjectsVersion();
          if (ev?.activeProject) {
            onRegistered(ev.activeProject, { added: 0, total: 0 }, "chat", true);
          }
        }}
      />
    </Modal>
  );
}
