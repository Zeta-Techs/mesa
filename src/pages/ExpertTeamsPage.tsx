import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  BarChart3,
  BookmarkPlus,
  BookOpen,
  Briefcase,
  Check,
  ChevronDown,
  Code2,
  Eye,
  FileCode2,
  FlaskConical,
  FolderPlus,
  GraduationCap,
  Send,
  ShieldCheck,
  Users,
} from "lucide-react";
import { useAppStore } from "../store";
import { openNewProject } from "../project-add";
import { applyTeamToProject, readTeamTarget, type TeamTargetDto } from "../team-apply";
import { teamChoiceOf } from "../project-kind";
import { samePath } from "../path-utils";
import { IS_WINDOWS } from "../hotkeys";
import {
  buildBuiltinTeams,
  buildPackTeam,
  buildRoleTeams,
  MEMBER_BOUNDARY_NEVER_LINE,
  ROLE_TEAM_BOUNDARY_LINE,
  teamTagline,
  type ExpertTeamViewModel,
} from "../expert-teams";
import { requestOpenCollabDeskWithTeam } from "../collab-desk";

/** 团卡图标：内置几套各一枚，岗位团用研发/交付图标，我的团用成员图标 */
const TEAM_ICON: Record<string, typeof Users> = {
  review: BookOpen,
  "research-paper": FlaskConical,
  "data-processing": BarChart3,
  thesis: GraduationCap,
  "submission-rebuttal": Send,
  "latex-paper": FileCode2,
  "role:software-dev": Code2,
  "role:project-delivery": Briefcase,
};
const MAX_TEAM_CHIPS = 5;

function teamIconOf(team: ExpertTeamViewModel): typeof Users {
  if (team.source === "role") return TEAM_ICON[team.id] ?? Users;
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
  NoticeBar,
  PageFrame,
  PageHeader,
  primaryActionClass,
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
        const fit = list.filter((p) => {
          const choice = teamChoiceOf(p.workMode);
          if (team.source === "role") {
            return choice === "chat" || choice === (team.workMode ?? "office");
          }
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
                    {team.source === "role"
                      ? "请入后将添加本团岗位专家（不覆盖已有同名修改）"
                      : p.stepCount > 0
                        ? `已有 ${p.stepCount} 步流程（将确认后替换）`
                        : "还没有流程，可直接套用"}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={busyPath !== null}
                  onClick={() => void applyTo(p)}
                  className={
                    team.source !== "role" && p.stepCount > 0
                      ? secondaryActionClass
                      : compactPrimaryActionClass
                  }
                >
                  {busyPath === p.path
                    ? "请入中…"
                    : team.source === "role"
                      ? "请入"
                      : p.stepCount > 0
                        ? "替换"
                        : "套用"}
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
 * 专家团页（P1w，docs/design-expert-roster.md §25，取代旧工作台页；2026-12-04 方向 A 改版）：
 * - 顶部：PageHeader + 无项目时的首次使用引导条；
 * - 主体左列：双列紧凑内置 6 团（无重复按钮、以轻箭头接力链呈现）+ 我的团（复用 MyPacksSection）+ 不套研究流程三张小卡；
 * - 主体右栏：常驻「团档案」，按视口自然延展不提前截断，含三项概览、投稿/返修开关、带一句职责的成员接力线、只读审稿人、
 *   纯文字点分隔的全程设定、可展开的成员边界与默认可办事项，以及底部固定主操作栏（用这个团开项目 / 请进已有项目）。
 */
export default function ExpertTeamsPage({ visible = true }: { visible?: boolean }) {
  const projectPaths = useAppStore((s) => s.projectPaths);
  // 从侧栏对话文件夹点「请专家团进来…」过来：右栏底栏操作直接请进这个文件夹
  const teamTarget = useAppStore((s) => s.teamTargetProject);
  const setTeamTarget = useAppStore((s) => s.setTeamTargetProject);
  const [targetBusy, setTargetBusy] = useState(false);
  const [submissionMode, setSubmissionMode] = useState<SubmissionMode>("initial");
  const [submissionRound, setSubmissionRound] = useState(1);
  const [packs, setPacks] = useState<TaskPackDto[]>([]);
  const [currents, setCurrents] = useState<Record<string, ProjectStepDto[]>>({});
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [existingProjectTeam, setExistingProjectTeam] = useState<ExpertTeamViewModel | null>(null);
  /** 右栏展开看细节的那位负责人（换团就收起） */
  const [openMember, setOpenMember] = useState<number | null>(null);
  /** 右栏底部两项通用治理说明默认折叠为一行，避免挤占成员与全程设定版面 */
  const [boundaryOpen, setBoundaryOpen] = useState(false);
  const [autoOpen, setAutoOpen] = useState(false);

  const builtinTeams = useMemo(
    () => buildBuiltinTeams(submissionMode, submissionRound),
    [submissionMode, submissionRound],
  );
  const roleTeams = useMemo(() => buildRoleTeams(), []);
  const packTeams = useMemo(() => packs.map(buildPackTeam), [packs]);
  const allTeams = useMemo(
    () => [...builtinTeams, ...roleTeams, ...packTeams],
    [builtinTeams, roleTeams, packTeams],
  );
  const selectedTeam = useMemo(() => {
    if (selectedId) {
      const hit = allTeams.find((t) => t.id === selectedId);
      if (hit) return hit;
    }
    return allTeams[0] ?? null;
  }, [allTeams, selectedId]);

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
      const saved = await invoke<TaskPackDto>("save_task_pack", {
        id: same?.id ?? null,
        name,
        description: team.builtin.description,
        params: [],
        steps: basedOn.steps,
        basedOn,
        projectSettings: settingsForTemplateApply(team.builtin),
      });
      await reloadPacks();
      if (saved?.id) setSelectedId(`pack:${saved.id}`);
      setNotice(`已另存为我的团「${name}」，后续改流程后可再同名保存覆盖。`);
    } catch (reason) {
      setError(String(reason));
    }
  }

  function selectTeam(id: string) {
    setSelectedId(id);
    setOpenMember(null);
  }

  /** 「用这个团开项目」：打开同一个新建项目弹框，预选对应类型与这一套团 */
  function openTeamNewProject(team: ExpertTeamViewModel) {
    openNewProject({
      workMode: team.source === "role" ? (team.workMode ?? "office") : "research",
      teamId: team.id,
      submissionMode,
      submissionRound,
    });
  }

  function enterProjectAfterTeam(projectPath: string, team: ExpertTeamViewModel) {
    const st = useAppStore.getState();
    st.setProjectSurfaceReq(team.source === "role" ? "tasks" : "group");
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
        enterProjectAfterTeam(hit.path, team);
      }
    } catch (reason) {
      setError(String(reason));
    } finally {
      setTargetBusy(false);
    }
  }

  return (
    <PageFrame width="wide" fill>
      <PageHeader
        title="专家团"
        meta="科研按阶段接力、项目按岗位并行；请进项目后，每位成员都会出现在你的项目群里各司其职"
      />

      {/* §25.4 首次使用引导：只在还没有任何项目时出现 */}
      {projectPaths.length === 0 && (
        <div
          aria-label="首次使用引导"
          className="ccode-well mb-4 flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-xl border border-cta-bd/30 px-4 py-3 text-xs"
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
        <NoticeBar className="mb-4 shrink-0" onDismiss={() => setTeamTarget(null)}>
          正在给「{teamTarget.name}」请专家团：点左边的团查看成员，在右栏底部点「请进「{teamTarget.name}」」。不请就关掉这条，项目照旧。
        </NoticeBar>
      )}

      {error && (
        <NoticeBar tone="err" className="mb-4 shrink-0" onDismiss={() => setError(null)}>
          {error}
        </NoticeBar>
      )}
      {notice && (
        <NoticeBar className="mb-4 shrink-0" onDismiss={() => setNotice(null)}>
          {notice}
        </NoticeBar>
      )}

      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto pb-5 lg:flex-row lg:overflow-hidden lg:pb-0">
        {/* 左列：独立滚动的双列内置团（3×2）+ 我的团；留 2px 内边距防选中外环被滚动盒裁边 */}
        <div className="ccode-team-list-col min-w-0 flex-1 space-y-6 px-0.5 pt-0.5 lg:min-h-0 lg:overflow-y-auto lg:pb-6 lg:pr-1">
          {/* 1. 科研专家团（按阶段接力的 6 套研究流程） */}
          <section aria-label="科研专家团">
            <div className="mb-2.5 flex items-baseline justify-between gap-2">
              <h2 className="text-micro font-medium text-l3">科研专家团</h2>
              <span className="text-micro text-l4">{builtinTeams.length} 套研究流程 · 按阶段接力 · 点选查看成员档案</span>
            </div>
            <ul className="ccode-team-grid">
              {builtinTeams.map((team) => {
                const selected = team.id === selectedTeam?.id;
                const isSub = team.builtin?.id === "submission-rebuttal";
                const TeamIcon = teamIconOf(team);
                const shownMembers = team.members.slice(0, MAX_TEAM_CHIPS);
                const extraCount = team.members.length - shownMembers.length;
                return (
                  <li key={team.id} className="min-w-0">
                    <button
                      type="button"
                      data-team-card={team.id}
                      aria-pressed={selected}
                      onClick={() => selectTeam(team.id)}
                      className={`ccode-well flex h-full w-full cursor-pointer flex-col rounded-xl border border-hairline p-3.5 text-left text-xs transition-all ${
                        selected ? "ccode-team-card-sel" : "hover:bg-hover/40"
                      }`}
                    >
                      <div className="flex items-start gap-2.5">
                        <span
                          data-selected={selected ? "true" : undefined}
                          className="ccode-team-tile flex size-9 shrink-0 items-center justify-center rounded-xl transition-colors"
                        >
                          <TeamIcon size={17} strokeWidth={1.7} aria-hidden="true" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex min-w-0 items-center gap-2">
                            <h3 className="truncate text-sm font-semibold text-l1">{team.name}</h3>
                            {!team.fieldTested && (
                              <span
                                title={UNTESTED_TEMPLATE_HINT}
                                className="shrink-0 text-micro text-l4"
                              >
                                {UNTESTED_TEMPLATE_BADGE}
                              </span>
                            )}
                          </div>
                          <p className="mt-0.5 truncate text-xs text-l3" title={team.deliverableSummary}>
                            {teamTagline(team)}
                          </p>
                        </div>
                      </div>

                      {/* 轻箭头接力链：替代满屏同款灰底小标签，直观传达团队分工顺序 */}
                      <div
                        className="mt-3 flex flex-wrap items-center border-t border-hairline/70 pt-2.5 text-micro leading-5 text-l2"
                        title={team.members.map((m) => m.name).join(" → ")}
                      >
                        {shownMembers.map((m, idx) => (
                          <span key={`${team.id}:${m.stepIndex}`} className="inline-flex items-center">
                            <span>{m.shortName}</span>
                            {idx < shownMembers.length - 1 && (
                              <span className="mx-1 text-l4/75" aria-hidden="true">→</span>
                            )}
                          </span>
                        ))}
                        {extraCount > 0 && (
                          <span className="ml-1.5 text-l4">… 共 {team.members.length} 步</span>
                        )}
                      </div>

                      <div className="mt-auto flex items-center justify-between gap-2 pt-2.5 text-micro text-l4">
                        <span
                          className="inline-flex min-w-0 items-center gap-1"
                          title={team.reviewerLine}
                        >
                          <Users size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
                          <span className="truncate">
                            {team.members.length} 位负责人 + 审稿人
                            {team.humanTaskTotal > 0 ? ` · 要你动手 ${team.humanTaskTotal} 件` : ""}
                          </span>
                        </span>
                        {isSub ? (
                          <span className="shrink-0 text-micro text-l3">
                            {submissionMode === "initial" ? "首投" : `返修第${submissionRound}轮`}
                          </span>
                        ) : selected ? (
                          <Check size={13} strokeWidth={2.2} className="shrink-0 text-cta-bd" aria-hidden="true" />
                        ) : null}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>

          {/* 2. 项目专家团（按岗位并行分工：软件研发 / 项目策划与交付） */}
          <section aria-label="项目专家团">
            <div className="mb-2.5 flex items-baseline justify-between gap-2">
              <h2 className="text-micro font-medium text-l3">项目专家团</h2>
              <span className="text-micro text-l4">
                {roleTeams.length} 套并行岗位团 · 按岗位分工同时干活
              </span>
            </div>
            <ul className="ccode-team-grid">
              {roleTeams.map((team) => {
                const selected = team.id === selectedTeam?.id;
                const TeamIcon = teamIconOf(team);
                const workCount = team.members.filter((m) => m.expertRole === "specialist").length;
                const advCount = team.members.length - workCount;
                return (
                  <li key={team.id} className="min-w-0">
                    <button
                      type="button"
                      data-team-card={team.id}
                      aria-pressed={selected}
                      onClick={() => selectTeam(team.id)}
                      className={`ccode-well flex h-full w-full cursor-pointer flex-col rounded-xl border border-hairline p-3.5 text-left text-xs transition-all ${
                        selected ? "ccode-team-card-sel" : "hover:bg-hover/40"
                      }`}
                    >
                      <div className="flex items-start gap-2.5">
                        <span
                          data-selected={selected ? "true" : undefined}
                          className="ccode-team-tile flex size-9 shrink-0 items-center justify-center rounded-xl transition-colors"
                        >
                          <TeamIcon size={17} strokeWidth={1.7} aria-hidden="true" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex min-w-0 items-center gap-2">
                            <h3 className="truncate text-sm font-semibold text-l1">{team.name}</h3>
                            <span className="shrink-0 text-micro text-l4">
                              {team.workMode === "coding" ? "Git 分支并行" : "隔离目录并行"}
                            </span>
                          </div>
                          <p className="mt-0.5 truncate text-xs text-l3" title={team.description}>
                            {teamTagline(team)}
                          </p>
                        </div>
                      </div>
                      <div className="mt-3 flex flex-wrap items-center border-t border-hairline/70 pt-2.5 text-micro leading-5 text-l2">
                        {team.members.map((m, idx) => (
                          <span key={`${team.id}:${m.stepIndex}`} className="inline-flex items-center">
                            <span>{m.shortName}</span>
                            {idx < team.members.length - 1 && (
                              <span className="mx-1 text-l4/75" aria-hidden="true">·</span>
                            )}
                          </span>
                        ))}
                      </div>
                      <div className="mt-auto flex items-center justify-between gap-2 pt-2.5 text-micro text-l4">
                        <span className="inline-flex min-w-0 items-center gap-1">
                          <Users size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
                          <span className="truncate">
                            {workCount} 位动手专家 + {advCount} 位只读顾问
                          </span>
                        </span>
                        {selected && (
                          <Check size={13} strokeWidth={2.2} className="shrink-0 text-cta-bd" aria-hidden="true" />
                        )}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>

          {/* 3. 我的团（复用 MyPacksSection，点卡片即可切到右栏预览团档案） */}
          <section aria-label="我的团">
            <MyPacksSection
              title="我的团"
              emptyText="还没有。选一套科研团在右栏点「另存为我的版本」；别人导出的团点右边「导入…」。"
              className=""
              packs={packs}
              currents={currents}
              reload={reloadPacks}
              applying={false}
              selectedPackId={selectedTeam?.pack?.id ?? null}
              onSelectPack={(pack) => selectTeam(`pack:${pack.id}`)}
              onApplyPack={(pack) => {
                const vm = buildPackTeam(pack);
                setSelectedId(vm.id);
                openTeamNewProject(vm);
              }}
              onError={setError}
              onNotice={setNotice}
            />
          </section>
        </div>

        {/* 右栏：常驻团档案，宽屏自然填满页头以下视口高度、内部独立滚动，主操作始终稳贴底边 */}
        {selectedTeam && (
          <div className="flex w-full shrink-0 flex-col pt-0.5 lg:h-full lg:min-h-0 lg:w-[350px] lg:pb-5 xl:w-[396px]">
            <div className="mb-2.5 flex shrink-0 items-baseline justify-between gap-2">
              <h2 className="text-micro font-medium text-l3">团档案</h2>
              <span className="text-micro text-l4">
                {selectedTeam.source === "pack"
                  ? "我的团"
                  : selectedTeam.source === "role"
                    ? "项目专家团"
                    : "科研专家团"}
              </span>
            </div>
            <aside
              aria-label={`${selectedTeam.name} 团档案`}
              className="ccode-well flex flex-col overflow-hidden rounded-xl border border-hairline text-xs lg:min-h-0 lg:flex-1"
            >
              {/* 档案头部：简洁不重复左卡，放另存为、三栏概览与投稿/返修开关 */}
              <div className="shrink-0 border-b border-hairline p-4 pb-3.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-2">
                      <h3 className="truncate text-base font-semibold text-l1">{selectedTeam.name}</h3>
                      {selectedTeam.source === "builtin" && selectedTeam.fieldTested && (
                        <span className="shrink-0 rounded-full bg-ok/15 px-2 py-0.5 text-micro font-medium text-ok-text">
                          已实测
                        </span>
                      )}
                      {selectedTeam.source === "builtin" && !selectedTeam.fieldTested && (
                        <span
                          title={UNTESTED_TEMPLATE_HINT}
                          className="shrink-0 text-micro text-l4"
                        >
                          {UNTESTED_TEMPLATE_BADGE}
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-xs leading-5 text-l3" title={selectedTeam.description}>
                      {teamTagline(selectedTeam)}
                    </p>
                  </div>
                  {selectedTeam.source === "builtin" && (
                    <button
                      type="button"
                      onClick={() => void saveAsMyVersion(selectedTeam)}
                      title="另存为我的版本，后续可自由调整步骤"
                      className={`${rowActionClass} shrink-0 gap-1 whitespace-nowrap`}
                    >
                      <BookmarkPlus size={12} strokeWidth={1.8} aria-hidden="true" />
                      另存为我的版本
                    </button>
                  )}
                </div>

                {/* 三栏概览数字 */}
                {selectedTeam.source === "role" ? (
                  <div className="mt-3 grid grid-cols-3 divide-x divide-hairline rounded-lg border border-hairline bg-canvas/65 py-2 text-center">
                    <div className="px-1">
                      <div className="text-sm font-semibold tabular-nums text-l1">
                        {selectedTeam.members.filter((m) => m.expertRole === "specialist").length} 位
                      </div>
                      <div className="text-micro text-l4">动手专家</div>
                    </div>
                    <div className="px-1">
                      <div className="text-sm font-semibold tabular-nums text-l1">
                        {selectedTeam.members.filter((m) => m.expertRole !== "specialist").length} 位
                      </div>
                      <div className="text-micro text-l4">只读顾问</div>
                    </div>
                    <div className="px-1">
                      <div className="text-sm font-semibold text-l1">
                        {selectedTeam.workMode === "coding" ? "分支" : "目录"}
                      </div>
                      <div className="text-micro text-l4">隔离并行</div>
                    </div>
                  </div>
                ) : (
                  <div className="mt-3 grid grid-cols-3 divide-x divide-hairline rounded-lg border border-hairline bg-canvas/65 py-2 text-center">
                    <div className="px-1">
                      <div className="text-sm font-semibold tabular-nums text-l1">
                        {selectedTeam.members.length} 位
                      </div>
                      <div className="text-micro text-l4">步骤负责人</div>
                    </div>
                    <div className="px-1">
                      <div className="text-sm font-semibold tabular-nums text-l1">1 位</div>
                      <div className="text-micro text-l4">只读审稿人</div>
                    </div>
                    <div className="px-1">
                      <div className="text-sm font-semibold tabular-nums text-l1">
                        {selectedTeam.humanTaskTotal} 件
                      </div>
                      <div className="text-micro text-l4">要你动手</div>
                    </div>
                  </div>
                )}

                {/* 投稿与返修专属阶段切换：只在此处出现，不和左卡只读步骤混淆 */}
                {selectedTeam.builtin?.id === "submission-rebuttal" && (
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-hairline bg-canvas/65 px-3 py-2">
                    <span className="text-micro font-medium text-l2">当前阶段</span>
                    <div className="flex items-center gap-2">
                      <div className="inline-flex items-center gap-0.5 rounded-md bg-inset p-0.5">
                        {(["initial", "revision"] as const).map((m) => (
                          <button
                            key={m}
                            type="button"
                            aria-pressed={submissionMode === m}
                            onClick={() => {
                              setSubmissionMode(m);
                              setOpenMember(null);
                            }}
                            className={`h-6 rounded px-2.5 text-micro transition-colors ${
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
                        <div className="inline-flex items-center gap-1 text-micro text-l3">
                          <span>第</span>
                          <button
                            type="button"
                            aria-label="减少轮次"
                            onClick={() => setSubmissionRound((r) => Math.max(1, r - 1))}
                            className="flex size-6 items-center justify-center rounded border border-field bg-strip text-l1 transition-colors hover:bg-inset"
                          >
                            −
                          </button>
                          <span className="w-4 text-center font-medium tabular-nums text-l1">
                            {submissionRound}
                          </span>
                          <button
                            type="button"
                            aria-label="增加轮次"
                            onClick={() => setSubmissionRound((r) => Math.min(9, r + 1))}
                            className="flex size-6 items-center justify-center rounded border border-field bg-strip text-l1 transition-colors hover:bg-inset"
                          >
                            +
                          </button>
                          <span>轮</span>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* 档案主体：成员接力分工线 + 只读审稿人 + 贯穿全程要你定 + 可折叠治理说明 */}
              <div className="ccode-rail-scroll min-h-0 flex-1 space-y-5 overflow-auto p-4">
                <section>
                  <div className="mb-2.5 flex items-baseline justify-between gap-2">
                    <h4 className="text-micro font-medium text-l3">
                      {selectedTeam.source === "role" ? "岗位分工（并行协作）" : "成员与接力分工"}
                    </h4>
                    <span className="text-micro text-l4">
                      {selectedTeam.source === "role" ? "点任意岗位看边界与交付" : "点任意成员看交付与待办"}
                    </span>
                  </div>
                  <ol className="relative space-y-1">
                    {selectedTeam.members.map((m, i) => {
                      const open = openMember === m.stepIndex;
                      const isLast = i === selectedTeam.members.length - 1;
                      return (
                        <li key={`${selectedTeam.id}:detail:${m.stepIndex}`} className="relative">
                          {!isLast && selectedTeam.source !== "role" && (
                            <span
                              className="pointer-events-none absolute bottom-[-6px] left-[19px] top-[30px] w-px bg-hairline"
                              aria-hidden="true"
                            />
                          )}
                          <button
                            type="button"
                            aria-expanded={open}
                            onClick={() => setOpenMember(open ? null : m.stepIndex)}
                            className={`flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left transition-colors ${
                              open ? "bg-inset/70" : "hover:bg-hover/40"
                            }`}
                          >
                            <span
                              className={`mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border text-micro font-semibold tabular-nums transition-colors ${
                                open
                                  ? "border-cta-bd bg-cta text-cta-text"
                                  : "border-hairline bg-canvas text-l1"
                              }`}
                            >
                              {selectedTeam.source === "role" ? m.avatar : i + 1}
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="flex items-center justify-between gap-2">
                                <span className="truncate font-semibold text-l1">{m.name}</span>
                                <span className="flex shrink-0 items-center gap-1.5">
                                  {selectedTeam.source === "role" && (
                                    <span
                                      className={`rounded px-1.5 py-0.5 text-micro ${
                                        m.expertRole === "specialist"
                                          ? "bg-cta/10 text-cta"
                                          : "bg-inset text-l3"
                                      }`}
                                    >
                                      {m.expertRole === "specialist" ? "动手" : "只读"}
                                    </span>
                                  )}
                                  {m.humanTaskTitles.length > 0 && (
                                    <span
                                      className="text-micro text-l3"
                                      title="中途要你动手的事项"
                                    >
                                      要你动手 {m.humanTaskTitles.length}
                                    </span>
                                  )}
                                  <ChevronDown
                                    size={12}
                                    strokeWidth={1.8}
                                    aria-hidden="true"
                                    className={`text-l4 transition-transform ${open ? "rotate-180" : ""}`}
                                  />
                                </span>
                              </span>
                              <span className="mt-0.5 block text-micro leading-4 text-l3">
                                {m.roleSummary}
                              </span>
                            </span>
                          </button>
                          {open && (
                            <div className="mb-2 ml-8 mr-1 mt-1 space-y-2 rounded-lg border border-hairline bg-canvas/75 p-2.5 text-micro">
                              {m.expectedArtifacts.length > 0 && (
                                <div>
                                  <p className="mb-1 font-medium text-l2">
                                    预期交出（共 {m.expectedArtifacts.length} 份）
                                  </p>
                                  <div className="flex flex-wrap items-center gap-1 text-l3">
                                    {m.expectedArtifacts.slice(0, 3).map((a) => (
                                      <code
                                        key={a}
                                        className="rounded bg-inset px-1.5 py-0.5 font-mono text-micro text-l2"
                                      >
                                        {a}
                                      </code>
                                    ))}
                                    {m.expectedArtifacts.length > 3 && <span>等</span>}
                                  </div>
                                </div>
                              )}
                              {m.skills.length > 0 && (
                                <p className="text-l4">技能：{m.skills.join("、")}</p>
                              )}
                              {selectedTeam.source === "role" ? (
                                <p className="border-t border-hairline pt-2 text-l3">
                                  边界：{m.neverLine}
                                </p>
                              ) : m.humanTaskTitles.length > 0 ? (
                                <div className="border-t border-hairline pt-2">
                                  <p className="mb-1 font-medium text-l2">中途要你动手</p>
                                  <ul className="space-y-0.5 text-l3">
                                    {m.humanTaskTitles.map((title, ti) => (
                                      <li key={title} className="flex items-start gap-1.5 leading-4">
                                        <span className="tabular-nums text-l4">{ti + 1}.</span>
                                        <span>{title}</span>
                                      </li>
                                    ))}
                                  </ul>
                                </div>
                              ) : (
                                <p className="border-t border-hairline pt-2 text-l4">
                                  本步无需额外人工操作，完成后审阅交出物即可。
                                </p>
                              )}
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ol>

                  {/* 科研团显示独立只读审稿人；项目岗位团显示协作方式说明 */}
                  <div className="mt-2.5 flex items-start gap-2.5 rounded-lg border border-dashed border-hairline bg-inset/40 px-2.5 py-2">
                    <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border border-hairline bg-canvas text-l3">
                      <Eye size={12} strokeWidth={1.8} aria-hidden="true" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block font-semibold text-l1">
                        {selectedTeam.source === "role" ? "协作方式" : reviewerHead(selectedTeam.reviewerLine)}
                      </span>
                      <span className="mt-0.5 block text-micro leading-4 text-l3">
                        {selectedTeam.source === "role" ? selectedTeam.reviewerLine : reviewerRest(selectedTeam.reviewerLine)}
                      </span>
                    </span>
                  </div>
                </section>

                {selectedTeam.globalSettings.length > 0 && (
                  <section className="border-t border-hairline pt-4">
                    <div className="mb-2.5 flex items-baseline justify-between gap-2">
                      <h4 className="text-micro font-medium text-l3">贯穿全程要你定</h4>
                      <span className="text-micro text-l4">建项目后可随时改</span>
                    </div>
                    <dl className="space-y-2 text-micro">
                      {selectedTeam.globalSettings.map((line) => {
                        const f = parseSettingLine(line);
                        return (
                          <div
                            key={line}
                            className="flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-3"
                          >
                            <dt className="shrink-0 font-medium text-l1 sm:w-28">{f.q}</dt>
                            <dd className="min-w-0 flex-1 leading-5 text-l3">
                              {f.options ? f.options.join(" · ") : f.hint}
                            </dd>
                          </div>
                        );
                      })}
                    </dl>
                  </section>
                )}

                {/* 成员共同边界 & 默认能自己办的事：岗位团仅展示并行边界，不串科研补检规则 */}
                <section className="space-y-1.5 border-t border-hairline pt-3">
                  <div>
                    <button
                      type="button"
                      aria-expanded={boundaryOpen}
                      onClick={() => setBoundaryOpen((v) => !v)}
                      className="flex w-full items-center justify-between gap-2 rounded-md py-1 text-left text-micro text-l3 transition-colors hover:text-l1"
                    >
                      <span className="inline-flex min-w-0 items-center gap-1.5">
                        <ShieldCheck size={13} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l4" />
                        <span className="truncate">
                          {selectedTeam.source === "role"
                            ? "团队共同边界：只读不改文件，写回与合并由你拍板"
                            : "每位负责人不做什么：只改本步产物，重大决定必先问你"}
                        </span>
                      </span>
                      <ChevronDown
                        size={12}
                        strokeWidth={1.8}
                        aria-hidden="true"
                        className={`shrink-0 text-l4 transition-transform ${boundaryOpen ? "rotate-180" : ""}`}
                      />
                    </button>
                    {boundaryOpen && (
                      <p className="mt-1 rounded-lg bg-inset/60 px-2.5 py-2 text-micro leading-4 text-l3">
                        {selectedTeam.source === "role" ? ROLE_TEAM_BOUNDARY_LINE : MEMBER_BOUNDARY_NEVER_LINE}
                      </p>
                    )}
                  </div>

                  {selectedTeam.source !== "role" && (
                    <div>
                      <button
                        type="button"
                        aria-expanded={autoOpen}
                        onClick={() => setAutoOpen((v) => !v)}
                        className="flex w-full items-center justify-between gap-2 rounded-md py-1 text-left text-micro text-l3 transition-colors hover:text-l1"
                      >
                        <span className="inline-flex min-w-0 items-center gap-1.5">
                          <Check size={13} strokeWidth={2} aria-hidden="true" className="shrink-0 text-l4" />
                          <span className="truncate">
                            默认能自己办的事（{DEFAULT_TEAM_AUTO_SUMMARY.length} 项）：补检、跟进与交前自查等
                          </span>
                        </span>
                        <ChevronDown
                          size={12}
                          strokeWidth={1.8}
                          aria-hidden="true"
                          className={`shrink-0 text-l4 transition-transform ${autoOpen ? "rotate-180" : ""}`}
                        />
                      </button>
                      {autoOpen && (
                        <ul className="mt-1 space-y-1.5 rounded-lg bg-inset/60 px-2.5 py-2">
                          {DEFAULT_TEAM_AUTO_SUMMARY.map((line) => (
                            <li key={line} className="flex gap-1.5 text-micro leading-4 text-l2">
                              <Check size={12} strokeWidth={2} aria-hidden="true" className="mt-0.5 shrink-0 text-l4" />
                              <span>{line}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </section>
              </div>

              {/* 底部固定操作栏：内置团与我的团统一收口在此 */}
              <div className="shrink-0 border-t border-hairline bg-strip/70 px-4 py-3">
                {teamTarget ? (
                  <button
                    type="button"
                    disabled={targetBusy}
                    onClick={() => void applyToTarget(selectedTeam)}
                    className={`${primaryActionClass} w-full`}
                  >
                    请进「{teamTarget.name}」
                  </button>
                ) : (
                  <div className="space-y-2">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => openTeamNewProject(selectedTeam)}
                        className={`${primaryActionClass} flex-1`}
                      >
                        用这个团开项目
                      </button>
                      <button
                        type="button"
                        onClick={() => setExistingProjectTeam(selectedTeam)}
                        className={`${secondaryActionClass} shrink-0`}
                      >
                        请进已有项目
                      </button>
                    </div>
                    <button
                      type="button"
                      data-team-open-desk="1"
                      onClick={() => {
                        requestOpenCollabDeskWithTeam(selectedTeam.id);
                        useAppStore.getState().setPage("terminal");
                      }}
                      className="w-full rounded-lg border border-hairline bg-canvas px-3 py-1.5 text-xs text-l2 transition-colors hover:border-field hover:bg-hover hover:text-l1"
                      title="在运行页把这套专家团直接摆成 2～4 栏并排独立对话并开启跨栏指挥"
                    >
                      直接摆上多栏协作桌（2～4 栏并排对话）
                    </button>
                  </div>
                )}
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
            const applied = existingProjectTeam;
            setExistingProjectTeam(null);
            enterProjectAfterTeam(path, applied);
          }}
        />
      )}
    </PageFrame>
  );
}
