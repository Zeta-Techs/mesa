import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import {
  ArrowRight,
  BookmarkPlus,
  Briefcase,
  Code2,
  FolderPlus,
  MessageSquare,
  Users,
  X,
} from "lucide-react";
import { useAppStore } from "../store";
import { toast } from "../toast";
import { openNewProject } from "../project-add";
import { teamChoiceOf } from "../project-kind";
import { samePath } from "../path-utils";
import { IS_WINDOWS } from "../hotkeys";
import {
  buildBuiltinTeams,
  buildPackTeam,
  NO_PIPELINE_CARDS,
  type ExpertTeamViewModel,
} from "../expert-teams";
import { DEFAULT_TEAM_AUTO_SUMMARY } from "../delegation";
import {
  settingsForTemplateApply,
  UNTESTED_TEMPLATE_BADGE,
  UNTESTED_TEMPLATE_HINT,
  type SubmissionMode,
} from "../pipeline-presets";
import { basedOnFor, builtinKey, builtinUpdate, currentBuiltinSteps, rebased } from "../pack-builtin";
import { addPackToProject } from "../pack-add";
import { importedScriptsNote } from "../task-packs";
import type {
  DiscoveredResourceDto,
  ProjectConfigReadDto,
  ProjectDto,
  ProjectStepDto,
  TaskPackDto,
} from "../types";
import MyPacksSection from "../components/MyPacksSection";
import { Modal } from "../components/Modal";
import { confirmDialog } from "../components/ConfirmDialog";
import {
  compactPrimaryActionClass,
  fieldClass,
  ghostActionClass,
  iconActionClass,
  inlineActionClass,
  NoticeBar,
  PageFrame,
  PageHeader,
  primaryActionClass,
  quietActionClass,
  secondaryActionClass,
} from "../components/PageFrame";

const LAST_PARENT_KEY = "ccode.newProjectParent";

function abbrevHome(path: string, home: string): string {
  if (!home) return path;
  const norm = (s: string) => s.replace(/\\/g, "/").replace(/\/+$/, "");
  const p = norm(path);
  const h = norm(home);
  if (p === h) return "~";
  if (p.startsWith(`${h}/`)) return `~${p.slice(h.length)}`;
  return path;
}

/**
 * 「用这个团开项目」一键弹框（§25.3 #1–#2）：
 * 只问项目名 + 文件夹位置（工作方式按团定为科研、不问课题），开好直接进该项目的项目群。
 */
function UseTeamNewProjectModal({
  team,
  submissionMode,
  submissionRound,
  onClose,
  onDone,
}: {
  team: ExpertTeamViewModel;
  submissionMode: SubmissionMode;
  submissionRound: number;
  onClose: () => void;
  onDone: (projectPath: string) => void;
}) {
  const [name, setName] = useState("");
  const [parent, setParent] = useState(() => {
    try {
      return localStorage.getItem(LAST_PARENT_KEY) ?? "";
    } catch {
      return "";
    }
  });
  const [existingDir, setExistingDir] = useState<string | null>(null);
  const [homeDir, setHomeDir] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    invoke<string>("home_dir").then(setHomeDir).catch(() => {});
    invoke<string>("default_project_parent", { remembered: parent || null })
      .then((dir) => setParent((cur) => cur || dir))
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    if (!existingDir && !parent.trim()) {
      setError("请先选一个存放项目的文件夹位置");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      let projectPath = existingDir;
      if (!projectPath) {
        projectPath = await invoke<string>("fs_create_dir", {
          root: parent.trim(),
          name: trimmed,
        });
        try {
          localStorage.setItem(LAST_PARENT_KEY, parent.trim());
        } catch {
          /* 存不下不影响本次 */
        }
      }
      await invoke<ProjectDto>("register_project", {
        path: projectPath,
        name: trimmed,
      });
      // 自动登记已有资料并写工作方式 + 关闭 opt-out
      const read = await invoke<ProjectConfigReadDto>("read_project_config", {
        path: projectPath,
      });
      const found = await invoke<DiscoveredResourceDto[]>("discover_resources", {
        path: projectPath,
      }).catch(() => [] as DiscoveredResourceDto[]);
      const fresh = found.filter((d) => !d.exists);
      await invoke("write_project_config", {
        path: projectPath,
        config: {
          ...read.config,
          workMode: "research",
          pipelineOptOut: false,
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
        },
      });

      if (team.source === "pack" && team.pack) {
        const scriptsNote = importedScriptsNote(team.pack);
        if (scriptsNote && !(await confirmDialog(scriptsNote, { confirmText: "看过了，继续" }))) {
          setBusy(false);
          return;
        }
        await addPackToProject({
          projectPath,
          pack: team.pack,
          values: Object.fromEntries(team.pack.params.map((p) => [p.key, p.value])),
          withTrigger: false,
          scriptsReviewed: Boolean(scriptsNote),
        });
      } else {
        await invoke("apply_pipeline_template", {
          projectRoot: projectPath,
          steps: team.steps,
          projectSettings: team.projectSettings,
          strategy: "replace",
          topic: null,
          submissionMode:
            team.builtin?.id === "submission-rebuttal" ? submissionMode : null,
          submissionRound:
            team.builtin?.id === "submission-rebuttal" ? submissionRound : null,
        });
      }

      const st = useAppStore.getState();
      st.bumpProjectsVersion();
      void st.loadProjects();
      toast(`已用「${team.name}」建好项目「${trimmed}」`, "success");
      onDone(projectPath);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open title={`用「${team.name}」开项目`} onClose={onClose} size="md">
      <form onSubmit={submit} className="space-y-3">
        <p className="text-xs text-l3">
          会建一个科研项目并直接配好 {team.members.length} 位步骤负责人，开好进项目群后就能直接聊课题。
        </p>
        <input
          className={fieldClass}
          required
          autoFocus
          aria-label="项目名"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="项目名，比如：肠道菌群综述"
        />
        <div className="flex items-center gap-2 text-xs text-l3">
          <span className="shrink-0">{existingDir ? "位置" : "建在"}</span>
          <span
            className="min-w-0 flex-1 truncate font-mono text-l2"
            title={existingDir ?? parent}
          >
            {existingDir
              ? abbrevHome(existingDir, homeDir)
              : parent
                ? `${abbrevHome(parent, homeDir)}/${name.trim() || "项目名"}`
                : "请选择文件夹"}
          </span>
          <button
            type="button"
            onClick={() =>
              void open({ directory: true, multiple: false }).then((dir) => {
                if (typeof dir === "string" && dir.trim()) {
                  setExistingDir(null);
                  setParent(dir);
                }
              })
            }
            className="shrink-0 rounded-md px-2 py-1 text-xs text-l2 hover:bg-hover hover:text-l1"
          >
            更改位置…
          </button>
        </div>
        {error && <NoticeBar tone="err">{error}</NoticeBar>}
        <div className="flex items-center justify-end gap-2 pt-2">
          <button
            type="button"
            className={`${quietActionClass} mr-auto`}
            onClick={() =>
              void open({ directory: true, multiple: false }).then((dir) => {
                if (typeof dir === "string" && dir.trim()) {
                  setExistingDir(dir);
                  if (!name.trim()) {
                    const base = dir.split(/[\\/]/).filter(Boolean).pop() ?? "";
                    if (base) setName(base);
                  }
                }
              })
            }
          >
            选已有文件夹…
          </button>
          <button type="button" onClick={onClose} className={secondaryActionClass}>
            取消
          </button>
          <button type="submit" disabled={busy || !name.trim()} className={primaryActionClass}>
            {busy ? "创建中…" : "创建并进入项目群"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/**
 * 「请进已有项目」选择弹框（§25.3 #3）：
 * 无流程的科研项目直接套上；已有流程的先确认替换（保留课题主题与资料登记）。
 */
type TeamTargetDto = ProjectDto & { stepCount: number };

/**
 * 把一个研究流程团请进已有项目（卡片「请进已有项目」与从侧栏「请专家团进来…」共用）：
 * 对话文件夹先改成科研再套流程；已有流程先确认替换。返回 false 表示用户取消。
 */
async function applyTeamToProject(
  team: ExpertTeamViewModel,
  p: TeamTargetDto,
  submissionMode: SubmissionMode,
  submissionRound: number,
): Promise<boolean> {
  if (
    p.stepCount > 0 &&
    !(await confirmDialog(
      `「${p.name}」已有 ${p.stepCount} 步研究流程。换成「${team.name}」会替换步骤表，但课题主题、资料登记与已有工作区文件都原样保留。继续？`,
      { danger: true, confirmText: "替换流程" },
    ))
  ) {
    return false;
  }
  const scriptsNote = team.source === "pack" && team.pack ? importedScriptsNote(team.pack) : null;
  if (scriptsNote && !(await confirmDialog(scriptsNote, { confirmText: "看过了，继续" }))) {
    return false;
  }
  if (teamChoiceOf(p.workMode) === "chat") {
    await invoke("set_work_mode", { projectRoot: p.path, mode: "research" });
  }
  if (team.source === "pack" && team.pack) {
    await addPackToProject({
      projectPath: p.path,
      pack: team.pack,
      values: Object.fromEntries(team.pack.params.map((x) => [x.key, x.value])),
      withTrigger: false,
      scriptsReviewed: Boolean(scriptsNote),
    });
  } else {
    await invoke("apply_pipeline_template", {
      projectRoot: p.path,
      steps: team.steps,
      projectSettings: team.projectSettings,
      strategy: "replace",
      topic: null,
      submissionMode: team.builtin?.id === "submission-rebuttal" ? submissionMode : null,
      submissionRound: team.builtin?.id === "submission-rebuttal" ? submissionRound : null,
    });
  }
  useAppStore.getState().bumpProjectsVersion();
  toast(`已把「${team.name}」请进「${p.name}」`, "success");
  return true;
}

async function readTeamTarget(p: ProjectDto): Promise<TeamTargetDto> {
  const read = await invoke<ProjectConfigReadDto>("read_project_config", { path: p.path }).catch(
    () => null,
  );
  return { ...p, stepCount: read?.config.steps.length ?? 0 };
}

function ApplyTeamToExistingModal({
  team,
  submissionMode,
  submissionRound,
  onClose,
  onDone,
}: {
  team: ExpertTeamViewModel;
  submissionMode: SubmissionMode;
  submissionRound: number;
  onClose: () => void;
  onDone: (projectPath: string) => void;
}) {
  const [projects, setProjects] = useState<TeamTargetDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let stale = false;
    invoke<ProjectDto[]>("list_projects")
      .then(async (list) => {
        // 科研项目与对话文件夹都能请研究流程团；编程团、办公团的项目不在这里换
        const fit = list.filter((p) => {
          const choice = teamChoiceOf(p.workMode);
          return choice === "research" || choice === "chat";
        });
        const enriched = await Promise.all(fit.map(readTeamTarget));
        if (!stale) setProjects(enriched);
      })
      .catch((r) => {
        if (!stale) setError(String(r));
      })
      .finally(() => {
        if (!stale) setLoading(false);
      });
    return () => {
      stale = true;
    };
  }, []);

  async function applyTo(p: TeamTargetDto) {
    if (busyPath) return;
    setBusyPath(p.path);
    setError(null);
    try {
      if (await applyTeamToProject(team, p, submissionMode, submissionRound)) onDone(p.path);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusyPath(null);
    }
  }

  return (
    <Modal open title={`把「${team.name}」请进已有项目`} onClose={onClose} size="md">
      <div className="space-y-3 text-xs">
        {error && <NoticeBar tone="err">{error}</NoticeBar>}
        {loading ? (
          <p className="py-4 text-center text-l4">正在读取项目…</p>
        ) : projects.length === 0 ? (
          <p className="py-4 text-center text-l3">
            还没有能请研究流程团的项目。可以直接点「用这个团开项目」新建一个。
          </p>
        ) : (
          <ul className="max-h-72 space-y-1.5 overflow-auto">
            {projects.map((p) => (
              <li
                key={p.path}
                className="flex items-center justify-between gap-2 rounded-lg border border-hairline px-3 py-2"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium text-l1">{p.name}</p>
                  <p className="truncate text-micro text-l4">
                    {p.stepCount > 0 ? `已有 ${p.stepCount} 步流程（将确认后替换）` : "还没有流程，可直接套用"}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={busyPath !== null}
                  onClick={() => void applyTo(p)}
                  className={p.stepCount > 0 ? secondaryActionClass : compactPrimaryActionClass}
                >
                  {busyPath === p.path ? "套用中…" : p.stepCount > 0 ? "替换" : "套用"}
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="flex justify-end pt-1">
          <button type="button" onClick={onClose} className={secondaryActionClass}>
            关闭
          </button>
        </div>
      </div>
    </Modal>
  );
}

/**
 * 专家团页（P1w，docs/design-expert-roster.md §25，取代旧工作台页）：
 * - 顶部：PageHeader + 无项目时的首次使用引导条；
 * - 主体左列：内置 6 团 + 我的团（复用 MyPacksSection）+ 不套研究流程三张小卡（编程团、办公团、只要对话）；
 * - 主体右栏：点卡展开团说明（每位负责人做什么、用哪些技能、要你动手、不做什么边界、审稿人一行、贯穿全程设定与底部操作）。
 */
export default function ExpertTeamsPage({ visible = true }: { visible?: boolean }) {
  const projectPaths = useAppStore((s) => s.projectPaths);
  // 从侧栏对话文件夹点「请专家团进来…」过来：卡片操作直接请进这个文件夹
  const teamTarget = useAppStore((s) => s.teamTargetProject);
  const setTeamTarget = useAppStore((s) => s.setTeamTargetProject);
  const [targetBusy, setTargetBusy] = useState(false);
  const [submissionMode, setSubmissionMode] = useState<SubmissionMode>("initial");
  const [submissionRound, setSubmissionRound] = useState(1);
  const [packs, setPacks] = useState<TaskPackDto[]>([]);
  const [currents, setCurrents] = useState<Record<string, ProjectStepDto[]>>({});
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailClosed, setDetailClosed] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newProjectTeam, setNewProjectTeam] = useState<ExpertTeamViewModel | null>(null);
  const [existingProjectTeam, setExistingProjectTeam] = useState<ExpertTeamViewModel | null>(null);

  const builtinTeams = useMemo(
    () => buildBuiltinTeams(submissionMode, submissionRound),
    [submissionMode, submissionRound],
  );
  const packTeams = useMemo(() => packs.map(buildPackTeam), [packs]);
  const allTeams = useMemo(
    () => [...builtinTeams, ...packTeams],
    [builtinTeams, packTeams],
  );
  const selectedTeam = useMemo(() => {
    if (detailClosed) return null;
    if (selectedId) {
      const hit = allTeams.find((t) => t.id === selectedId);
      if (hit) return hit;
    }
    return allTeams[0] ?? null;
  }, [allTeams, selectedId, detailClosed]);

  const loadPacks = useCallback(async () => {
    const list = await invoke<TaskPackDto[]>("list_task_packs").catch(() => [] as TaskPackDto[]);
    const next: Record<string, ProjectStepDto[]> = {};
    for (const p of list) {
      if (!p.basedOn || builtinKey(p.basedOn) in next) continue;
      const raw = currentBuiltinSteps(p.basedOn);
      if (!raw) continue;
      const norm = await invoke<ProjectStepDto[]>("normalize_pack_steps", { steps: raw }).catch(
        () => null,
      );
      if (norm) next[builtinKey(p.basedOn)] = norm;
    }
    return { list, currents: next };
  }, []);

  const reloadPacks = useCallback(async () => {
    const { list, currents: next } = await loadPacks();
    setPacks(list);
    setCurrents(next);
  }, [loadPacks]);

  useEffect(() => {
    if (!visible) return;
    let stale = false;
    (async () => {
      const { list, currents: next } = await loadPacks();
      for (const p of list) {
        const update = p.basedOn ? builtinUpdate(p, next[builtinKey(p.basedOn)]) : null;
        if (!update?.untouched || !p.basedOn) continue;
        await invoke("save_task_pack", {
          id: p.id,
          name: p.name,
          description: p.description,
          params: p.params,
          steps: update.current,
          basedOn: rebased(p.basedOn, update.current),
        }).catch(() => {});
      }
      if (!stale) {
        const fresh = await invoke<TaskPackDto[]>("list_task_packs").catch(() => list);
        setPacks(fresh);
        setCurrents(next);
      }
    })();
    return () => {
      stale = true;
    };
  }, [visible, loadPacks]);

  async function saveAsMyVersion(team: ExpertTeamViewModel) {
    if (!team.builtin) return;
    const basedOn = basedOnFor(team.builtin.id, submissionMode, submissionRound);
    if (!basedOn) return;
    const name = `${team.builtin.name}（我的版本）`;
    const same = packs.find((p) => p.name === name);
    if (
      same &&
      !(await confirmDialog(
        `已有「${name}」，再存一次会把它换回内置原样，你在上面的改动会丢。继续？`,
        { danger: true },
      ))
    ) {
      return;
    }
    try {
      await invoke<TaskPackDto>("save_task_pack", {
        id: same?.id ?? null,
        name,
        description: team.builtin.description,
        params: [],
        steps: basedOn.steps,
        basedOn,
        projectSettings: settingsForTemplateApply(team.builtin),
      });
      await reloadPacks();
      setNotice(`已另存为我的团「${name}」，后续改流程后可再同名保存覆盖。`);
    } catch (reason) {
      setError(String(reason));
    }
  }

  function enterProjectGroup(projectPath: string) {
    enterProjectSurface(projectPath, "group");
  }

  const noPipelineIcon = (mode: "chat" | "coding" | "office") => {
    if (mode === "coding") return Code2;
    if (mode === "office") return Briefcase;
    return MessageSquare;
  };

  function enterProjectSurface(projectPath: string, surface: "group" | "tasks") {
    const st = useAppStore.getState();
    st.setProjectSurfaceReq(surface);
    st.setOwnerDmReq(null);
    st.setSelectProjectReq(projectPath);
    st.setPage("workspaces");
  }

  async function applyToTarget(team: ExpertTeamViewModel) {
    if (!teamTarget || targetBusy) return;
    setTargetBusy(true);
    setError(null);
    try {
      const list = await invoke<ProjectDto[]>("list_projects");
      const hit = list.find((p) => samePath(p.path, teamTarget.path, IS_WINDOWS));
      if (!hit) throw new Error(`没找到「${teamTarget.name}」，它可能已从 Mesa 移除`);
      const done = await applyTeamToProject(
        team,
        await readTeamTarget(hit),
        submissionMode,
        submissionRound,
      );
      if (done) {
        setTeamTarget(null);
        enterProjectGroup(hit.path);
      }
    } catch (reason) {
      setError(String(reason));
    } finally {
      setTargetBusy(false);
    }
  }

  /** 「不套研究流程」小卡：有目标文件夹时就地改成编程团 / 办公团，否则新建 */
  async function pickNoPipelineCard(mode: "chat" | "coding" | "office") {
    if (!teamTarget) {
      openNewProject({ workMode: mode, skipTemplate: true });
      return;
    }
    if (mode === "chat") {
      setTeamTarget(null);
      return;
    }
    setTargetBusy(true);
    setError(null);
    try {
      await invoke("set_work_mode", { projectRoot: teamTarget.path, mode });
      useAppStore.getState().bumpProjectsVersion();
      toast(`已把「${mode === "coding" ? "编程团" : "办公团"}」请进「${teamTarget.name}」`, "success");
      const path = teamTarget.path;
      setTeamTarget(null);
      enterProjectSurface(path, "tasks");
    } catch (reason) {
      setError(String(reason));
    } finally {
      setTargetBusy(false);
    }
  }

  return (
    <PageFrame width="wide">
      <PageHeader
        title="专家团"
        meta="每个团是一套研究流程，每一步一位负责人；用进项目，就是这个项目群的成员"
      />

      {/* §25.4 首次使用引导：只在还没有任何项目时出现 */}
      {projectPaths.length === 0 && (
        <div
          aria-label="首次使用引导"
          className="ccode-well mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-cta-bd/30 px-4 py-3 text-xs"
        >
          <p className="text-l1">
            先有一个项目——一个放资料和成果的文件夹。挑下方一套专家团直接建项目，或者建一个空项目。
          </p>
          <button
            type="button"
            onClick={() => openNewProject()}
            className={`${compactPrimaryActionClass} gap-1`}
          >
            <FolderPlus size={13} strokeWidth={1.8} aria-hidden="true" />
            新项目
          </button>
        </div>
      )}

      {teamTarget && (
        <NoticeBar className="mb-4" onDismiss={() => setTeamTarget(null)}>
          正在给「{teamTarget.name}」请团：点卡片上的「请进「{teamTarget.name}」」，或选下方编程团、办公团。不请就关掉这条，项目照旧。
        </NoticeBar>
      )}

      {error && (
        <NoticeBar tone="err" className="mb-4" onDismiss={() => setError(null)}>
          {error}
        </NoticeBar>
      )}
      {notice && (
        <NoticeBar className="mb-4" onDismiss={() => setNotice(null)}>
          {notice}
        </NoticeBar>
      )}

      <div className="flex min-h-0 flex-1 flex-col items-stretch gap-5 lg:flex-row lg:items-start">
        {/* 左列：内置 + 我的团 + 不套流程 */}
        <div className="min-w-0 flex-1 space-y-6">
          {/* 1. 内置 6 团 */}
          <section aria-label="内置专家团">
            <h2 className="mb-2.5 text-micro font-medium text-l3">内置专家团</h2>
            <ul className="grid grid-cols-1 gap-3 xl:grid-cols-2">
              {builtinTeams.map((team) => {
                const selected = team.id === selectedTeam?.id;
                const isSub = team.builtin?.id === "submission-rebuttal";
                return (
                  <li
                    key={team.id}
                    data-team-card={team.id}
                    onClick={() => {
                      setDetailClosed(false);
                      setSelectedId(team.id);
                    }}
                    className={`ccode-well flex cursor-pointer flex-col rounded-xl p-3.5 text-xs transition-colors ${
                      selected ? "ring-1 ring-cta-bd" : "hover:bg-hover/40"
                    }`}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-medium text-l1">{team.name}</h3>
                      {!team.fieldTested && (
                        <span
                          title={UNTESTED_TEMPLATE_HINT}
                          className="rounded-full bg-inset px-1.5 py-0.5 text-micro text-l3"
                        >
                          {UNTESTED_TEMPLATE_BADGE}
                        </span>
                      )}
                      {team.humanTaskTotal > 0 && (
                        <span className="ml-auto text-micro text-l4">
                          中途要你动手 {team.humanTaskTotal} 件
                        </span>
                      )}
                    </div>

                    <p className="mt-1.5 line-clamp-2 leading-5 text-l2">
                      {team.deliverableSummary}
                    </p>

                    {/* 投稿与返修分支切换 */}
                    {isSub && (
                      <div
                        className="mt-2 flex flex-wrap items-center gap-2"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div className="inline-flex items-center gap-0.5 rounded-md bg-inset p-0.5">
                          {(["initial", "revision"] as const).map((m) => (
                            <button
                              key={m}
                              type="button"
                              onClick={() => setSubmissionMode(m)}
                              className={`h-6 rounded px-2 text-micro ${
                                submissionMode === m
                                  ? "bg-seg-sel font-medium text-l1"
                                  : "text-l3 hover:text-l1"
                              }`}
                            >
                              {m === "initial" ? "首投" : "返修"}
                            </button>
                          ))}
                        </div>
                        {submissionMode === "revision" && (
                          <label className="inline-flex items-center gap-1 text-micro text-l3">
                            <span>第</span>
                            <input
                              type="number"
                              min={1}
                              max={9}
                              value={submissionRound}
                              onChange={(e) =>
                                setSubmissionRound(Math.max(1, Number(e.target.value) || 1))
                              }
                              className="h-6 w-12 rounded border border-field bg-canvas px-1.5 text-center text-micro text-l1"
                            />
                            <span>轮</span>
                          </label>
                        )}
                      </div>
                    )}

                    {/* 成员头像一排 + 审稿人 */}
                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                      {team.members.map((m) => (
                        <span
                          key={`${team.id}:${m.stepIndex}`}
                          title={m.name}
                          className="inline-flex items-center gap-1 rounded-full border border-hairline bg-canvas px-2 py-0.5 text-micro text-l2"
                        >
                          <span className="flex size-4 items-center justify-center rounded-full bg-inset text-micro font-medium text-l1">
                            {m.avatar}
                          </span>
                          <span>{m.shortName}</span>
                        </span>
                      ))}
                      <span
                        title={team.reviewerLine}
                        className="inline-flex items-center gap-1 rounded-full border border-dashed border-hairline px-2 py-0.5 text-micro text-l3"
                      >
                        审稿人
                      </span>
                    </div>

                    <div
                      className="mt-3 flex flex-wrap items-center gap-2 border-t border-hairline pt-2.5"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {teamTarget ? (
                        <button
                          type="button"
                          disabled={targetBusy}
                          onClick={() => void applyToTarget(team)}
                          className={compactPrimaryActionClass}
                        >
                          请进「{teamTarget.name}」
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => setNewProjectTeam(team)}
                            className={compactPrimaryActionClass}
                          >
                            用这个团开项目
                          </button>
                          <button
                            type="button"
                            onClick={() => setExistingProjectTeam(team)}
                            className={inlineActionClass}
                          >
                            请进已有项目
                          </button>
                        </>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>

          {/* 2. 我的团（复用 MyPacksSection） */}
          <section aria-label="我的团">
            <h2 className="mb-1 text-micro font-medium text-l3">我的团</h2>
            {packs.length === 0 ? (
              <p className="ccode-well rounded-xl px-3.5 py-2.5 text-xs text-l4">
                在任一张卡上点「另存为我的版本」，改过的会出现在这里。
              </p>
            ) : null}
            <MyPacksSection
              packs={packs}
              currents={currents}
              reload={reloadPacks}
              applying={false}
              onApplyPack={(pack) => {
                const vm = buildPackTeam(pack);
                setDetailClosed(false);
                setSelectedId(vm.id);
                setNewProjectTeam(vm);
              }}
              onError={setError}
              onNotice={setNotice}
            />
          </section>

          {/* 3. 不套研究流程（附录 B：编程团、办公团、只要对话） */}
          <section aria-label="不套研究流程">
            <h2 className="mb-2.5 text-micro font-medium text-l3">不套研究流程</h2>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              {NO_PIPELINE_CARDS.map((card) => {
                const Icon = noPipelineIcon(card.workMode);
                return (
                  <button
                    key={card.id}
                    type="button"
                    disabled={targetBusy}
                    onClick={() => void pickNoPipelineCard(card.workMode)}
                    className="ccode-well group flex flex-col items-start rounded-xl p-3 text-left text-xs transition-colors hover:bg-hover/50"
                  >
                    <div className="flex w-full items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 font-medium text-l1">
                        <Icon size={14} strokeWidth={1.8} className="text-l3" aria-hidden="true" />
                        {card.title}
                      </span>
                      <ArrowRight
                        size={13}
                        className="text-l4 transition-transform group-hover:translate-x-0.5 group-hover:text-l1"
                        aria-hidden="true"
                      />
                    </div>
                    <p className="mt-1.5 text-micro leading-4 text-l3">{card.hint}</p>
                  </button>
                );
              })}
            </div>
          </section>
        </div>

        {/* 右栏：团说明（默认 1100px 窗口即常显；窄屏自动排到卡片下方，永不隐身） */}
        {selectedTeam && (
          <aside
            aria-label={`${selectedTeam.name} 团说明`}
            className="ccode-well flex w-full shrink-0 flex-col rounded-xl border border-hairline p-4 text-xs lg:sticky lg:top-0 lg:w-[280px] xl:w-[330px]"
          >
            <div className="flex items-start justify-between gap-2 border-b border-hairline pb-3">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <Users size={14} strokeWidth={1.8} className="text-cta" aria-hidden="true" />
                  <h2 className="truncate text-sm font-semibold text-l1">
                    {selectedTeam.name}
                  </h2>
                </div>
                <p className="mt-1 text-micro leading-4 text-l3">
                  {selectedTeam.description}
                </p>
              </div>
              <button
                type="button"
                aria-label="收起团说明"
                onClick={() => {
                  setDetailClosed(true);
                  setSelectedId(null);
                }}
                className={iconActionClass}
              >
                <X size={14} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </div>

            <div className="ccode-rail-scroll mt-3 max-h-[60vh] space-y-3 overflow-auto pr-1">
              <div>
                <h3 className="mb-1.5 text-micro font-medium text-l3">
                  团里成员（{selectedTeam.members.length} 位负责人 + 审稿人）
                </h3>
                <ul className="space-y-2">
                  {selectedTeam.members.map((m) => (
                    <li
                      key={`${selectedTeam.id}:detail:${m.stepIndex}`}
                      className="rounded-lg border border-hairline bg-canvas px-2.5 py-2"
                    >
                      <div className="flex items-center gap-1.5">
                        <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-inset text-micro font-medium text-l1">
                          {m.avatar}
                        </span>
                        <span className="font-medium text-l1">{m.name}</span>
                      </div>
                      <p className="mt-1 text-micro leading-4 text-l2">{m.briefOneLine}</p>
                      {m.skills.length > 0 && (
                        <p className="mt-1 text-micro text-l4">
                          技能：{m.skills.join("、")}
                        </p>
                      )}
                      {m.humanTaskTitles.length > 0 && (
                        <p className="mt-1 text-micro text-l3">
                          要你动手：{m.humanTaskTitles.join("；")}
                        </p>
                      )}
                      <p className="mt-1 text-micro text-l4">
                        不做什么：{m.neverLine}
                      </p>
                    </li>
                  ))}
                  <li className="rounded-lg border border-dashed border-hairline bg-canvas px-2.5 py-2 text-micro text-l3">
                    {selectedTeam.reviewerLine}
                  </li>
                </ul>
              </div>

              {selectedTeam.globalSettings.length > 0 && (
                <div>
                  <h3 className="mb-1 text-micro font-medium text-l3">贯穿全程要你定</h3>
                  <ul className="space-y-0.5 text-micro text-l2">
                    {selectedTeam.globalSettings.map((s) => (
                      <li key={s}>· {s}</li>
                    ))}
                  </ul>
                </div>
              )}

              <div>
                <h3 className="mb-1 text-micro font-medium text-l3">默认能自己办的事</h3>
                <ul className="space-y-0.5 text-micro text-l2">
                  {DEFAULT_TEAM_AUTO_SUMMARY.map((line) => (
                    <li key={line}>· {line}</li>
                  ))}
                </ul>
              </div>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-hairline pt-3">
              {teamTarget ? (
                <button
                  type="button"
                  disabled={targetBusy}
                  onClick={() => void applyToTarget(selectedTeam)}
                  className={compactPrimaryActionClass}
                >
                  请进「{teamTarget.name}」
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => setNewProjectTeam(selectedTeam)}
                    className={compactPrimaryActionClass}
                  >
                    用这个团开项目
                  </button>
                  <button
                    type="button"
                    onClick={() => setExistingProjectTeam(selectedTeam)}
                    className={secondaryActionClass}
                  >
                    请进已有项目
                  </button>
                </>
              )}
              {selectedTeam.source === "builtin" && (
                <button
                  type="button"
                  onClick={() => void saveAsMyVersion(selectedTeam)}
                  className={`${ghostActionClass} gap-1`}
                >
                  <BookmarkPlus size={12} strokeWidth={1.8} aria-hidden="true" />
                  另存为我的版本
                </button>
              )}
            </div>
          </aside>
        )}
      </div>

      {newProjectTeam && (
        <UseTeamNewProjectModal
          team={newProjectTeam}
          submissionMode={submissionMode}
          submissionRound={submissionRound}
          onClose={() => setNewProjectTeam(null)}
          onDone={(path) => {
            setNewProjectTeam(null);
            enterProjectGroup(path);
          }}
        />
      )}

      {existingProjectTeam && (
        <ApplyTeamToExistingModal
          team={existingProjectTeam}
          submissionMode={submissionMode}
          submissionRound={submissionRound}
          onClose={() => setExistingProjectTeam(null)}
          onDone={(path) => {
            setExistingProjectTeam(null);
            enterProjectGroup(path);
          }}
        />
      )}
    </PageFrame>
  );
}
