import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  ArrowRight,
  BarChart3,
  BookmarkPlus,
  BookOpen,
  Briefcase,
  Check,
  ChevronDown,
  Eye,
  FileCode2,
  FlaskConical,
  GraduationCap,
  Send,
  ShieldCheck,
  Code2,
  FolderPlus,
  MessageSquare,
  Users,
  X,
} from "lucide-react";
import { useAppStore } from "../store";
import { toast } from "../toast";
import { openNewProject } from "../project-add";
import { applyTeamToProject, readTeamTarget, type TeamTargetDto } from "../team-apply";
import { teamChoiceOf } from "../project-kind";
import { samePath } from "../path-utils";
import { IS_WINDOWS } from "../hotkeys";
import {
  buildBuiltinTeams,
  buildPackTeam,
  MEMBER_BOUNDARY_NEVER_LINE,
  NO_PIPELINE_CARDS,
  teamTagline,
  type ExpertTeamViewModel,
} from "../expert-teams";

/** 团卡图标：内置几套各一枚，我的团用成员图标 */
const TEAM_ICON: Record<string, typeof Users> = {
  review: BookOpen,
  "research-paper": FlaskConical,
  "data-processing": BarChart3,
  thesis: GraduationCap,
  "submission-rebuttal": Send,
  "latex-paper": FileCode2,
};
const MAX_TEAM_CHIPS = 5;

function teamIconOf(team: ExpertTeamViewModel): typeof Users {
  return (team.builtin && TEAM_ICON[team.builtin.id]) || Users;
}

/** 「审稿人（只读）· 说明」拆成两行：名字一行、说明一行 */
function reviewerHead(line: string): string {
  const i = line.indexOf("·");
  return (i < 0 ? line : line.slice(0, i)).trim();
}
function reviewerRest(line: string): string {
  const i = line.indexOf("·");
  return i < 0 ? "" : line.slice(i + 1).trim();
}
import { DEFAULT_TEAM_AUTO_SUMMARY } from "../delegation";
import { parseSettingLine } from "../setting-choices";
import {
  settingsForTemplateApply,
  UNTESTED_TEMPLATE_BADGE,
  UNTESTED_TEMPLATE_HINT,
  type SubmissionMode,
} from "../pipeline-presets";
import { basedOnFor, builtinKey, builtinUpdate, currentBuiltinSteps, rebased } from "../pack-builtin";
import type {
  ProjectDto,
  ProjectStepDto,
  TaskPackDto,
} from "../types";
import MyPacksSection from "../components/MyPacksSection";
import { Modal } from "../components/Modal";
import { confirmDialog } from "../components/ConfirmDialog";
import {
  compactPrimaryActionClass,
  iconActionClass,
  inlineActionClass,
  NoticeBar,
  PageFrame,
  PageHeader,
  rowActionClass,
  secondaryActionClass,
} from "../components/PageFrame";

/**
 * 「请进已有项目」选择弹框（§25.3 #3）：
 * 无流程的科研项目直接套上；已有流程的先确认替换（保留课题主题与资料登记）。
 */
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
  const [existingProjectTeam, setExistingProjectTeam] = useState<ExpertTeamViewModel | null>(null);
  /** 右栏展开看细节的那位负责人（换团就收起） */
  const [openMember, setOpenMember] = useState<number | null>(null);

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

  function selectTeam(id: string) {
    setDetailClosed(false);
    setSelectedId(id);
    setOpenMember(null);
  }

  /** 「用这个团开项目」：打开同一个新建项目弹框，预选研究流程团与这一套（2026-12-04 两个弹框合一） */
  function openTeamNewProject(team: ExpertTeamViewModel) {
    openNewProject({ workMode: "research", teamId: team.id, submissionMode, submissionRound });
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
          正在给「{teamTarget.name}」请团：点团卡上的「请进「{teamTarget.name}」」，或选下方编程团、办公团。不请就关掉这条，项目照旧。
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
                const TeamIcon = teamIconOf(team);
                return (
                  <li
                    key={team.id}
                    data-team-card={team.id}
                    role="button"
                    tabIndex={0}
                    aria-pressed={selected}
                    onClick={() => selectTeam(team.id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        selectTeam(team.id);
                      }
                    }}
                    className={`ccode-well flex cursor-pointer flex-col rounded-xl p-4 text-xs transition-colors ${
                      selected ? "ring-1 ring-cta-bd" : "hover:bg-hover/40"
                    }`}
                  >
                    {/* 2026-12-04 用户参考稿：图标块 + 名字 + 一行说明，标签，最下统计行带按钮 */}
                    <div className="flex items-start gap-3">
                      <span className="ccode-team-tile flex size-10 shrink-0 items-center justify-center rounded-xl">
                        <TeamIcon size={18} strokeWidth={1.7} aria-hidden="true" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 items-center gap-2">
                          <h3 className="truncate text-sm font-semibold text-l1">{team.name}</h3>
                          {!team.fieldTested && (
                            <span
                              title={UNTESTED_TEMPLATE_HINT}
                              className="shrink-0 rounded-full bg-inset px-1.5 py-0.5 text-micro text-l3"
                            >
                              {UNTESTED_TEMPLATE_BADGE}
                            </span>
                          )}
                        </div>
                        <p className="mt-1 truncate text-xs text-l3" title={team.deliverableSummary}>
                          {teamTagline(team)}
                        </p>
                      </div>
                    </div>

                    <div
                      className="mt-3 flex flex-wrap items-center gap-1.5"
                      title={team.members.map((m) => m.name).join(" → ")}
                    >
                      {team.members.slice(0, MAX_TEAM_CHIPS).map((m) => (
                        <span
                          key={`${team.id}:${m.stepIndex}`}
                          className="rounded-md bg-inset px-2 py-0.5 text-micro text-l2"
                        >
                          {m.shortName}
                        </span>
                      ))}
                      {team.members.length > MAX_TEAM_CHIPS && (
                        <span className="text-micro text-l4">+{team.members.length - MAX_TEAM_CHIPS}</span>
                      )}
                    </div>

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

                    <div
                      className="mt-auto flex items-center gap-2 pt-3.5"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <span
                        className="inline-flex min-w-0 items-center gap-1 text-micro text-l4"
                        title={team.reviewerLine}
                      >
                        <Users size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
                        <span className="truncate">
                          {team.members.length} 位负责人 + 审稿人
                          {team.humanTaskTotal > 0 ? ` · 要你动手 ${team.humanTaskTotal} 件` : ""}
                        </span>
                      </span>
                      <div className="ml-auto flex shrink-0 items-center gap-1">
                        {teamTarget ? (
                          <button
                            type="button"
                            disabled={targetBusy}
                            onClick={() => void applyToTarget(team)}
                            className={selected ? compactPrimaryActionClass : rowActionClass}
                          >
                            请进「{teamTarget.name}」
                          </button>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => setExistingProjectTeam(team)}
                              className={inlineActionClass}
                            >
                              请进已有项目
                            </button>
                            <button
                              type="button"
                              onClick={() => openTeamNewProject(team)}
                              // 一页六个实心主按钮太吵：只有选中的那张实心，其余描边
                              className={selected ? compactPrimaryActionClass : rowActionClass}
                            >
                              用这个团开项目
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>

          {/* 2. 我的团（复用 MyPacksSection） */}
          <section aria-label="我的团">
            <MyPacksSection
              title="我的团"
              emptyText="还没有。选一套团，在右栏点「另存为我的版本」；别人导出的团点右边「导入…」。"
              className=""
              packs={packs}
              currents={currents}
              reload={reloadPacks}
              applying={false}
              onApplyPack={(pack) => {
                const vm = buildPackTeam(pack);
                setDetailClosed(false);
                setSelectedId(vm.id);
                openTeamNewProject(vm);
              }}
              onError={setError}
              onNotice={setNotice}
            />
          </section>

          {/* 3. 不套研究流程（附录 B：编程团、办公团、只要对话） */}
          <section aria-label="不套研究流程">
            <h2 className="mb-2.5 text-micro font-medium text-l3">不套研究流程</h2>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              {NO_PIPELINE_CARDS.map((card) => {
                const Icon = noPipelineIcon(card.workMode);
                return (
                  <button
                    key={card.id}
                    type="button"
                    disabled={targetBusy}
                    onClick={() => void pickNoPipelineCard(card.workMode)}
                    className="ccode-well group flex flex-col items-start rounded-xl p-4 text-left text-xs transition-colors hover:bg-hover/50"
                  >
                    <div className="flex w-full items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-2 font-semibold text-l1">
                        <span className="ccode-team-tile flex size-7 shrink-0 items-center justify-center rounded-lg">
                          <Icon size={14} strokeWidth={1.8} aria-hidden="true" />
                        </span>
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

        {/* 右栏：团说明（默认 1100px 窗口即常显；窄屏自动排到卡片下方，永不隐身）。
            2026-12-04 用户「右侧详情卡片的 UI 也优化一下，且卡片没对齐」：上面同左列一样有一行小标题，
            顶边和第一张团卡齐平；头部用团卡同款图标块，成员一组列表带序号，全程设定画成选项标签 */}
        {selectedTeam && (
          <div className="flex w-full shrink-0 flex-col lg:sticky lg:top-0 lg:w-[280px] xl:w-[330px]">
            <h2 className="mb-2.5 text-micro font-medium text-l3">团说明</h2>
            <aside
              aria-label={`${selectedTeam.name} 团说明`}
              className="ccode-well flex flex-col rounded-xl text-xs"
            >
              <div className="p-4 pb-3.5">
                <div className="flex items-start gap-3">
                  <span className="ccode-team-tile flex size-10 shrink-0 items-center justify-center rounded-xl">
                    {(() => {
                      const Icon = teamIconOf(selectedTeam);
                      return <Icon size={18} strokeWidth={1.7} aria-hidden="true" />;
                    })()}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-2">
                      <h3 className="truncate text-sm font-semibold text-l1">{selectedTeam.name}</h3>
                      {!selectedTeam.fieldTested && (
                        <span
                          title={UNTESTED_TEMPLATE_HINT}
                          className="shrink-0 rounded-full bg-inset px-1.5 py-0.5 text-micro text-l3"
                        >
                          {UNTESTED_TEMPLATE_BADGE}
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-xs leading-5 text-l3" title={selectedTeam.description}>
                      {teamTagline(selectedTeam)}
                    </p>
                  </div>
                  <button
                    type="button"
                    aria-label="收起团说明"
                    onClick={() => {
                      setDetailClosed(true);
                      setSelectedId(null);
                    }}
                    className={`${iconActionClass} -mr-1.5 -mt-1`}
                  >
                    <X size={14} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                </div>
                {/* 内置团的开项目 / 请进已有项目在团卡上，右栏只放卡上没有的「另存为我的版本」；
                    我的团没有这种卡，两个按钮留在右栏 */}
                {selectedTeam.source === "pack" ? (
                  <div className="mt-3 flex flex-wrap items-center gap-1.5">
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
                          onClick={() => openTeamNewProject(selectedTeam)}
                          className={compactPrimaryActionClass}
                        >
                          用这个团开项目
                        </button>
                        <button
                          type="button"
                          onClick={() => setExistingProjectTeam(selectedTeam)}
                          className={inlineActionClass}
                        >
                          请进已有项目
                        </button>
                      </>
                    )}
                  </div>
                ) : (
                  <div className="mt-3">
                    <button
                      type="button"
                      onClick={() => void saveAsMyVersion(selectedTeam)}
                      className={`${rowActionClass} gap-1`}
                    >
                      <BookmarkPlus size={12} strokeWidth={1.8} aria-hidden="true" />
                      另存为我的版本
                    </button>
                  </div>
                )}
              </div>

              <div className="ccode-rail-scroll max-h-[60vh] space-y-4 overflow-auto border-t border-hairline p-4 pt-3.5">
                <section>
                  <div className="mb-2 flex items-baseline justify-between gap-2">
                    <h4 className="text-micro font-medium text-l3">团里成员</h4>
                    <span className="text-micro text-l4">
                      {selectedTeam.members.length} 位负责人 + 审稿人
                    </span>
                  </div>
                  <ol className="divide-y divide-hairline overflow-hidden rounded-lg border border-hairline bg-canvas">
                    {selectedTeam.members.map((m, i) => {
                      const open = openMember === m.stepIndex;
                      return (
                        <li key={`${selectedTeam.id}:detail:${m.stepIndex}`}>
                          <button
                            type="button"
                            aria-expanded={open}
                            onClick={() => setOpenMember(open ? null : m.stepIndex)}
                            className="flex w-full items-center gap-2 px-2.5 py-2 text-left transition-colors hover:bg-hover/40"
                          >
                            <span className="w-4 shrink-0 text-right text-micro tabular-nums text-l4">{i + 1}</span>
                            <span className="ccode-team-tile flex size-6 shrink-0 items-center justify-center rounded-md text-micro font-semibold">
                              {m.avatar}
                            </span>
                            <span className="min-w-0 flex-1 truncate font-medium text-l1">{m.name}</span>
                            {m.humanTaskTitles.length > 0 && (
                              <span
                                className="shrink-0 rounded-md bg-inset px-1.5 py-0.5 text-micro text-l3"
                                title="中途要你动手的事项"
                              >
                                要你动手 {m.humanTaskTitles.length}
                              </span>
                            )}
                            <ChevronDown
                              size={12}
                              strokeWidth={1.8}
                              aria-hidden="true"
                              className={`shrink-0 text-l4 transition-transform ${open ? "rotate-180" : ""}`}
                            />
                          </button>
                          {open && (
                            <div className="space-y-1 pb-2.5 pl-[3.75rem] pr-3">
                              <p className="text-micro leading-4 text-l2">{m.briefOneLine}</p>
                              {m.skills.length > 0 && (
                                <p className="text-micro text-l4">技能：{m.skills.join("、")}</p>
                              )}
                              {m.humanTaskTitles.length > 0 && (
                                <p className="text-micro leading-4 text-l3">要你动手：{m.humanTaskTitles.join("；")}</p>
                              )}
                            </div>
                          )}
                        </li>
                      );
                    })}
                    <li className="flex items-start gap-2 px-2.5 py-2">
                      <span className="w-4 shrink-0" aria-hidden="true" />
                      <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-inset text-l3">
                        <Eye size={12} strokeWidth={1.8} aria-hidden="true" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block font-medium text-l2">{reviewerHead(selectedTeam.reviewerLine)}</span>
                        <span className="mt-0.5 block text-micro leading-4 text-l4">
                          {reviewerRest(selectedTeam.reviewerLine)}
                        </span>
                      </span>
                    </li>
                  </ol>
                  <p className="mt-2 flex gap-1.5 rounded-lg bg-inset/60 px-2.5 py-2 text-micro leading-4 text-l3">
                    <ShieldCheck size={12} strokeWidth={1.8} aria-hidden="true" className="mt-0.5 shrink-0 text-l4" />
                    <span>每位负责人不做什么：{MEMBER_BOUNDARY_NEVER_LINE}</span>
                  </p>
                </section>

                {selectedTeam.globalSettings.length > 0 && (
                  <section>
                    <h4 className="mb-2 text-micro font-medium text-l3">贯穿全程要你定</h4>
                    <dl className="space-y-2">
                      {selectedTeam.globalSettings.map((line) => {
                        const f = parseSettingLine(line);
                        return (
                          <div key={line}>
                            <dt className="text-micro font-medium text-l2">{f.q}</dt>
                            <dd className="mt-1 flex flex-wrap gap-1">
                              {f.options ? (
                                f.options.map((o) => (
                                  <span key={o} className="rounded-md bg-inset px-1.5 py-0.5 text-micro text-l3">
                                    {o}
                                  </span>
                                ))
                              ) : (
                                <span className="text-micro leading-4 text-l3">{f.hint}</span>
                              )}
                            </dd>
                          </div>
                        );
                      })}
                    </dl>
                  </section>
                )}

                <section>
                  <h4 className="mb-2 text-micro font-medium text-l3">默认能自己办的事</h4>
                  <ul className="space-y-1.5">
                    {DEFAULT_TEAM_AUTO_SUMMARY.map((line) => (
                      <li key={line} className="flex gap-1.5 text-micro leading-4 text-l2">
                        <Check size={12} strokeWidth={2} aria-hidden="true" className="mt-0.5 shrink-0 text-l4" />
                        <span>{line}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              </div>
            </aside>
          </div>
        )}
      </div>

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
