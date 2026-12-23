import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  GitBranch,
  House,
  Search,
  Sparkles,
  Star,
  TriangleAlert,
} from "lucide-react";
import { selectHiddenProfiles, useAppStore } from "../store";
import { toast } from "../toast";
import {
  AGENTS,
  type AgentCapabilitiesDto,
  type CodingOverviewDto,
  type ComboSurfaceDto,
  type DetectResult,
  type ModelCapabilityDto,
  type ProjectDto,
  type ScheduleDto,
  type TaskDto,
} from "../types";
import { ghostActionClass, secondaryActionClass } from "./PageFrame";
import AgentIcon from "./AgentIcon";
import EffortMark from "./EffortMark";
import { effortDepth } from "../effort-depth";
import {
  PERMISSION_TIERS,
  PermissionGlyph,
  confirmPermissionChoice,
} from "./ChatPermissionBadge";
import { modelCapsLabel } from "../model-caps-label";
import {
  DIRECT_API_AGENT_ID,
  DIRECT_GATEWAY_PREFIX,
  directGatewaySlotProfiles,
} from "../ai-profile-choice";
import { clipBounds, pickPopoverSide, popoverRoom } from "../popover-side";
import {
  buildProjectAgentRoster,
  currentProfileLine,
  MEMBER_TASK_KINDS,
  MEMBER_TASK_LABELS,
  memberTaskSlotKey,
  normalizeBindingPermissionTier,
  parseStepSlotKey,
  projectAgentsEmptyWorkHint,
  projectAgentLaunch,
  projectDefaultPreset,
  resolveProfileModel,
  selectedProjectAgentProfile,
  taskBindingLaunch,
  READER_BINDING_SLOT,
  CHAT_BINDING_SLOT,
  DISCUSS_BINDING_SLOT,
  ASSISTANT_BINDING_SLOT,
  REVIEWER_BINDING_SLOT,
  stepSlotKey,
  type BindingPermissionTier,
  type MemberTaskKind,
  type ProjectAgentBinding,
  type ProjectAgentProfile,
  type ProjectAgentRow,
} from "../project-agents";
import { declaredTaskKindsForMode, isDeclaredTask, taskStatusLabel } from "../project-tasks";
import { normalizeWorkMode } from "../work-mode";
import { schedulesForProject } from "../schedule-tasks";
import { IS_WINDOWS } from "../hotkeys";
import { confirmDialog, confirmDialogOpen } from "./ConfirmDialog";
import { headlessWriteBlocked } from "../agent-caps";
import { isLitWatchSkill } from "../schedule-skill";
import { usePolling } from "../polling";
import DelegationSettings from "./DelegationSettings";
import { isReviewerInspectAgent } from "../reviewer";
import AddExpertModal from "./AddExpertModal";
import {
  canAddMoreExperts,
  expertRoleLabel,
  expertSlotKey,
  MAX_PROJECT_EXPERTS,
  type ExpertDto,
} from "../experts";
import { ASSISTANT_WORK_SLOT, unattendedComplianceNotice } from "../p5-group";
import { configExtras, resolveEffectiveConfig, type ConfigMember } from "../effective-config";
import { useLastRunLines } from "../use-last-run-lines";

const EMPTY_AGENTS: DetectResult[] = [];

export default function ProjectAgentsView({
  project,
  onProjectChanged,
  onOpenGoals,
  onError,
  chatOnly = false,
}: {
  project: ProjectDto;
  onProjectChanged: (project: ProjectDto) => void;
  onOpenGoals?: () => void;
  onError: (message: string) => void;
  /** 对话文件夹（附录 B）：只留项目默认与对话槽，不出项目助手、沉浸阅读、目标、步骤成员、开工 */
  chatOnly?: boolean;
}) {
  const profiles = useAppStore((state) => state.profiles);
  const gateways = useAppStore((state) => state.gateways);
  const directGwSlotProfiles = useMemo<SlotEligibleProfile[]>(
    () =>
      directGatewaySlotProfiles(gateways).map((g) => ({
        id: g.id,
        agent: g.agent,
        name: g.name,
        models: g.models,
        gatewayId: g.gatewayId,
      })),
    [gateways],
  );
  const agents = useAppStore((state) => state.agents ?? EMPTY_AGENTS);
  const hiddenProfiles = useAppStore(selectHiddenProfiles);
  const setPage = useAppStore((state) => state.setPage);
  const [saving, setSaving] = useState(false);
  const [defaultAgent, setDefaultAgent] = useState(project.defaultAgent ?? "");
  const [defaultProfiles, setDefaultProfiles] = useState<Record<string, string>>(
    project.defaultProfiles ?? {},
  );
  const [defaultModels, setDefaultModels] = useState<Record<string, string>>(
    project.defaultModels ?? {},
  );
  const [defaultPresets, setDefaultPresets] = useState<NonNullable<ProjectDto["defaultPresets"]>>(
    project.defaultPresets ?? {},
  );
  const [taskBindings, setTaskBindings] = useState<NonNullable<ProjectDto["taskBindings"]>>(
    project.taskBindings ?? {},
  );
  const [tasks, setTasks] = useState<TaskDto[]>([]);
  const [schedules, setSchedules] = useState<ScheduleDto[]>([]);
  const [worktrees, setWorktrees] = useState<
    { key: string; label: string; isPrimary: boolean }[]
  >([]);
  const [scheduleCaps, setScheduleCaps] = useState<Record<string, AgentCapabilitiesDto>>({});
  const [experts, setExperts] = useState<ExpertDto[]>([]);
  const [addExpertOpen, setAddExpertOpen] = useState(false);
  const [editingExpert, setEditingExpert] = useState<ExpertDto | null>(null);

  const loadExperts = useCallback(async () => {
    try {
      const list = await invoke<ExpertDto[]>("experts_list", { projectRoot: project.path });
      setExperts(list);
    } catch {
      setExperts([]);
    }
  }, [project.path]);

  useEffect(() => {
    void loadExperts();
  }, [loadExperts]);

  useEffect(() => {
    setDefaultAgent(project.defaultAgent ?? "");
    setDefaultProfiles(project.defaultProfiles ?? {});
    setDefaultModels(project.defaultModels ?? {});
    setDefaultPresets(project.defaultPresets ?? {});
    setTaskBindings(project.taskBindings ?? {});
  }, [project.defaultAgent, project.defaultModels, project.defaultPresets, project.defaultProfiles, project.taskBindings]);

  const taskKinds = useMemo(
    () => declaredTaskKindsForMode(project.workMode),
    [project.workMode],
  );

  const loadTasks = useCallback(async () => {
    if (taskKinds.size === 0) {
      setTasks([]);
      return;
    }
    try {
      const next = await invoke<TaskDto[]>("task_list", { projectRoot: project.path });
      setTasks(next);
    } catch (reason) {
      onError(`读取目标失败：${String(reason)}`);
    }
  }, [onError, project.path, taskKinds]);

  useEffect(() => {
    void loadTasks();
  }, [loadTasks, taskKinds]);
  usePolling(() => loadTasks(), taskKinds.size === 0 ? null : 2500);

  useEffect(() => {
    let cancelled = false;
    invoke<ScheduleDto[]>("list_schedules")
      .then((list) => {
        if (!cancelled) setSchedules(schedulesForProject(list, project.path, IS_WINDOWS));
      })
      .catch(() => {
        if (!cancelled) setSchedules([]);
      });
    return () => {
      cancelled = true;
    };
  }, [project.path]);

  useEffect(() => {
    if (normalizeWorkMode(project.workMode) !== "coding") {
      setWorktrees([]);
      return;
    }
    let cancelled = false;
    invoke<CodingOverviewDto>("coding_overview", { repoPath: project.path })
      .then((overview) => {
        if (cancelled) return;
        setWorktrees(
          (overview.worktrees ?? []).map((tree) => ({
            key: tree.path,
            label: tree.isPrimary ? "主仓" : tree.branch || tree.path,
            isPrimary: Boolean(tree.isPrimary),
          })),
        );
      })
      .catch(() => {
        if (!cancelled) setWorktrees([]);
      });
    return () => {
      cancelled = true;
    };
  }, [project.path, project.workMode]);

  useEffect(() => {
    let cancelled = false;
    invoke<AgentCapabilitiesDto[]>("agent_capabilities")
      .then((list) => {
        if (!cancelled) {
          setScheduleCaps(Object.fromEntries(list.map((item) => [item.agent, item])));
        }
      })
      .catch(() => {
        if (!cancelled) setScheduleCaps({});
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const roster = useMemo(
    () =>
      buildProjectAgentRoster({
        catalog: AGENTS,
        profiles,
        hiddenProfileIds: hiddenProfiles,
        defaultAgent,
        defaultProfiles,
        defaultModels,
        tasks,
        taskKinds,
        workMode: project.workMode,
      }),
    [defaultAgent, defaultModels, defaultProfiles, hiddenProfiles, profiles, project.workMode, taskKinds, tasks],
  );

  async function saveAgent(agent: string) {
    setSaving(true);
    try {
      await invoke("set_project_default_agent", {
        projectRoot: project.path,
        agent: agent || null,
      });
      setDefaultAgent(agent);
      onProjectChanged({
        ...project,
        defaultAgent: agent || null,
        defaultProfiles,
        defaultModels,
        defaultPresets,
      });
    } catch (reason) {
      onError(`保存项目默认 Agent 失败：${String(reason)}`);
    } finally {
      setSaving(false);
    }
  }

  async function saveProfile(agent: string, profileId: string, modelId: string) {
    if (!agent) return;
    setSaving(true);
    const next = { ...defaultProfiles };
    if (profileId) next[agent] = profileId;
    else delete next[agent];
    const nextModels = { ...defaultModels };
    if (profileId && modelId) nextModels[agent] = modelId;
    else delete nextModels[agent];
    try {
      await invoke("set_project_default_profile", {
        projectRoot: project.path,
        agent,
        profileId: profileId || null,
        model: modelId || null,
      });
      setDefaultProfiles(next);
      setDefaultModels(nextModels);
      onProjectChanged({
        ...project,
        defaultAgent: defaultAgent || null,
        defaultProfiles: next,
        defaultModels: nextModels,
        defaultPresets,
      });
    } catch (reason) {
      onError(`保存默认配置失败：${String(reason)}`);
    } finally {
      setSaving(false);
    }
  }

  /** 项目默认给这家的思考强度与权限预设（2026-11-20）；两项都空即撤 */
  async function savePreset(agent: string, effort: string | null, permissionTier: BindingPermissionTier | null) {
    if (!agent) return;
    setSaving(true);
    const tier = permissionTier && permissionTier !== "discuss" ? permissionTier : null;
    const next = { ...defaultPresets };
    if (effort || tier) {
      next[agent] = { ...(effort ? { effort } : {}), ...(tier ? { permissionTier: tier } : {}) };
    } else {
      delete next[agent];
    }
    try {
      await invoke("set_project_default_preset", {
        projectRoot: project.path,
        agent,
        effort,
        permissionTier: tier,
      });
      setDefaultPresets(next);
      onProjectChanged({
        ...project,
        defaultAgent: defaultAgent || null,
        defaultProfiles,
        defaultModels,
        defaultPresets: next,
      });
    } catch (reason) {
      onError(`保存项目默认预设失败：${String(reason)}`);
    } finally {
      setSaving(false);
    }
  }

  /** 槽位专属绑定：某个固定用途不吃项目默认，单独指一条连接+模型，并可预设思考强度与权限档位（agent 跟着连接走）。
      槽位清单与后端 PROJECT_AGENT_BINDING_SLOTS 同源 */
  async function saveSlotBinding(
    slot: string,
    profileId: string,
    modelId: string,
    effort?: string | null,
    permissionTier?: BindingPermissionTier | null,
  ) {
    const cleanEffort = profileId ? (effort?.trim() || null) : null;
    const cleanPerm = profileId ? (normalizeBindingPermissionTier(permissionTier) ?? null) : null;
    setSaving(true);
    try {
      await invoke("set_project_agent_binding", {
        projectRoot: project.path,
        slot,
        profileId: profileId || null,
        model: modelId || null,
        effort: cleanEffort,
        permissionTier: cleanPerm,
      });
      const next = { ...taskBindings };
      if (profileId) {
        next[slot] = {
          profile: profileId,
          model: modelId || null,
          ...(cleanEffort ? { effort: cleanEffort } : {}),
          ...(cleanPerm ? { permissionTier: cleanPerm } : {}),
        };
      } else {
        delete next[slot];
      }
      setTaskBindings(next);
      onProjectChanged({ ...project, taskBindings: next });
      // 生效时机披露（用户自然预期「切换立即生效」，实际在跑会话沿用原 Agent、
      // 下次开工/继续才用新值）：保存回执带一句，免得自己去发现
      if (slot.startsWith("step:")) {
        toast(
          profileId
            ? "已存为本步骤默认：正在跑的会话不受影响，下次开工 / 继续生效"
            : "已清除本步骤默认：这一步回到跟随项目默认（下次启动生效）",
        );
      }
    } catch (reason) {
      onError(`保存专属绑定失败：${String(reason)}`);
    } finally {
      setSaving(false);
    }
  }

  /** 移出项目：先确认（说明一起删、找不回来）；后端顺带清掉他那一格的连接绑定，这里同步本地 */
  async function removeExpert(exp: ExpertDto) {
    const ok = await confirmDialog(
      `移除专家「${exp.name}」？\n\n他的说明会一起删掉，找不回来；内置的专家以后可以再添加。`,
      { danger: true, confirmText: "移除" },
    );
    if (!ok) return;
    try {
      await invoke("experts_delete", { projectRoot: project.path, id: exp.id });
      const slot = expertSlotKey(exp.id);
      if (taskBindings[slot]) {
        const next = { ...taskBindings };
        delete next[slot];
        setTaskBindings(next);
        onProjectChanged({ ...project, taskBindings: next });
      }
    } catch (reason) {
      toast(`移除失败：${String(reason)}`, "error");
    }
    void loadExperts();
  }

  const scheduleProfiles = useMemo(() => {
    const bound = new Set(
      schedules.map((item) => item.profileId).filter((id): id is string => Boolean(id)),
    );
    return profiles
      .filter((profile) => !hiddenProfiles.includes(profile.id) || bound.has(profile.id))
      .filter(
        (profile) =>
          !headlessWriteBlocked(scheduleCaps[profile.agent]?.headlessWrite) ||
          bound.has(profile.id),
      );
  }, [hiddenProfiles, profiles, scheduleCaps, schedules]);

  async function reloadSchedules() {
    const list = await invoke<ScheduleDto[]>("list_schedules");
    setSchedules(schedulesForProject(list, project.path, IS_WINDOWS));
  }

  /** 定时任务各自一条连接，写回 schedules.json，不进项目槽位。 */
  async function saveScheduleLaunch(item: ScheduleDto, profileId: string, modelId: string) {
    const picked = profiles.find((profile) => profile.id === profileId);
    if (picked) {
      const blocked = headlessWriteBlocked(scheduleCaps[picked.agent]?.headlessWrite);
      if (blocked) {
        onError(blocked);
        return;
      }
    }
    setSaving(true);
    try {
      await invoke("update_schedule", {
        id: item.id,
        patch: { profileId, model: modelId },
      });
      if (profileId && !isLitWatchSkill(item.skill)) {
        try {
          await invoke("ensure_schedule_skill_distributed", {
            skill: item.skill,
            profileId,
          });
        } catch (reason) {
          await reloadSchedules();
          onError(`运行配置已保存，但技能分发失败：${String(reason)}`);
          return;
        }
      }
      await reloadSchedules();
    } catch (reason) {
      onError(`保存定时任务配置失败：${String(reason)}`);
    } finally {
      setSaving(false);
    }
  }

  async function saveGoalLaunch(goal: TaskDto, profileId: string, modelId: string) {
    const agent = profileId
      ? (profiles.find((item) => item.id === profileId)?.agent ?? "")
      : "";
    setSaving(true);
    try {
      await invoke("task_set_launch", {
        id: goal.id,
        agent: agent || null,
        profileId: profileId || null,
        model: modelId || null,
      });
      await loadTasks();
    } catch (reason) {
      onError(String(reason));
    } finally {
      setSaving(false);
    }
  }

  async function clearAllBindings() {
    const slots = Object.keys(taskBindings).filter(
      (slot) =>
        slot === CHAT_BINDING_SLOT ||
        slot === DISCUSS_BINDING_SLOT ||
        slot === ASSISTANT_BINDING_SLOT ||
        slot === ASSISTANT_WORK_SLOT ||
        slot === READER_BINDING_SLOT ||
        slot.startsWith("step:"),
    );
    if (slots.length === 0) return;
    const ok = await confirmDialog(
      "主对话与只读诊断、科研步骤上单独指定的连接都会清掉，之后都跟随项目默认。审稿人、专家与定时任务不变。",
      { confirmText: "全部跟随默认" },
    );
    if (!ok) return;
    setSaving(true);
    try {
      for (const slot of slots) {
        await invoke("set_project_agent_binding", {
          projectRoot: project.path,
          slot,
          profileId: null,
          model: null,
          effort: null,
          permissionTier: null,
        });
      }
      const next = { ...taskBindings };
      for (const slot of slots) delete next[slot];
      setTaskBindings(next);
      onProjectChanged({ ...project, taskBindings: next });
    } catch (reason) {
      onError(`清除专属绑定失败：${String(reason)}`);
    } finally {
      setSaving(false);
    }
  }

  const discussBinding = taskBindings[DISCUSS_BINDING_SLOT];
  const assistantBinding = taskBindings[ASSISTANT_BINDING_SLOT];

  const assistantSlotProfiles = useMemo(
    () => [
      ...directGwSlotProfiles,
      ...profiles.filter((p) => !hiddenProfiles.includes(p.id) || p.id === assistantBinding?.profile),
    ],
    [directGwSlotProfiles, profiles, hiddenProfiles, assistantBinding?.profile],
  );

  // 流程步骤清单（步骤组数据源）：步骤在 project.toml，ProjectDto 不带——挂载读一次，
  // 读不到/无步骤不渲染步骤组（专属绑定区只留固定用途）。步骤组展开态组件内不持久化
  const [pipelineSteps, setPipelineSteps] = useState<
    { name: string; skills: string[]; workspaceName: string }[] | null
  >(null);
  useEffect(() => {
    let cancelled = false;
    invoke<{ config: { steps: { name: string; skills?: string[]; workspaceName?: string }[] } }>("read_project_config", {
      path: project.path,
    })
      .then((read) => {
        if (!cancelled) setPipelineSteps(read.config.steps.map((x) => ({ name: x.name, skills: x.skills ?? [], workspaceName: x.workspaceName ?? "" })));
      })
      .catch(() => {
        if (!cancelled) setPipelineSteps([]);
      });
    return () => {
      cancelled = true;
    };
  }, [project.path]);

  /** 步骤槽行数据：cfg 步骤逐行 + 悬空坏行（含 step:<旧步骤> 与 step:<旧步骤>#<子任务>）。
   *  无步骤但有 step:* 槽时组仍出现只列坏行（可清）；摘要含失效计数，常显组头 */
  const stepRows = useMemo(() => {
    const rows: {
      slot: string;
      stepName: string;
      skills: string[];
      stale: boolean;
      staleTask?: MemberTaskKind | null;
    }[] = [];
    const loaded = pipelineSteps !== null; // null=加载中/读失败：不做 stale 判定（防误标）
    const names = new Set((pipelineSteps ?? []).map((x) => x.name));
    for (const st of pipelineSteps ?? []) {
      rows.push({
        slot: stepSlotKey(st.name),
        stepName: st.name,
        skills: st.skills,
        stale: false,
      });
    }
    if (loaded) {
      for (const slot of Object.keys(taskBindings)) {
        const parsed = parseStepSlotKey(slot);
        if (parsed && !names.has(parsed.stepName)) {
          rows.push({
            slot,
            stepName: parsed.task
              ? `${parsed.stepName} · ${MEMBER_TASK_LABELS[parsed.task]}`
              : parsed.stepName,
            skills: [],
            stale: true,
            staleTask: parsed.task,
          });
        }
      }
    }
    return rows;
  }, [pipelineSteps, taskBindings]);
  const [expandedMembers, setExpandedMembers] = useState<Record<string, boolean>>({});
  const [showSubTaskOverrides, setShowSubTaskOverrides] = useState(false);
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const boundStepCount = stepRows.filter(
    (r) =>
      !r.stale &&
      (Boolean(taskBindings[r.slot]) ||
        MEMBER_TASK_KINDS.some((k) => Boolean(taskBindings[memberTaskSlotKey(r.stepName, k)]))),
  ).length;
  const staleStepCount = stepRows.filter((r) => r.stale).length;
  const workMode = normalizeWorkMode(project.workMode);
  const showStepGroup =
    !chatOnly &&
    workMode === "research" &&
    ((pipelineSteps ?? []).length > 0 || staleStepCount > 0);
  const goals = tasks.filter(
    (task) => !task.archivedAt && taskKinds.has(task.kind) && isDeclaredTask(task),
  );
  const showGoals =
    !chatOnly &&
    (workMode === "office" ||
      (workMode === "research" &&
        (goals.length > 0 || (pipelineSteps !== null && pipelineSteps.length === 0))));
  // 与 clearAllBindings 清掉的槽位集合严格一致，避免按钮亮着点下去却无事发生
  const hasExclusiveBinding = Object.keys(taskBindings).some(
    (slot) =>
      slot === CHAT_BINDING_SLOT ||
      slot === DISCUSS_BINDING_SLOT ||
      slot === ASSISTANT_BINDING_SLOT ||
      slot === ASSISTANT_WORK_SLOT ||
      slot === READER_BINDING_SLOT ||
      slot.startsWith("step:"),
  );
  const inherited = useMemo(() => {
    const launch = projectAgentLaunch(profiles, defaultAgent, defaultProfiles, defaultModels);
    // 没设项目默认时如实说「开始时再选」（2026-11-05 用户：满屏「跟随项目默认」看不出到底用谁）；
    // 设了就写出它解析到的那家，「跟随项目默认」只在第二行说一次，卡片右上角不再另挂标签
    if (!launch) {
      return {
        agentId: null as string | null,
        profileId: null as string | null,
        line: "还没设项目默认",
        detail: "开始或开对话时再选",
      };
    }
    const agentLabel = AGENTS.find((agent) => agent.id === launch.agentId)?.label ?? launch.agentId;
    const profile = profiles.find((item) => item.id === launch.profileId);
    return {
      agentId: launch.agentId,
      profileId: launch.profileId,
      line: `${agentLabel} · ${profile?.name ?? "连接"}`,
      detail: `${launch.model || "CLI 默认"} · 跟随项目默认`,
    };
  }, [defaultAgent, defaultModels, defaultProfiles, profiles]);

  const lastRuns = useLastRunLines(chatOnly ? null : project.path, profiles);
  /** 卡片最下面一行：选中的连接之外，实际还会带上什么（思考、权限、技能） */
  const extrasOf = (member: ConfigMember, skills: readonly string[]) =>
    configExtras(
      resolveEffectiveConfig(member, { defaultAgent, defaultProfiles, defaultModels, defaultPresets, taskBindings }, profiles, gateways),
      { readonly: member.kind === "advisor", skills, tierLabel: (id) => PERMISSION_TIERS.find((t) => t.id === id)?.label },
    );
  /** 没钉连接的定时任务实际会用什么（与后端 scheduler::pick_project_default 同口径，
   *  2026-10-17）：项目默认那家能无头写盘就跟随项目默认；不能、或项目没设默认，
   *  运行时回落设置页 AI 专用配置 / 最近用过的连接。 */
  const scheduleFallback = useMemo(() => {
    const launch = projectAgentLaunch(profiles, defaultAgent, defaultProfiles, defaultModels);
    if (!launch) {
      return {
        agentId: null as string | null,
        tag: "自动",
        line: "运行时再决定",
        detail: "设置页 AI 专用配置，或最近用过的连接",
        option: "自动",
      };
    }
    if (headlessWriteBlocked(scheduleCaps[launch.agentId]?.headlessWrite)) {
      return {
        agentId: null as string | null,
        tag: "自动",
        line: "项目默认不能用于定时任务",
        detail: "运行时改用设置页 AI 专用配置或最近用过的连接",
        option: "自动",
      };
    }
    return {
      agentId: inherited.agentId,
      tag: "",
      line: inherited.line,
      detail: inherited.detail,
      option: "项目默认",
    };
  }, [defaultAgent, defaultModels, defaultProfiles, profiles, scheduleCaps, inherited]);

  /** 步骤槽与声明目标可选连接（停用尊重 + 绑定项保留） */
  const stepSlotProfiles = useMemo(() => {
    const boundIds = new Set(
      [
        ...stepRows.map((r) => taskBindings[r.slot]?.profile),
        ...goals.map((goal) => goal.profileId),
        ...Object.entries(taskBindings)
          .filter(([slot]) => slot.startsWith("expert:"))
          .map(([, b]) => b?.profile),
      ].filter((id): id is string => Boolean(id)),
    );
    return profiles.filter((p) => !hiddenProfiles.includes(p.id) || boundIds.has(p.id));
  }, [goals, profiles, hiddenProfiles, stepRows, taskBindings]);

  const defaultRow = useMemo(
    () => roster.rows.find((row) => row.isProjectDefault) ?? null,
    [roster.rows],
  );
  const otherRows = useMemo(() => {
    const priorityOrder = ["claude-code", "codex", "kimi", "agy", "gemini"];
    const rankOf = (row: (typeof roster.rows)[number]) => {
      if (row.works.length > 0 || Boolean(defaultProfiles[row.agentId])) return -10;
      const p = priorityOrder.indexOf(row.agentId);
      return p >= 0 ? p : 100;
    };
    return roster.rows
      .filter((row) => !row.isProjectDefault)
      .slice()
      .sort((a, b) => rankOf(a) - rankOf(b));
  }, [defaultProfiles, roster.rows]);
  // 候选 ≤5 家时单行胶囊即可放下（省去「更多 1 家」伪收纳）；>5 家时只露前 4 家常用 CLI，其余收进「更多 N 家」浮层
  const inlineOtherRows = useMemo(
    () => (otherRows.length <= 5 ? otherRows : otherRows.slice(0, 4)),
    [otherRows],
  );
  const overflowOtherRows = useMemo(
    () => (otherRows.length <= 5 ? [] : otherRows.slice(4)),
    [otherRows],
  );
  const defaultSelectedProfile = defaultRow
    ? selectedProjectAgentProfile(defaultRow)
    : undefined;
  const rowsWithWorks = useMemo(
    () => roster.rows.filter((row) => row.works.length > 0),
    [roster.rows],
  );

  // 底部「定时任务」折叠栏计数：仅项目有定时任务时才展示，有失效连接时自动展开
  const scheduleCustomCount = schedules.filter((item) => Boolean(item.profileId)).length;
  const scheduleStaleCount = schedules.filter(
    (item) => Boolean(item.profileId) && !profiles.some((p) => p.id === item.profileId),
  ).length;
  const isSchedulesOpen = schedulesOpen || scheduleStaleCount > 0;

  return (
    <section aria-label="本项目用哪家 Agent">
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="text-sm font-medium text-l1">本项目用哪家 Agent</h2>
        <button
          type="button"
          className={`${ghostActionClass} shrink-0`}
          disabled={saving || !hasExclusiveBinding}
          onClick={() => void clearAllBindings()}
          title="主对话与只读诊断、科研步骤上单独指定的连接都清掉，改回跟随项目默认"
        >
          全部跟随项目默认
        </button>
      </div>
      {roster.rows.length === 0 ? (
        <div className="ccode-well flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-4 text-xs">
          <p className="text-l3">
            还没有可用连接。
            <button
              type="button"
              className="ml-1 text-l2 underline-offset-2 hover:text-l1 hover:underline"
              onClick={() => setPage("profiles")}
            >
              去连接页
            </button>
          </p>
          <button
            type="button"
            aria-label="管理连接"
            className={`${ghostActionClass} shrink-0 gap-1`}
            onClick={() => setPage("profiles")}
          >
            连接页
            <ArrowUpRight size={13} aria-hidden="true" />
          </button>
        </div>
      ) : (
        <div
          aria-label="项目 Agent 名册"
          className={`ccode-well rounded-xl p-4 ${
            defaultRow ? "ring-1 ring-cta-bd/35" : ""
          }`}
        >
          {defaultRow ? (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <AgentIcon agent={defaultRow.agentId} label={defaultRow.label} size={16} className="mt-1" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-base font-semibold text-l1">
                      {defaultRow.label}
                    </h3>
                    <span className="ccode-bound-pill inline-flex h-6 shrink-0 items-center gap-1 rounded-full px-2.5 text-micro font-medium">
                      <Star size={11} fill="currentColor" aria-hidden="true" />
                      项目默认
                    </span>
                    {defaultSelectedProfile ? (
                      <>
                        <span className="min-w-0 truncate font-mono text-xs text-l2">
                          {defaultSelectedProfile.name} / {defaultSelectedProfile.model}
                        </span>
                        <DefaultPresetChips
                          agents={agents}
                          agentId={defaultRow.agentId}
                          preset={projectDefaultPreset(defaultPresets, defaultRow.agentId)}
                        />
                      </>
                    ) : (
                      <button
                        type="button"
                        className={ghostActionClass}
                        onClick={() => setPage("profiles")}
                      >
                        还没有连接
                      </button>
                    )}
                  </div>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {defaultRow.profiles.length > 0 ? (
                  <DefaultModelMenu
                    key={defaultRow.agentId}
                    row={defaultRow}
                    preset={projectDefaultPreset(defaultPresets, defaultRow.agentId)}
                    disabled={saving}
                    onPick={(profileId, modelId) =>
                      void saveProfile(defaultRow.agentId, profileId, modelId)
                    }
                    onPreset={(effort, tier) => void savePreset(defaultRow.agentId, effort, tier)}
                    onClearDefault={() => void saveAgent("")}
                    onAdd={() => setPage("profiles")}
                  />
                ) : (
                  <button
                    type="button"
                    disabled={saving}
                    aria-label={`取消 ${defaultRow.label} 的项目默认`}
                    className={ghostActionClass}
                    onClick={() => void saveAgent("")}
                  >
                    取消默认
                  </button>
                )}
                <button
                  type="button"
                  aria-label="管理连接"
                  className={`${ghostActionClass} shrink-0 gap-1`}
                  onClick={() => setPage("profiles")}
                >
                  连接页
                  <ArrowUpRight size={13} aria-hidden="true" />
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-l1">
                  还没设默认：点「开始」或开对话时再选
                </p>
                <p className="mt-1 text-xs text-l3">
                  点下方任一家设为本项目默认，项目的对话、步骤与未单独指定的入口都用它。
                </p>
              </div>
              <button
                type="button"
                aria-label="管理连接"
                className={`${ghostActionClass} shrink-0 gap-1`}
                onClick={() => setPage("profiles")}
              >
                连接页
                <ArrowUpRight size={13} aria-hidden="true" />
              </button>
            </div>
          )}

          {otherRows.length > 0 && (
            <div className="mt-3 flex items-start gap-2 border-t border-hairline pt-2.5">
              <span className="shrink-0 leading-7 text-xs text-l3">
                {defaultRow ? "切换默认到：" : "设为默认："}
              </span>
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                {inlineOtherRows.map((row) => {
                  const picked = selectedProjectAgentProfile(row);
                  return (
                    <button
                      key={row.agentId}
                      type="button"
                      disabled={saving}
                      aria-pressed={false}
                      aria-label={`将 ${row.label} 设为项目默认`}
                      title={
                        picked
                          ? `${row.label}（${picked.name} / ${picked.model}）— 点击设为本项目默认`
                          : `${row.label}（还没有连接）— 点击设为本项目默认`
                      }
                      onClick={() => void saveAgent(row.agentId)}
                      className="inline-flex h-7 max-w-full items-center gap-1.5 rounded-full bg-inset/80 px-2.5 text-xs font-medium text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
                    >
                      <AgentIcon agent={row.agentId} label={row.label} size={12} />
                      <span className="truncate">{row.label}</span>
                      {!picked && (
                        <span className="font-normal text-micro text-l4">· 还没有连接</span>
                      )}
                    </button>
                  );
                })}
                {overflowOtherRows.length > 0 && (
                  <MoreAgentsMenu
                    rows={overflowOtherRows}
                    disabled={saving}
                    onPick={(agentId) => void saveAgent(agentId)}
                  />
                )}
              </div>
            </div>
          )}

          {rowsWithWorks.length > 0 && (
            <ul className="mt-3 space-y-1.5 border-t border-hairline pt-2.5">
              {rowsWithWorks.flatMap((row) =>
                row.works.map((work) => (
                  <li key={work.id} className="flex min-w-0 items-center gap-2 text-xs">
                    <AgentIcon agent={row.agentId} label={row.label} size={12} />
                    <span className="shrink-0 text-micro text-l4">{row.label}</span>
                    {onOpenGoals ? (
                      <button
                        type="button"
                        className="min-w-0 flex-1 truncate text-left text-l2 hover:text-l1"
                        onClick={onOpenGoals}
                      >
                        {work.name}
                      </button>
                    ) : (
                      <span className="min-w-0 flex-1 truncate text-l2">{work.name}</span>
                    )}
                    <span className="shrink-0 text-micro text-l4">{work.statusLabel}</span>
                  </li>
                )),
              )}
            </ul>
          )}
        </div>
      )}

      {!chatOnly && (
        <div className="mt-8">
          <div className="mb-3">
            <SectionHeading
              title="主对话与只读诊断"
              hint={
                showStepGroup
                  ? "主对话、手机/飞书远控与只读诊断默认沿用的连接偏好；留空跟随项目默认。"
                  : `主对话、手机/飞书远控与只读诊断默认沿用的连接偏好（含起草${workMode === "coding" ? "开工单" : "派活单"}）；留空跟随项目默认。`
              }
            />
          </div>
          <ul className="grid grid-cols-1 items-start gap-2 md:grid-cols-2">
            <SlotCard
              label="主对话与只读诊断"
              hideLabel
              tag={assistantBinding ? "已指定" : ""}
              marked={Boolean(assistantBinding)}
              binding={assistantBinding}
              unboundAgentId={inherited.agentId}
              unboundProfileId={inherited.profileId}
              unboundLine={inherited.line}
              unboundDetail={inherited.detail}
              eligibleProfiles={assistantSlotProfiles}
              agents={agents}
              defaultProfiles={defaultProfiles}
              presetMode="assistant"
              note="推荐 Claude Code / Codex：能直接查项目文件和进度；其余按项目摘要作答"
              disabled={saving}
              onPick={(pid, mid, eff) =>
                void saveSlotBinding(ASSISTANT_BINDING_SLOT, pid, mid, eff, null)
              }
              onClear={() => void saveSlotBinding(ASSISTANT_BINDING_SLOT, "", "")}
              onAdd={() => setPage("profiles")}
            />
          </ul>
        </div>
      )}
      {workMode === "coding" && !chatOnly && (
        <div className="mt-8">
          <SectionHeading
            title="开工"
            hint="从工作树开工用上面的项目默认。不给每棵工作树单独绑 Agent。"
          />
          {worktrees.length > 0 && (
            <ul className="grid grid-cols-1 items-start gap-2 md:grid-cols-2">
              {worktrees.map((tree) => (
                <li key={tree.key} className="min-w-0 rounded-lg ccode-well p-3">
                  <div className="flex items-center gap-2">
                    {/* 与专属绑定 SlotCard 同一符号语言（2026-10-16 用户拍板弃 emoji 换专业线条）：
                        主仓=House（项目之家）、工作树=GitBranch（分支） */}
                    <span aria-hidden="true" className="shrink-0 text-l3">
                      {tree.isPrimary ? (
                        <House size={14} strokeWidth={1.8} />
                      ) : (
                        <GitBranch size={14} strokeWidth={1.8} />
                      )}
                    </span>
                    <h3 className="min-w-0 flex-1 truncate text-sm font-medium text-l1">{tree.label}</h3>
                    <span className="shrink-0 text-xs text-l4">项目默认</span>
                  </div>
                  <p className="mt-2 truncate px-2 text-xs font-medium text-l2">{inherited.line}</p>
                  {inherited.detail && (
                    <p className="truncate px-2 text-xs text-l3">{inherited.detail}</p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {showStepGroup && (
        <div className="mt-8">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <SectionHeading
              title="任务级偏好"
              hint={`${stepGroupSummary(
                (pipelineSteps ?? []).length,
                boundStepCount,
                staleStepCount,
              )} · 按步骤任务单独指定模型与权限，留空跟随项目默认`}
            />
            <button
              type="button"
              aria-pressed={showSubTaskOverrides}
              onClick={() => setShowSubTaskOverrides((v) => !v)}
              className="shrink-0 text-micro text-l4 transition-colors hover:text-l1 hover:underline"
              title="需要给某一步的私聊商量、分路执行、定时或研讨单独换模型时点此展开"
            >
              {showSubTaskOverrides ? "收起子任务细配" : "按子任务细配"}
            </button>
          </div>
          <ul className="grid grid-cols-1 items-start gap-2.5 md:grid-cols-2">
              {stepRows.map((row) => {
                const binding = taskBindings[row.slot];
                const memberLaunch = !row.stale
                  ? taskBindingLaunch(profiles, binding)
                  : null;
                const effAgentId = memberLaunch?.agentId ?? inherited.agentId;
                const effProfileId = memberLaunch?.profileId ?? inherited.profileId;
                const effProfile = effProfileId
                  ? profiles.find((p) => p.id === effProfileId)
                  : undefined;
                const effAgentLabel = effAgentId
                  ? (AGENTS.find((a) => a.id === effAgentId)?.label ?? effAgentId)
                  : null;
                const memberLine = effAgentLabel
                  ? `${effAgentLabel} · ${effProfile?.name ?? "连接"}`
                  : inherited.line;
                const memberDetail = memberLaunch?.model
                  ? memberLaunch.model
                  : inherited.detail;
                const subBindings = !row.stale
                  ? MEMBER_TASK_KINDS.filter((k) =>
                      Boolean(taskBindings[memberTaskSlotKey(row.stepName, k)]),
                    )
                  : [];
                const isExpanded = Boolean(expandedMembers[row.slot]);
                const legacyDiscussProfile = discussBinding
                  ? profiles.find((p) => p.id === discussBinding.profile)
                  : undefined;
                const legacyDiscussLabel = legacyDiscussProfile
                  ? `${AGENTS.find((a) => a.id === legacyDiscussProfile.agent)?.label ?? legacyDiscussProfile.agent} · ${legacyDiscussProfile.name}`
                  : null;
                // 仅在所选连接不支持后台自动跑时才轻提示一句，平时不再每张卡重复贴 3 枚灰标签
                const headlessWarning =
                  effAgentId && headlessWriteBlocked(scheduleCaps[effAgentId]?.headlessWrite)
                    ? "所选暂不支持后台自动跑，开工时会在终端打开"
                    : undefined;
                const showSubToggle =
                  !row.stale && (showSubTaskOverrides || subBindings.length > 0 || isExpanded);
                return (
                  <li key={row.slot} className="min-w-0 space-y-1.5">
                    <ul className="list-none">
                      <SlotCard
                        label={row.stepName}
                        tag={row.stale ? "已失效" : binding ? "已指定" : ""}
                        marked={Boolean(binding) && !row.stale}
                        stale={row.stale}
                        binding={binding}
                        unboundAgentId={row.stale ? null : inherited.agentId}
                        unboundProfileId={row.stale ? null : inherited.profileId}
                        unboundLine={row.stale ? "绑定已失效，可清除" : inherited.line}
                        unboundDetail={row.stale ? "" : inherited.detail}
                        note={row.stale ? undefined : [extrasOf({ kind: "step", name: row.stepName }, row.skills), lastRuns(row.stepName, pipelineSteps), headlessWarning].filter(Boolean).join("\n")}
                        eligibleProfiles={stepSlotProfiles}
                        agents={agents}
                        defaultProfiles={defaultProfiles}
                        presetMode="step"
                        disabled={saving || stepSlotProfiles.length === 0}
                        onPick={(pid, mid, eff, perm) => void saveSlotBinding(row.slot, pid, mid, eff, perm)}
                        onClear={() => void saveSlotBinding(row.slot, "", "")}
                        onAdd={() => setPage("profiles")}
                      />
                    </ul>
                    {showSubToggle && (
                      <div className="px-1">
                        <div className="flex items-center justify-end text-micro text-l4">
                          <button
                            type="button"
                            aria-expanded={isExpanded}
                            onClick={() =>
                              setExpandedMembers((prev) => ({
                                ...prev,
                                [row.slot]: !prev[row.slot],
                              }))
                            }
                            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
                          >
                            <ChevronDown
                              size={12}
                              strokeWidth={1.8}
                              className={`transition-transform ${isExpanded ? "rotate-180" : ""}`}
                              aria-hidden="true"
                            />
                            {subBindings.length > 0
                              ? `子任务覆写（${subBindings.length}）`
                              : "按任务单独指定"}
                          </button>
                        </div>
                        {isExpanded && (
                          <ul
                            aria-label={`${row.stepName} 的子任务覆写`}
                            className="mt-2 space-y-1.5 border-l border-hairline pl-2.5"
                          >
                            {MEMBER_TASK_KINDS.map((task) => {
                              const subSlot = memberTaskSlotKey(row.stepName, task);
                              const subBinding = taskBindings[subSlot];
                              const subPresetMode: SlotPresetMode =
                                task === "lane"
                                  ? "step"
                                  : task === "schedule"
                                    ? "none"
                                    : "discuss";
                              const subEligible =
                                task === "schedule"
                                  ? scheduleProfiles
                                  : task === "discuss" || task === "consult"
                                    ? [...directGwSlotProfiles, ...stepSlotProfiles]
                                    : stepSlotProfiles;
                              const subSchedProfile =
                                task === "schedule"
                                  ? (subBinding?.profile
                                      ? profiles.find((p) => p.id === subBinding.profile)
                                      : effProfile)
                                  : null;
                              const note =
                                task === "schedule"
                                  ? (unattendedComplianceNotice(subSchedProfile) ?? undefined)
                                  : task === "discuss" && !subBinding && legacyDiscussLabel
                                    ? `跟随干活（以前商量统一用 ${legacyDiscussLabel}，现改按成员走）`
                                    : undefined;
                              return (
                                <SlotCard
                                  key={subSlot}
                                  label={`${row.stepName} · ${MEMBER_TASK_LABELS[task]}`}
                                  tag={subBinding ? "已覆写" : "跟随干活"}
                                  marked={Boolean(subBinding)}
                                  binding={subBinding}
                                  unboundAgentId={effAgentId}
                                  unboundProfileId={effProfileId}
                                  unboundLine={`跟随干活 · ${memberLine}`}
                                  unboundDetail={memberDetail}
                                  defaultOptionLabel="跟随这位成员的干活连接"
                                  note={note}
                                  eligibleProfiles={subEligible}
                                  agents={agents}
                                  defaultProfiles={defaultProfiles}
                                  presetMode={subPresetMode}
                                  disabled={saving || subEligible.length === 0}
                                  onPick={(pid, mid, eff, perm) =>
                                    void saveSlotBinding(
                                      subSlot,
                                      pid,
                                      mid,
                                      subPresetMode === "none" ? null : eff,
                                      subPresetMode === "step" ? perm : null,
                                    )
                                  }
                                  onClear={() => void saveSlotBinding(subSlot, "", "")}
                                  onAdd={() => setPage("profiles")}
                                />
                              );
                            })}
                          </ul>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
        </div>
      )}
      {showGoals && (
        <div className="mt-8">
          <div className="mb-4">
            <SectionHeading
              title={
                workMode === "office"
                  ? "工作目标"
                  : (pipelineSteps ?? []).length > 0
                    ? "目标"
                    : "新建目标"
              }
              hint={
                workMode === "office"
                  ? "新建时用上面的项目默认。这里可以改这一条，不影响别的目标。"
                  : (pipelineSteps ?? []).length > 0
                    ? "科研步骤之外另建的目标。每条自己的连接，这里可以改。"
                    : "没有研究流程。新建时用上面的项目默认；这里可以改这一条。"
              }
            />
          </div>
          {goals.length > 0 && (
            <ul className="grid grid-cols-1 items-start gap-2 md:grid-cols-2">
              {goals.map((goal) => {
                // W2a 读侧坏行：目标钉住的连接已删——如实标「已失效」（可清除/换绑），
                // 不再把拍平清单第一条当「已指定」的伪当前（运行侧早已 fail-loud）
                const goalStale =
                  Boolean(goal.profileId) &&
                  !profiles.some((p) => p.id === goal.profileId);
                return (
                <SlotCard
                  key={goal.id}
                  label={goal.name}
                  tag={goalStale ? "已失效" : goal.agent || goal.profileId ? taskStatusLabel(goal.status) : "项目默认"}
                  marked={Boolean(goal.profileId) && !goalStale}
                  stale={goalStale}
                  binding={
                    goal.profileId && !goalStale
                      ? { profile: goal.profileId, model: goal.model }
                      : undefined
                  }
                  unboundAgentId={goalStale ? null : inherited.agentId}
                  unboundProfileId={goalStale ? null : inherited.profileId}
                  unboundLine={goalStale ? "连接已删除，可清除或换绑" : inherited.line}
                  unboundDetail={goalStale ? "" : inherited.detail}
                  eligibleProfiles={stepSlotProfiles}
                  agents={agents}
                  defaultProfiles={defaultProfiles}
                  presetMode="none"
                  disabled={saving || goal.status === "running" || stepSlotProfiles.length === 0}
                  onPick={(pid, mid) => void saveGoalLaunch(goal, pid, mid)}
                  onClear={() => void saveGoalLaunch(goal, "", "")}
                  onAdd={() => setPage("profiles")}
                />
                );
              })}
            </ul>
          )}
        </div>
      )}
      {/* 审稿人与额外专家（合并原拆开的「审稿人」与「专家」两块，减少视觉割裂） */}
      {!chatOnly && (
        <div className="mt-8">
          <div className="mb-3 flex items-start justify-between gap-3">
            <SectionHeading
              title={
                showStepGroup
                  ? "审稿人与额外专家"
                  : `专家（已添加 ${experts.length}/${MAX_PROJECT_EXPERTS} 位）`
              }
              hint={
                showStepGroup
                  ? `不挂步骤的协作角色：审稿人专门查稿提意见，也可按需加最多 ${MAX_PROJECT_EXPERTS} 位额外专家（已加 ${experts.length} 位）；在主对话或协作桌按需点名启用。`
                  : expertsHint(workMode)
              }
            />
            <button
              type="button"
              disabled={!canAddMoreExperts(experts.length)}
              onClick={() => {
                setEditingExpert(null);
                setAddExpertOpen(true);
              }}
              className={`${secondaryActionClass} !h-7 shrink-0 !px-2.5 !text-micro disabled:opacity-50`}
            >
              ＋ 添加专家
            </button>
          </div>
          {showStepGroup && (
            <ul className="grid grid-cols-1 items-start gap-2.5 md:grid-cols-2">
              {(() => {
                const revBinding = taskBindings[REVIEWER_BINDING_SLOT];
                const revProfiles = [
                  ...directGwSlotProfiles,
                  ...stepSlotProfiles.filter((p) => isReviewerInspectAgent(p.agent)),
                ];
                const revInheritedOk = Boolean(inherited.agentId && isReviewerInspectAgent(inherited.agentId));
                const revBoundProfile = revBinding
                  ? revProfiles.find((p) => p.id === revBinding.profile)
                  : null;
                const revSameAsDefault =
                  (!revBinding && revInheritedOk) ||
                  Boolean(
                    revBoundProfile &&
                      revBoundProfile.agent !== DIRECT_API_AGENT_ID &&
                      inherited.agentId &&
                      revBoundProfile.agent === inherited.agentId &&
                      (!inherited.profileId || revBoundProfile.id === inherited.profileId),
                  );
                const revNote = revSameAsDefault
                  ? "专门查初稿和定稿提意见、按 P0/P1/P2 分级且支持直接看图；当前与项目默认同源，建议换一家异构模型或直连网关避开盲区"
                  : "专门查初稿和定稿提意见、按 P0/P1/P2 分级且不改文件（支持直连网关或 Claude Code / Codex / Kimi / Grok / Antigravity，选视觉模型可直接审图）";
                return (
                  <SlotCard
                    label="审稿人（只读）"
                    tag={revBinding ? (revSameAsDefault ? "与默认同源" : "已指定") : revInheritedOk ? "与默认同源" : "需选只读模型"}
                    marked={Boolean(revBinding)}
                    binding={revBinding}
                    unboundAgentId={revInheritedOk ? inherited.agentId : null}
                    unboundProfileId={revInheritedOk ? inherited.profileId : null}
                    unboundLine={
                      revInheritedOk
                        ? inherited.line
                        : "项目默认不支持直接查稿，未指定时审稿不出场"
                    }
                    unboundDetail={
                      revInheritedOk
                        ? inherited.detail
                        : "支持直连网关或 Claude Code / Codex / Kimi / Grok / Antigravity"
                    }
                    note={revNote}
                    eligibleProfiles={revProfiles}
                    agents={agents}
                    defaultProfiles={defaultProfiles}
                    presetMode="discuss"
                    disabled={saving || revProfiles.length === 0}
                    onPick={(pid, mid, eff) =>
                      void saveSlotBinding(REVIEWER_BINDING_SLOT, pid, mid, eff ?? null, null)
                    }
                    onClear={() => void saveSlotBinding(REVIEWER_BINDING_SLOT, "", "")}
                    onAdd={() => setPage("profiles")}
                  />
                );
              })()}
            </ul>
          )}
          {experts.length === 0 ? (
            showStepGroup ? (
              <p className="mt-2 px-1 text-micro text-l4">
                如需在步骤之外请额外顾问或专员，点右上角「＋ 添加专家」。
              </p>
            ) : (
              <p className="rounded-xl border border-dashed border-hairline px-3 py-2.5 text-micro text-l4">
                还没有添加专家；点右上角「＋ 添加专家」可从内置挑选、说一句让 AI 起草，或导入现成的角色文件。
              </p>
            )
          ) : (
            <ul className={`grid grid-cols-1 gap-2 md:grid-cols-2 ${showStepGroup ? "mt-2.5" : ""}`}>
              {experts.map((exp) => {
                const slot = expertSlotKey(exp.id);
                const expBinding = taskBindings[slot];
                return (
                <li
                  key={exp.id}
                  className="flex flex-col justify-between rounded-xl border border-hairline px-3 py-2.5 text-xs"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-l1">{exp.name}</span>
                      <span className="rounded-full bg-inset px-2 py-0.5 text-micro text-l3">
                        {expertRoleLabel(exp.role)}
                      </span>
                    </div>
                    <p className="mt-1 text-micro text-l2">{exp.summary}</p>
                    {exp.deliver && <p className="mt-0.5 text-micro text-l4">交付：{exp.deliver}</p>}
                    {exp.boundary && (
                      <p className="mt-0.5 text-micro text-l4">边界：{exp.boundary}</p>
                    )}
                    {exp.role !== "specialist" && (
                      <div className="mt-2">
                        <ul className="list-none">
                          {/* 只读顾问：研讨、群内 @专家与「请某某看看」用哪家；不指定就自动挑一条别家的 */}
                          <SlotCard
                            label={`${exp.name} · 作答连接`}
                            tag={expBinding ? "已指定" : ""}
                            marked={Boolean(expBinding)}
                            binding={expBinding}
                            unboundLine="自动挑一条别家的"
                            unboundDetail={
                              exp.id === "figure-advisor"
                                ? "推荐选支持看图的视觉模型，直接核查 PNG 成品与缩略图"
                                : "研讨、问一句时和已请的错开"
                            }
                            note={
                              exp.id === "figure-advisor"
                                ? `作图顾问需要直接看图：如指定连接，请选支持多模态看图的模型\n${extrasOf({ kind: "advisor", id: exp.id }, [])}`
                                : extrasOf({ kind: "advisor", id: exp.id }, [])
                            }
                            defaultOptionLabel="自动"
                            eligibleProfiles={[
                              ...directGwSlotProfiles,
                              ...stepSlotProfiles.filter((p) => isReviewerInspectAgent(p.agent)),
                            ]}
                            agents={agents}
                            defaultProfiles={defaultProfiles}
                            presetMode="discuss"
                            disabled={
                              saving ||
                              (directGwSlotProfiles.length === 0 &&
                                !stepSlotProfiles.some((p) => isReviewerInspectAgent(p.agent)))
                            }
                            onPick={(pid, mid, eff) => void saveSlotBinding(slot, pid, mid, eff ?? null, null)}
                            onClear={() => void saveSlotBinding(slot, "", "")}
                            onAdd={() => setPage("profiles")}
                          />
                        </ul>
                      </div>
                    )}
                    {exp.role === "specialist" && (
                      <div className="mt-2">
                        <ul className="list-none">
                          <SlotCard
                            label={`${exp.name} · 动手连接`}
                            tag={expBinding ? "已指定" : ""}
                            marked={Boolean(expBinding)}
                            binding={expBinding}
                            unboundAgentId={inherited.agentId}
                            unboundProfileId={inherited.profileId}
                            unboundLine={inherited.line}
                            unboundDetail={inherited.detail}
                            note={extrasOf({ kind: "specialist", id: exp.id }, [])}
                            eligibleProfiles={stepSlotProfiles}
                            agents={agents}
                            defaultProfiles={defaultProfiles}
                            presetMode="step"
                            disabled={saving || stepSlotProfiles.length === 0}
                            onPick={(pid, mid, eff, perm) =>
                              void saveSlotBinding(slot, pid, mid, eff ?? null, perm ?? null)
                            }
                            onClear={() => void saveSlotBinding(slot, "", "")}
                            onAdd={() => setPage("profiles")}
                          />
                        </ul>
                      </div>
                    )}
                  </div>
                  <div className="mt-2 flex items-center justify-end gap-3 border-t border-hairline pt-1.5 text-micro">
                    <button
                      type="button"
                      onClick={() => {
                        setEditingExpert(exp);
                        setAddExpertOpen(true);
                      }}
                      className="text-l3 hover:text-l1"
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      onClick={() => void removeExpert(exp)}
                      className="text-l3 hover:text-err-text"
                    >
                      移除
                    </button>
                  </div>
                </li>
                );
              })}
            </ul>
          )}
          <AddExpertModal
            open={addExpertOpen}
            projectRoot={project.path}
            existing={experts}
            workMode={workMode}
            allowSpecialist
            editing={editingExpert}
            draftProfileId={inherited.profileId}
            availableProfiles={profiles.map((p) => ({
              profileId: p.id,
              agent: p.agent,
              name: p.name,
              models: p.models,
            }))}
            onBindImportedProfile={(expertId, profileId, model) =>
              void saveSlotBinding(expertSlotKey(expertId), profileId, model)
            }
            onClose={() => {
              setAddExpertOpen(false);
              setEditingExpert(null);
            }}
            onSaved={() => void loadExperts()}
          />
        </div>
      )}

      {/* 底部折叠栏 1：自动协作规则（默认收成一行状态条，按需展开调整） */}
      {showStepGroup && <DelegationSettings projectRoot={project.path} collapsible />}

      {/* 底部折叠栏 2：定时任务模型（后台无人值守需提前指定；仅项目存在定时任务时才显示，失效自动展开） */}
      {schedules.length > 0 && (
        <section
          aria-label="定时任务模型"
          className="mt-4 rounded-xl border border-hairline px-4 py-3 text-xs"
        >
          <div
            className={`flex flex-wrap items-center justify-between gap-2 ${
              isSchedulesOpen ? "border-b border-hairline pb-3" : ""
            }`}
          >
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <h3 className="text-sm font-medium text-l1">定时任务</h3>
                {scheduleStaleCount > 0 ? (
                  <span className="rounded-full bg-warn px-2 py-0.5 text-micro font-medium text-warn-text">
                    {scheduleStaleCount} 条失效
                  </span>
                ) : scheduleCustomCount > 0 ? (
                  <span className="rounded-full bg-inset px-2 py-0.5 text-micro text-l3">
                    已单独指定 {scheduleCustomCount} 条
                  </span>
                ) : (
                  <span className="text-micro text-l4">
                    共 {schedules.length} 条 · 跟随项目默认
                  </span>
                )}
              </div>
              <p className="mt-0.5 truncate text-micro text-l3">
                后台定时执行时没有输入框可切，不指定就跟随项目默认（和定时任务页改的是同一份）
              </p>
            </div>
            <button
              type="button"
              aria-expanded={isSchedulesOpen}
              aria-label={isSchedulesOpen ? "收起定时任务模型" : "展开定时任务模型"}
              onClick={() => setSchedulesOpen((v) => !v)}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
            >
              <span>{isSchedulesOpen ? "收起" : "展开调整"}</span>
              <ChevronDown
                size={12}
                strokeWidth={1.8}
                className={`transition-transform ${isSchedulesOpen ? "rotate-180" : ""}`}
                aria-hidden="true"
              />
            </button>
          </div>

          {isSchedulesOpen && (
            <ul className="mt-3 grid grid-cols-1 items-start gap-2 md:grid-cols-2">
              {schedules.map((item) => {
                const schedStale =
                  Boolean(item.profileId) &&
                  !profiles.some((p) => p.id === item.profileId);
                return (
                  <SlotCard
                    key={item.id}
                    label={item.name}
                    tag={!item.enabled
                      ? item.pausedReason ? "已自动暂停" : "已停用"
                      : schedStale
                        ? "已失效"
                        : item.profileId
                          ? "已指定"
                          : scheduleFallback.tag}
                    marked={Boolean(item.profileId) && item.enabled && !schedStale}
                    stale={schedStale}
                    binding={
                      item.profileId && !schedStale
                        ? { profile: item.profileId, model: item.model }
                        : undefined
                    }
                    unboundAgentId={schedStale ? null : scheduleFallback.agentId}
                    unboundProfileId={schedStale ? null : inherited.profileId}
                    unboundLine={schedStale ? "连接已删除，下次运行会失败；可换绑或改回跟随项目默认" : scheduleFallback.line}
                    unboundDetail={schedStale ? "" : scheduleFallback.detail}
                    defaultOptionLabel={scheduleFallback.option}
                    eligibleProfiles={scheduleProfiles}
                    agents={agents}
                    defaultProfiles={defaultProfiles}
                    presetMode="none"
                    disabled={saving || scheduleProfiles.length === 0}
                    onPick={(pid, mid) => void saveScheduleLaunch(item, pid, mid)}
                    onClear={() => void saveScheduleLaunch(item, "", "")}
                    onAdd={() => setPage("profiles")}
                  />
                );
              })}
            </ul>
          )}
        </section>
      )}
      {workMode !== "research" &&
        Object.keys(taskBindings).some(
          (slot) => slot === READER_BINDING_SLOT || slot.startsWith("step:"),
        ) && (
        <div className="mt-8">
          <div className="mb-4">
            <SectionHeading
              title="遗留绑定（仅清理）"
              hint="这些槽只对科研流程生效，本项目用不到——是以前存下的，清掉即可。"
            />
          </div>
          <ul className="space-y-2">
            {Object.keys(taskBindings)
              .filter((slot) => slot === READER_BINDING_SLOT || slot.startsWith("step:"))
              .map((slot) => (
                <li
                  key={slot}
                  className="flex min-w-0 items-center gap-2 rounded-lg ccode-well p-3"
                >
                  <TriangleAlert
                    size={14}
                    strokeWidth={1.8}
                    aria-hidden="true"
                    className="shrink-0 text-warn-text"
                  />
                  <span className="min-w-0 flex-1 truncate text-sm text-l2">
                    {slot === READER_BINDING_SLOT
                      ? "沉浸阅读对话"
                      : `步骤 · ${slot.slice("step:".length)}`}
                  </span>
                  <button
                    type="button"
                    className={`${ghostActionClass} shrink-0`}
                    disabled={saving}
                    onClick={() => void saveSlotBinding(slot, "", "")}
                  >
                    清除
                  </button>
                </li>
              ))}
          </ul>
        </div>
      )}
      <p className="mt-4 px-1 text-micro text-l4">
        新对话和沉浸阅读跟随项目默认，可在输入框右下角换模型 · 翻译、摘要等 AI 功能在设置页配置
      </p>
      {project.workMode !== "coding" &&
        roster.rows.length > 0 &&
        roster.rows.every((row) => row.works.length === 0) &&
        roster.unassigned.length === 0 &&
        workMode === "research" &&
        pipelineSteps !== null &&
        pipelineSteps.length > 0 && (
          <p className="mt-3 px-1 text-micro text-l4">
            {projectAgentsEmptyWorkHint(project.workMode)}
            {onOpenGoals && (
              <button
                type="button"
                className="ml-1 text-l3 underline-offset-2 hover:text-l1 hover:underline"
                onClick={onOpenGoals}
              >
                {showStepGroup ? "去项目群" : "去目标页"}
              </button>
            )}
          </p>
        )}
      {roster.unassigned.length > 0 && (
        <div className="mt-4 px-1">
          <p className="text-xs text-l3">还没指定 Agent 的目标</p>
          <ul className="mt-2 space-y-2">
            {roster.unassigned.map((work) => (
              <li key={work.id} className="min-w-0">
                {onOpenGoals ? (
                  <button
                    type="button"
                    className="block w-full truncate text-left text-xs text-l2 hover:text-l1"
                    onClick={onOpenGoals}
                  >
                    {work.name}
                  </button>
                ) : (
                  <p className="truncate text-xs text-l2">{work.name}</p>
                )}
                <p className="truncate text-micro text-l4">{work.statusLabel}</p>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function expertsHint(workMode: string): string {
  const usual =
    workMode === "coding" ? "常请代码审查、安全审查。" : workMode === "office" ? "常请文稿把关。" : "";
  return `只读：在项目对话里说「请某某看看…」，或在「请几位研讨…」里请他一起研讨；他只给意见，不改任何文件。${usual}`;
}

function stepGroupSummary(total: number, bound: number, stale: number): string {
  // 三段常显口径（agent-binding.md：组头一眼感知）：N 步 · M 已专属 · K 条失效，
  // 各计数 >0 才出现——既有专属又有坏行时不再二选一吞掉其一
  const parts = [`${total} 步`];
  if (bound > 0) parts.push(`${bound} 已指定`);
  if (stale > 0) parts.push(`${stale} 条失效`);
  return parts.join(" · ");
}

/** 分组标题；短说明与标题同基线横排，窄时自然换行。 */
function SectionHeading({ title, hint }: { title: string; hint: string }) {
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-1">
      <h2 className="text-sm font-medium text-l1">{title}</h2>
      <p className="text-xs text-l3">{hint}</p>
    </div>
  );
}

type SlotEligibleProfile = ProjectAgentProfile & {
  gatewayId?: string | null;
  accountType?: string;
};

/** 槽位支持哪些预设控件：
 *  - chat（项目对话 / 沉浸阅读）：思考强度 + 4 档权限（先出方案 / 请求批准 / 帮我批准 / 完全访问）
 *  - step（科研步骤）：思考强度 + 3 档写权限（请求批准 / 帮我批准 / 完全访问）
 *  - discuss（问 AI / 聊想法）：思考强度 + 只读提示
 *  - assistant（项目助手）：思考强度 + 只读核查提示
 *  - none（定时任务 / 目标）：只分层筛选 Agent → 连接 → 模型 */
type SlotPresetMode = "chat" | "step" | "discuss" | "assistant" | "none";

const SLOT_POPOVER_CAP = 520;
const SLOT_POPOVER_WIDTH = 352;

function permTiersForSlot(mode: SlotPresetMode) {
  if (mode === "chat") return PERMISSION_TIERS;
  if (mode === "step") return PERMISSION_TIERS.filter((t) => t.id !== "discuss");
  return [];
}

function isPermAvailableForAgent(
  agents: readonly DetectResult[],
  agentId: string,
  tier: BindingPermissionTier,
): boolean {
  if (agents.length === 0) return true;
  const det = agents.find((a) => a.id === agentId);
  if (!det) return true;
  if (tier === "discuss") return Boolean(det.readonlySupported);
  return Boolean(det.permissionModes?.includes(tier));
}

function defaultEffortLevelsForAgent(agents: readonly DetectResult[], agentId: string): string[] {
  const levels = agents.find((a) => a.id === agentId)?.effort?.levels;
  return levels && levels.length > 0 ? levels : ["low", "medium", "high"];
}

/** 与名册卡同一套：标题在左，状态胶囊在右，下面是分层筛选面板与预设微标。 */
function SlotCard({
  label,
  hideLabel = false,
  tag,
  marked,
  stale,
  binding,
  unboundAgentId = null,
  unboundProfileId = null,
  unboundLine = "跟随项目默认",
  unboundDetail = "",
  defaultOptionLabel = "项目默认",
  note,
  eligibleProfiles,
  agents,
  defaultProfiles,
  presetMode,
  disabled,
  onPick,
  onClear,
  onAdd,
}: {
  label: string;
  /** 分组只有这一张卡、标题已写同名时，卡里只给读屏 */
  hideLabel?: boolean;
  tag: string;
  marked?: boolean;
  stale?: boolean;
  binding?: ProjectAgentBinding;
  unboundAgentId?: string | null;
  unboundProfileId?: string | null;
  unboundLine?: string;
  /** 未绑定时第二行，用来对齐已绑卡片的模型行 */
  unboundDetail?: string;
  /** 面板首行恢复默认项文案。专属绑定是「项目默认」；定时任务未钉连接可能是「自动」。 */
  defaultOptionLabel?: string;
  /** 卡片最下面一行小字说明（项目助手：哪些能力只有部分 CLI 有） */
  note?: string;
  eligibleProfiles: readonly SlotEligibleProfile[];
  agents: readonly DetectResult[];
  defaultProfiles: Record<string, string>;
  presetMode: SlotPresetMode;
  disabled: boolean;
  onPick: (
    profileId: string,
    modelId: string,
    effort?: string | null,
    permissionTier?: BindingPermissionTier | null,
  ) => void;
  onClear: () => void;
  onAdd: () => void;
}) {
  return (
    <li
      className={`ccode-well min-w-0 rounded-lg p-3 ${
        stale ? "opacity-70" : ""
      }`}
    >
      {/* 卡片不画槽位 / 步骤符号（2026-11-16 用户），只有绑定失效时留警示三角；
          标题与说明左缩 px-2，对齐下面 Agent 信息那一行（选择按钮自带 px-2 的悬停底） */}
      <div className={hideLabel && !tag && !stale ? "sr-only" : "flex items-center gap-2 px-2"}>
        {stale && (
          <TriangleAlert size={14} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-warn-text" />
        )}
        <h3 className={hideLabel ? "sr-only" : "min-w-0 flex-1 truncate text-sm font-medium text-l1"}>{label}</h3>
        {tag && (
          <span
            className={`shrink-0 ${
              marked
                ? "ccode-bound-pill rounded-full px-2 py-0.5 text-micro font-medium"
                : "text-xs text-l4"
            }`}
          >
            {tag}
          </span>
        )}
      </div>
      <div className="mt-1 min-w-0">
        {eligibleProfiles.length === 0 ? (
          <button type="button" className={ghostActionClass} onClick={onAdd}>
            还没有连接
          </button>
        ) : (
          <SlotBindingPopover
            label={label}
            stale={Boolean(stale)}
            binding={binding}
            unboundAgentId={unboundAgentId}
            unboundProfileId={unboundProfileId}
            unboundLine={unboundLine}
            unboundDetail={unboundDetail}
            defaultOptionLabel={defaultOptionLabel}
            eligibleProfiles={eligibleProfiles}
            agents={agents}
            defaultProfiles={defaultProfiles}
            presetMode={presetMode}
            disabled={disabled}
            onPick={onPick}
            onClear={onClear}
            onAdd={onAdd}
          />
        )}
      </div>
      {note && <p className="mt-1.5 whitespace-pre-line px-2 text-micro leading-4 text-l4">{note}</p>}
    </li>
  );
}

function SlotBindingPopover({
  label,
  stale,
  binding,
  unboundAgentId,
  unboundProfileId,
  unboundLine,
  unboundDetail,
  defaultOptionLabel,
  eligibleProfiles,
  agents,
  defaultProfiles,
  presetMode,
  disabled,
  onPick,
  onClear,
  onAdd,
}: {
  label: string;
  stale: boolean;
  binding?: ProjectAgentBinding;
  unboundAgentId: string | null;
  unboundProfileId: string | null;
  unboundLine: string;
  unboundDetail: string;
  defaultOptionLabel: string;
  eligibleProfiles: readonly SlotEligibleProfile[];
  agents: readonly DetectResult[];
  defaultProfiles: Record<string, string>;
  presetMode: SlotPresetMode;
  disabled: boolean;
  onPick: (
    profileId: string,
    modelId: string,
    effort?: string | null,
    permissionTier?: BindingPermissionTier | null,
  ) => void;
  onClear: () => void;
  onAdd: () => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const [side, setSide] = useState<"above" | "below">("below");
  const [alignRight, setAlignRight] = useState(false);
  const [room, setRoom] = useState(SLOT_POPOVER_CAP);
  const [query, setQuery] = useState("");

  const boundProfile = useMemo(
    () =>
      !stale && binding?.profile
        ? eligibleProfiles.find((p) => p.id === binding.profile)
        : undefined,
    [stale, binding?.profile, eligibleProfiles],
  );
  const unbound = !boundProfile;
  const boundModelId = boundProfile ? resolveProfileModel(boundProfile.models, binding?.model) : "";
  const boundAgentLabel = boundProfile
    ? boundProfile.agent === DIRECT_API_AGENT_ID
      ? "直连网关"
      : (AGENTS.find((a) => a.id === boundProfile.agent)?.label ?? boundProfile.agent)
    : "";
  const boundPerm =
    boundProfile && (presetMode === "chat" || presetMode === "step")
      ? normalizeBindingPermissionTier(binding?.permissionTier)
      : null;
  const boundEffort =
    boundProfile &&
    (presetMode === "chat" ||
      presetMode === "step" ||
      presetMode === "discuss" ||
      presetMode === "assistant")
      ? (binding?.effort?.trim() || null)
      : null;

  const availableAgents = useMemo(() => {
    const present = new Set(eligibleProfiles.map((p) => p.agent));
    const directItem = present.has(DIRECT_API_AGENT_ID)
      ? [{ id: DIRECT_API_AGENT_ID, label: "直连网关" }]
      : [];
    const catalogMatched = AGENTS.filter((a) => present.has(a.id));
    const extras = Array.from(present)
      .filter((id) => id !== DIRECT_API_AGENT_ID && !AGENTS.some((a) => a.id === id))
      .map((id) => ({ id, label: id }));
    return [...directItem, ...catalogMatched, ...extras];
  }, [eligibleProfiles]);

  const initialAgentAndProfile = useCallback(() => {
    if (boundProfile) {
      return { agentId: boundProfile.agent, profileId: boundProfile.id };
    }
    if (unboundAgentId && eligibleProfiles.some((p) => p.agent === unboundAgentId)) {
      const byDefault =
        (unboundProfileId && eligibleProfiles.find((p) => p.id === unboundProfileId)) ||
        (defaultProfiles[unboundAgentId] &&
          eligibleProfiles.find((p) => p.id === defaultProfiles[unboundAgentId])) ||
        eligibleProfiles.find((p) => p.agent === unboundAgentId)!;
      return { agentId: unboundAgentId, profileId: byDefault.id };
    }
    const first = eligibleProfiles[0];
    return { agentId: first?.agent ?? "", profileId: first?.id ?? "" };
  }, [boundProfile, defaultProfiles, eligibleProfiles, unboundAgentId, unboundProfileId]);

  const [draftAgentId, setDraftAgentId] = useState(() => initialAgentAndProfile().agentId);
  const [draftProfileId, setDraftProfileId] = useState(() => initialAgentAndProfile().profileId);

  const toggleOpen = () => {
    if (!open) {
      const init = initialAgentAndProfile();
      setDraftAgentId(init.agentId);
      setDraftProfileId(init.profileId);
      setQuery("");
    }
    setOpen((v) => !v);
  };

  const activeAgentId = availableAgents.some((a) => a.id === draftAgentId)
    ? draftAgentId
    : (availableAgents[0]?.id ?? "");
  const activeAgentLabel =
    activeAgentId === DIRECT_API_AGENT_ID
      ? "直连网关"
      : (AGENTS.find((a) => a.id === activeAgentId)?.label ?? activeAgentId);
  const agentProfiles = useMemo(
    () => eligibleProfiles.filter((p) => p.agent === activeAgentId),
    [eligibleProfiles, activeAgentId],
  );
  const activeProfile =
    agentProfiles.find((p) => p.id === draftProfileId) ?? agentProfiles[0] ?? eligibleProfiles[0];
  const rawModels = useMemo(
    () => (activeProfile && activeProfile.models.length > 0 ? [...activeProfile.models] : [""]),
    [activeProfile],
  );
  const activeModelId =
    boundProfile?.id === activeProfile?.id
      ? boundModelId
      : (rawModels[0] ?? "");

  // 思考强度能力：仅在弹层打开且槽位支持预设思考档时按需查 combo_surface
  const supportsEffortPreset =
    presetMode === "chat" ||
    presetMode === "step" ||
    presetMode === "discuss" ||
    presetMode === "assistant";
  const [effortInjectable, setEffortInjectable] = useState(false);
  const [comboLevels, setComboLevels] = useState<string[]>([]);
  useEffect(() => {
    if (!open || !supportsEffortPreset || !activeProfile?.id) {
      return;
    }
    if (activeProfile.id.startsWith(DIRECT_GATEWAY_PREFIX)) {
      setEffortInjectable(false);
      setComboLevels([]);
      return;
    }
    let cancelled = false;
    invoke<ComboSurfaceDto>("combo_surface", {
      profileId: activeProfile.id,
      model: activeModelId.trim() || null,
    })
      .then((c) => {
        if (cancelled) return;
        setEffortInjectable(c.injectEffortAllowed === true);
        setComboLevels(Array.isArray(c.effortLevels) ? c.effortLevels : []);
      })
      .catch(() => {
        if (cancelled) return;
        setEffortInjectable(false);
        setComboLevels([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open, supportsEffortPreset, activeProfile?.id, activeModelId]);

  const effortLevels = useMemo(() => {
    if (comboLevels.length > 0) return comboLevels;
    return defaultEffortLevelsForAgent(agents, activeAgentId);
  }, [comboLevels, agents, activeAgentId]);

  // 模型能力标注（200K · 思考 · 看图）：仅打开时查询一次
  const [capsLabels, setCapsLabels] = useState<Record<string, string>>({});
  const modelsKey = useMemo(() => rawModels.filter(Boolean).join("\n"), [rawModels]);
  useEffect(() => {
    if (!open || !modelsKey) return;
    let cancelled = false;
    invoke<ModelCapabilityDto[]>("model_capabilities", {
      models: modelsKey.split("\n"),
      gatewayId: activeProfile?.gatewayId ?? null,
    })
      .then((list) => {
        if (cancelled) return;
        const map: Record<string, string> = {};
        for (const item of list) map[item.model] = modelCapsLabel(item);
        setCapsLabels(map);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, modelsKey, activeProfile?.gatewayId]);

  useLayoutEffect(() => {
    if (!open || !wrapRef.current || !dialogRef.current) return;
    const place = () => {
      if (!wrapRef.current || !dialogRef.current) return;
      const anchor = wrapRef.current.getBoundingClientRect();
      const bounds = clipBounds(wrapRef.current);
      const natural = Math.min(dialogRef.current.scrollHeight + 8, SLOT_POPOVER_CAP);
      const nextSide = pickPopoverSide(anchor, bounds, natural);
      setSide(nextSide);
      const nextRoom = popoverRoom(anchor, bounds, nextSide, SLOT_POPOVER_CAP);
      setRoom(nextRoom >= 180 ? nextRoom : SLOT_POPOVER_CAP);
      const winW = window.innerWidth || 1280;
      setAlignRight(anchor.left + SLOT_POPOVER_WIDTH > winW - 12 && anchor.right >= SLOT_POPOVER_WIDTH);
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, activeAgentId, activeProfile?.id, effortInjectable]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (confirmDialogOpen() || target?.closest?.('[role="alertdialog"]')) return;
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (confirmDialogOpen()) return;
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const currentEffort =
    boundProfile?.agent === activeAgentId ? (boundEffort ?? "") : "";
  const currentPerm: BindingPermissionTier | null =
    boundProfile?.agent === activeAgentId ? boundPerm : null;

  const permChoices = permTiersForSlot(presetMode);
  const inheritTitle =
    defaultOptionLabel === "项目默认" ? "跟随项目默认" : defaultOptionLabel;
  const filteredModels = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return rawModels;
    return rawModels.filter((m) => (m || "cli 默认").toLowerCase().includes(q));
  }, [query, rawModels]);

  function handlePickAgent(nextAgentId: string) {
    setDraftAgentId(nextAgentId);
    setQuery("");
    const list = eligibleProfiles.filter((p) => p.agent === nextAgentId);
    const preferred =
      (defaultProfiles[nextAgentId] && list.find((p) => p.id === defaultProfiles[nextAgentId])) ||
      list[0];
    if (!preferred) return;
    setDraftProfileId(preferred.id);
    const nextModel = preferred.models[0] ?? "";
    const nextLevels = defaultEffortLevelsForAgent(agents, nextAgentId);
    const keptEffort = boundEffort && nextLevels.includes(boundEffort) ? boundEffort : null;
    const keptPerm =
      boundPerm && isPermAvailableForAgent(agents, nextAgentId, boundPerm) ? boundPerm : null;
    onPick(preferred.id, nextModel, keptEffort, keptPerm);
  }

  function handlePickProfile(nextProfile: SlotEligibleProfile) {
    setDraftProfileId(nextProfile.id);
    setQuery("");
    const keptModel =
      activeModelId && nextProfile.models.includes(activeModelId)
        ? activeModelId
        : (nextProfile.models[0] ?? "");
    onPick(nextProfile.id, keptModel, currentEffort || null, currentPerm);
  }

  function handlePickModel(modelId: string) {
    if (!activeProfile) return;
    onPick(activeProfile.id, modelId, currentEffort || null, currentPerm);
    if (presetMode === "none") {
      setOpen(false);
    }
  }

  function handlePickEffort(level: string) {
    if (!activeProfile) return;
    onPick(activeProfile.id, activeModelId, level || null, currentPerm);
  }

  async function handlePickPerm(tier: BindingPermissionTier | null) {
    if (!activeProfile) return;
    const nextTier = tier === currentPerm ? null : tier;
    if (nextTier === "full" && currentPerm !== "full") {
      const ok = await confirmPermissionChoice(activeAgentLabel, "full", false);
      if (!ok) return;
    }
    onPick(activeProfile.id, activeModelId, currentEffort || null, nextTier);
  }

  const cardEffortLevels = boundProfile
    ? defaultEffortLevelsForAgent(agents, boundProfile.agent)
    : [];
  const cardPermMeta = boundPerm
    ? PERMISSION_TIERS.find((t) => t.id === boundPerm)
    : null;

  return (
    <div ref={wrapRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`更换 ${label} 的项目连接`}
        className={`flex min-h-11 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left transition-colors hover:bg-hover disabled:opacity-50 ${
          open ? "bg-hover" : ""
        }`}
        onClick={toggleOpen}
      >
        <span className="min-w-0 flex-1">
          {boundProfile ? (
            <>
              <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-l1">
                {boundProfile.agent === DIRECT_API_AGENT_ID ? (
                  <Sparkles size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-cta" />
                ) : (
                  <AgentIcon agent={boundProfile.agent} label={boundAgentLabel} size={12} />
                )}
                <span className="truncate">{boundAgentLabel} · {boundProfile.name}</span>
              </span>
              <span className="mt-0.5 flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-l3">
                <span className="truncate">{boundModelId || "CLI 默认"}</span>
                {cardPermMeta && (
                  <span
                    className={`ccode-preset-chip text-micro ${
                      boundPerm === "full" ? "text-caution-text" : ""
                    }`}
                  >
                    <PermissionGlyph tier={boundPerm!} />
                    <span>{cardPermMeta.label}</span>
                  </span>
                )}
                {boundEffort && (
                  <span className="ccode-preset-chip text-micro">
                    <EffortMark depth={effortDepth(boundEffort, cardEffortLevels)} />
                    <span>{boundEffort}</span>
                  </span>
                )}
              </span>
            </>
          ) : (
            <>
              <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-l2">
                {!stale && unboundAgentId && (
                  <span className="shrink-0 opacity-75">
                    <AgentIcon
                      agent={unboundAgentId}
                      label={AGENTS.find((a) => a.id === unboundAgentId)?.label ?? unboundAgentId}
                      size={12}
                    />
                  </span>
                )}
                <span className="truncate">{unboundLine}</span>
              </span>
              {unboundDetail && (
                <span className="mt-0.5 block truncate text-xs text-l3">
                  {unboundDetail}
                </span>
              )}
            </>
          )}
        </span>
        <ChevronDown
          size={14}
          className={`shrink-0 text-l3 transition-transform ${open ? "rotate-180" : ""}`}
          aria-hidden="true"
        />
      </button>

      {open && (
        <div
          ref={dialogRef}
          role="dialog"
          aria-label={`${label} 的项目连接`}
          style={{ maxHeight: room }}
          className={`ccode-float-surface absolute z-50 flex w-[22rem] max-w-[calc(100vw-2rem)] flex-col overflow-y-auto overscroll-contain rounded-xl border border-field p-1.5 text-xs shadow-lg ${
            side === "above" ? "bottom-full mb-1.5" : "top-full mt-1.5"
          } ${alignRight ? "right-0" : "left-0"}`}
        >
          {/* 1. 恢复项目默认行 */}
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              setOpen(false);
              onClear();
            }}
            className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors disabled:opacity-50 ${
              unbound && !stale ? "bg-hover text-l1" : "text-l2 hover:bg-hover hover:text-l1"
            }`}
          >
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium text-l1">{inheritTitle}</span>
              {!stale && unboundLine && unboundLine !== inheritTitle && (
                <span className="mt-0.5 block truncate text-micro text-l3">{unboundLine}</span>
              )}
            </span>
            {unbound && !stale ? (
              <Check size={14} className="shrink-0 text-l1" aria-hidden="true" />
            ) : (
              <span className="shrink-0 text-micro text-l4">恢复默认</span>
            )}
          </button>

          <div className="mx-1 my-1.5 h-px shrink-0 bg-hairline" />

          {/* 2. Agent 两列筛选胶囊 + 连接切换 */}
          <div className="flex items-center justify-between px-2 pb-1 text-micro text-l3">
            <span>筛选 Agent</span>
            <span className="text-l4">{activeAgentLabel}</span>
          </div>
          <div className="grid grid-cols-2 gap-1 px-0.5">
            {availableAgents.map((a) => {
              const selected = a.id === activeAgentId;
              return (
                <button
                  key={a.id}
                  type="button"
                  disabled={disabled}
                  aria-pressed={selected}
                  onClick={() => handlePickAgent(a.id)}
                  className={`flex h-7 min-w-0 items-center gap-1.5 rounded-lg px-2 text-left transition-colors disabled:opacity-50 ${
                    selected
                      ? "bg-seg-sel font-medium text-l1"
                      : "text-l2 hover:bg-hover hover:text-l1"
                  }`}
                >
                  {a.id === DIRECT_API_AGENT_ID ? (
                    <Sparkles size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-cta" />
                  ) : (
                    <AgentIcon agent={a.id} label={a.label} size={12} />
                  )}
                  <span className="min-w-0 flex-1 truncate">{a.label}</span>
                </button>
              );
            })}
          </div>

          {agentProfiles.length > 1 ? (
            <div className="flex flex-wrap gap-1 px-1 pt-1.5">
              {agentProfiles.map((p) => {
                const selected = p.id === activeProfile?.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    disabled={disabled}
                    aria-pressed={selected}
                    onClick={() => handlePickProfile(p)}
                    className={`h-6 max-w-full truncate rounded-full border px-2.5 text-micro transition-colors disabled:opacity-50 ${
                      selected
                        ? "border-field bg-inset font-medium text-l1"
                        : "border-hairline text-l3 hover:border-field hover:text-l1"
                    }`}
                  >
                    {p.name}
                  </button>
                );
              })}
            </div>
          ) : activeProfile ? (
            <p className="px-2 pt-1 text-micro text-l4">连接：{activeProfile.name}</p>
          ) : null}

          <div className="mx-1 my-1.5 h-px shrink-0 bg-hairline" />

          {/* 3. 模型选择列表（模型多时出搜索框） */}
          <div className="flex items-center justify-between px-2 pb-1 text-micro text-l3">
            <span>模型</span>
            <span className="text-l4">点选即指定</span>
          </div>
          {rawModels.length >= 5 && (
            <div className="mx-1 mb-1 flex h-7 items-center gap-1.5 rounded-lg bg-inset px-2">
              <Search size={12} className="shrink-0 text-l4" aria-hidden="true" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="筛选模型…"
                aria-label="筛选模型"
                className="w-full min-w-0 bg-transparent text-xs text-l1 outline-none placeholder:text-l4"
              />
            </div>
          )}
          {/* 弹层自身限高可滚：列表不 shrink-0 会被 flex 压成 0 高，模型一行都看不见 */}
          <ul
            role="listbox"
            aria-label={`${activeProfile?.name ?? activeAgentLabel} 的模型`}
            className="max-h-36 shrink-0 overflow-y-auto overscroll-contain px-0.5"
          >
            {filteredModels.length === 0 ? (
              <li className="px-2 py-2 text-micro text-l4">没有匹配的模型</li>
            ) : (
              filteredModels.map((m) => {
                const selected =
                  Boolean(boundProfile) &&
                  boundProfile?.id === activeProfile?.id &&
                  boundModelId === m;
                const display = m || "CLI 默认";
                const caps = m ? capsLabels[m] : "";
                return (
                  <li key={m || "__cli_default__"}>
                    <button
                      type="button"
                      role="option"
                      aria-selected={selected}
                      disabled={disabled}
                      onClick={() => handlePickModel(m)}
                      className={`flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors disabled:opacity-50 ${
                        selected
                          ? "font-medium text-l1 hover:bg-hover"
                          : "text-l2 hover:bg-hover hover:text-l1"
                      }`}
                    >
                      <span className="min-w-0 flex-1 truncate">{display}</span>
                      {caps && <span className="shrink-0 text-micro font-normal text-l4">{caps}</span>}
                      <Check
                        size={13}
                        strokeWidth={2}
                        aria-hidden="true"
                        className={`shrink-0 ${selected ? "text-l1" : "invisible"}`}
                      />
                    </button>
                  </li>
                );
              })
            )}
          </ul>

          {/* 4. 思考强度预设（M▁ 琥珀标尺滑块） */}
          {supportsEffortPreset && effortInjectable && (
            <>
              <div className="mx-1 my-1.5 h-px shrink-0 bg-hairline" />
              <EffortPresetSection
                levels={effortLevels}
                current={currentEffort}
                disabled={disabled}
                onPick={handlePickEffort}
              />
            </>
          )}

          {/* 5. 权限预设（按槽位职责匹配） */}
          {permChoices.length > 0 && (
            <>
              <div className="mx-1 my-1.5 h-px shrink-0 bg-hairline" />
              <PermissionPresetSection
                choices={permChoices}
                current={currentPerm}
                disabled={disabled}
                agents={agents}
                agentId={activeAgentId}
                agentLabel={activeAgentLabel}
                onPick={(tier) => void handlePickPerm(tier)}
              />
            </>
          )}

          {(presetMode === "discuss" || presetMode === "assistant") && (
            <>
              <div className="mx-1 my-1.5 h-px shrink-0 bg-hairline" />
              <p className="flex items-center gap-1.5 px-2 py-1 text-micro text-l4">
                <PermissionGlyph tier="discuss" className="text-l4" />
                <span>
                  {presetMode === "assistant"
                    ? "固定只读核查，永不修改文件"
                    : "固定只读讨论，不直接改项目文件"}
                </span>
              </p>
            </>
          )}

          <div className="mx-1 my-1 h-px shrink-0 bg-hairline" />
          <button
            type="button"
            className="flex h-7 w-full shrink-0 items-center rounded-lg px-2.5 text-left text-xs text-l4 hover:bg-hover hover:text-l1"
            onClick={() => {
              setOpen(false);
              onAdd();
            }}
          >
            去连接页添加
          </button>
        </div>
      )}
    </div>
  );
}

/** 项目默认那一行的预设微标（与专属绑定卡片同一套 .ccode-preset-chip） */
function DefaultPresetChips({
  agents,
  agentId,
  preset,
}: {
  agents: readonly DetectResult[];
  agentId: string;
  preset: { effort?: string; permissionTier?: "ask" | "auto" | "full" };
}) {
  const perm = preset.permissionTier
    ? PERMISSION_TIERS.find((t) => t.id === preset.permissionTier)
    : null;
  if (!perm && !preset.effort) return null;
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      {perm && (
        <span
          className={`ccode-preset-chip text-micro ${
            preset.permissionTier === "full" ? "text-caution-text" : ""
          }`}
        >
          <PermissionGlyph tier={perm.id} />
          <span>{perm.label}</span>
        </span>
      )}
      {preset.effort && (
        <span className="ccode-preset-chip text-micro">
          <EffortMark depth={effortDepth(preset.effort, defaultEffortLevelsForAgent(agents, agentId))} />
          <span>{preset.effort}</span>
        </span>
      )}
    </span>
  );
}

/** 思考强度预设（M▁ 琥珀标尺滑块）：专属绑定弹层与项目默认面板共用 */
function EffortPresetSection({
  levels,
  current,
  disabled,
  onPick,
}: {
  levels: readonly string[];
  current: string;
  disabled: boolean;
  onPick: (level: string) => void;
}) {
  const choices = useMemo(
    () => [{ value: "", label: "默认" }, ...levels.map((l) => ({ value: l, label: l }))],
    [levels],
  );
  const idx = Math.max(
    0,
    choices.findIndex((c) => c.value === current),
  );
  const pct = choices.length > 1 ? (idx / (choices.length - 1)) * 100 : 0;
  const depth = current ? effortDepth(current, [...levels]) : null;
  return (
    <div className="px-2 pb-1.5 pt-0.5">
      <div className="mb-1.5 flex items-center justify-between text-micro">
        <span className="text-l3">思考强度预设</span>
        <span className="inline-flex items-center gap-1 font-medium text-l1">
          <EffortMark depth={depth} />
          <span>{current || "跟随默认"}</span>
        </span>
      </div>
      <div className="relative mx-2 h-4">
        <span className="absolute bottom-1 left-0 h-0.5 w-full rounded-full bg-field" />
        <span
          className="absolute bottom-1 left-0 h-0.5 rounded-full bg-l3 transition-[width] duration-[120ms]"
          style={{ width: `${pct}%` }}
        />
        {choices.map((c, i) =>
          i === idx ? null : (
            <span
              key={c.value || "default"}
              aria-hidden="true"
              className={`absolute bottom-1 h-1.5 w-px -translate-x-1/2 ${
                i < idx ? "bg-l3" : "bg-l4"
              }`}
              style={{ left: `${(i / Math.max(1, choices.length - 1)) * 100}%` }}
            />
          ),
        )}
        <span
          aria-hidden="true"
          className="ccode-effort-knob pointer-events-none absolute bottom-1 h-2 w-3.5 -translate-x-1/2 rounded-xs transition-[left] duration-[120ms]"
          style={{ left: `${pct}%` }}
        />
        <input
          type="range"
          min={0}
          max={Math.max(0, choices.length - 1)}
          step={1}
          value={idx}
          disabled={disabled}
          aria-label="思考强度预设"
          onChange={(e) => {
            const next = choices[Number(e.target.value)];
            if (next) onPick(next.value);
          }}
          className="absolute inset-y-0 -right-2 -left-2 m-0 h-full cursor-pointer appearance-none bg-transparent opacity-0 disabled:cursor-default"
        />
      </div>
      <div className="mt-1 flex flex-wrap items-center justify-between gap-1">
        {choices.map((c) => {
          const selected = c.value === current;
          return (
            <button
              key={c.value || "default"}
              type="button"
              disabled={disabled}
              aria-pressed={selected}
              onClick={() => onPick(c.value)}
              className={`rounded px-1.5 py-0.5 text-micro transition-colors disabled:opacity-50 ${
                selected
                  ? "bg-seg-sel font-medium text-l1"
                  : "text-l4 hover:bg-hover hover:text-l2"
              }`}
            >
              {c.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** 权限预设分段：这家没有的档置灰；「按默认」清掉预设。专属绑定弹层与项目默认面板共用 */
function PermissionPresetSection({
  choices,
  current,
  disabled,
  agents,
  agentId,
  agentLabel,
  onPick,
}: {
  choices: typeof PERMISSION_TIERS;
  current: BindingPermissionTier | null;
  disabled: boolean;
  agents: readonly DetectResult[];
  agentId: string;
  agentLabel: string;
  onPick: (tier: BindingPermissionTier | null) => void;
}) {
  return (
    <div className="px-1.5 pb-1 pt-0.5">
      <div className="mb-1.5 flex items-center justify-between px-0.5 text-micro">
        <span className="text-l3">权限预设</span>
        <button
          type="button"
          disabled={disabled}
          aria-pressed={current === null}
          onClick={() => onPick(null)}
          className={`rounded px-1.5 py-0.5 transition-colors disabled:opacity-50 ${
            current === null
              ? "font-medium text-l2"
              : "text-l4 hover:bg-hover hover:text-l2"
          }`}
        >
          {current === null ? "按默认" : "恢复按默认"}
        </button>
      </div>
      <div
        className={`grid gap-1 rounded-lg bg-inset p-0.5 ${
          choices.length === 3 ? "grid-cols-3" : "grid-cols-4"
        }`}
      >
        {choices.map((t) => {
          const tier = t.id as BindingPermissionTier;
          const available = isPermAvailableForAgent(agents, agentId, tier);
          const selected = current === tier;
          const danger = tier === "full";
          return (
            <button
              key={tier}
              type="button"
              disabled={disabled || !available}
              aria-pressed={selected}
              title={available ? t.desc : `${agentLabel} 没有这一档`}
              onClick={() => onPick(tier)}
              className={`flex flex-col items-center gap-0.5 rounded-md px-1 py-1.5 text-micro transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                selected
                  ? danger
                    ? "bg-seg-sel font-medium text-caution-text"
                    : "bg-seg-sel font-medium text-l1"
                  : "text-l3 hover:bg-hover hover:text-l1"
              }`}
            >
              <PermissionGlyph
                tier={t.id}
                className={danger ? "text-caution-text" : selected ? "text-l1" : "text-l3"}
              />
              <span className="truncate">{t.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** 顶部「换默认模型」面板：连接与模型，加项目默认的思考强度与权限预设（2026-11-20）。
 *  预设按 Agent 存，专属绑定里留空（跟随默认 / 按默认）的入口用它；权限只给写树三档 */
function DefaultModelMenu({
  row,
  preset,
  disabled,
  onPick,
  onPreset,
  onClearDefault,
  onAdd,
}: {
  row: ProjectAgentRow;
  preset: { effort?: string; permissionTier?: "ask" | "auto" | "full" };
  disabled: boolean;
  onPick: (profileId: string, modelId: string) => void;
  onPreset: (effort: string | null, permissionTier: BindingPermissionTier | null) => void;
  onClearDefault: () => void;
  onAdd: () => void;
}) {
  const agents = useAppStore((state) => state.agents ?? EMPTY_AGENTS);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const current = selectedProjectAgentProfile(row);
  const line = currentProfileLine(row);
  const currentEffort = preset.effort ?? "";
  const currentPerm: BindingPermissionTier | null = preset.permissionTier ?? null;

  // 思考强度只在这条连接 + 模型有启动注入通道时给选（与专属绑定弹层同一口径）
  const [effortInjectable, setEffortInjectable] = useState(false);
  const [comboLevels, setComboLevels] = useState<string[]>([]);
  useEffect(() => {
    if (!open || !current?.id) return;
    let cancelled = false;
    invoke<ComboSurfaceDto>("combo_surface", {
      profileId: current.id,
      model: current.modelId.trim() || null,
    })
      .then((c) => {
        if (cancelled) return;
        setEffortInjectable(c.injectEffortAllowed === true);
        setComboLevels(Array.isArray(c.effortLevels) ? c.effortLevels : []);
      })
      .catch(() => {
        if (cancelled) return;
        setEffortInjectable(false);
        setComboLevels([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open, current?.id, current?.modelId]);
  const effortLevels = useMemo(
    () => (comboLevels.length > 0 ? comboLevels : defaultEffortLevelsForAgent(agents, row.agentId)),
    [comboLevels, agents, row.agentId],
  );

  useEffect(() => {
    if (!open) return;
    const onDoc = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (confirmDialogOpen() || target?.closest?.('[role="alertdialog"]')) return;
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (confirmDialogOpen()) return;
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  async function pickPerm(tier: BindingPermissionTier | null) {
    const next = tier === currentPerm ? null : tier;
    if (next === "full" && currentPerm !== "full") {
      if (!(await confirmPermissionChoice(row.label, "full", false))) return;
    }
    onPreset(currentEffort || null, next);
  }

  return (
    <div ref={wrapRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`更换 ${row.label} 的项目连接`}
        title={`${line ?? "还没有连接"}；只修改本项目的默认连接、模型与预设`}
        className={`${secondaryActionClass} gap-1.5`}
        onClick={() => setOpen((value) => !value)}
      >
        <span>换默认模型</span>
        <ChevronDown
          size={13}
          className={`shrink-0 text-l3 transition-transform ${open ? "rotate-180" : ""}`}
          aria-hidden="true"
        />
      </button>
      {open && (
        <div
          role="dialog"
          aria-label={`${row.label} 的项目默认`}
          className="ccode-float-surface absolute right-0 z-50 mt-1.5 flex max-h-[min(32rem,calc(100vh-8rem))] w-80 max-w-[calc(100vw-2rem)] flex-col overflow-y-auto overscroll-contain rounded-xl border border-field p-1.5 text-xs shadow-lg"
        >
          <div className="flex shrink-0 items-center justify-between px-2 pb-1 text-micro text-l3">
            <span>连接与模型</span>
            <span className="text-l4">点选即指定</span>
          </div>
          <ul
            role="listbox"
            aria-label={`${row.label} 的项目连接`}
            className="max-h-48 shrink-0 overflow-y-auto overscroll-contain"
          >
            {row.profiles.map((profile) => {
              const selected = profile.id === current?.id && profile.modelId === current?.modelId;
              return (
                <li key={`${profile.id}\n${profile.modelId}`}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={selected}
                    disabled={disabled}
                    className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left disabled:opacity-50 ${
                      selected ? "bg-hover text-l1" : "text-l2 hover:bg-hover hover:text-l1"
                    }`}
                    onClick={() => onPick(profile.id, profile.modelId)}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-medium">{profile.name}</span>
                      <span className="mt-0.5 block truncate text-xs text-l3">{profile.model}</span>
                    </span>
                    {selected && <Check size={14} className="shrink-0 text-cta" aria-hidden="true" />}
                  </button>
                </li>
              );
            })}
          </ul>

          {effortInjectable && (
            <>
              <div className="mx-1 my-1.5 h-px shrink-0 bg-hairline" />
              <EffortPresetSection
                levels={effortLevels}
                current={currentEffort}
                disabled={disabled}
                onPick={(level) => onPreset(level || null, currentPerm)}
              />
            </>
          )}

          <div className="mx-1 my-1.5 h-px shrink-0 bg-hairline" />
          <PermissionPresetSection
            choices={permTiersForSlot("step")}
            current={currentPerm}
            disabled={disabled}
            agents={agents}
            agentId={row.agentId}
            agentLabel={row.label}
            onPick={(tier) => void pickPerm(tier)}
          />
          <p className="shrink-0 px-2 pb-1 pt-1.5 text-micro text-l4">
            项目对话、步骤开工等没单独指定的入口照这个来；问 AI / 聊想法固定只读，只用思考强度。
          </p>

          <div className="mx-1 my-1 h-px shrink-0 bg-hairline" />
          <div className="flex shrink-0 items-center justify-between gap-2">
            <button
              type="button"
              className="flex h-7 items-center rounded-lg px-2.5 text-left text-xs text-l4 hover:bg-hover hover:text-l1"
              onClick={() => {
                setOpen(false);
                onAdd();
              }}
            >
              去连接页添加
            </button>
            <button
              type="button"
              disabled={disabled}
              aria-label={`取消 ${row.label} 的项目默认`}
              title="取消本项目默认，之后开对话或开工时再选"
              className="flex h-7 items-center rounded-lg px-2.5 text-right text-xs text-l4 hover:bg-hover hover:text-l1 disabled:opacity-50"
              onClick={() => {
                setOpen(false);
                onClearDefault();
              }}
            >
              取消默认
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function MoreAgentsMenu({
  rows,
  disabled,
  onPick,
}: {
  rows: ProjectAgentRow[];
  disabled: boolean;
  onPick: (agentId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (event: MouseEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={wrapRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={`展开其余 ${rows.length} 家 Agent`}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex h-7 items-center gap-1 rounded-full border border-hairline px-2.5 text-xs text-l3 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
      >
        <span>更多 {rows.length} 家</span>
        <ChevronDown
          size={12}
          className={`shrink-0 transition-transform ${open ? "rotate-180" : ""}`}
          aria-hidden="true"
        />
      </button>
      {open && (
        <ul
          role="menu"
          aria-label="其余可用 Agent"
          className="ccode-float-surface absolute left-0 z-50 mt-1.5 max-h-64 w-64 max-w-[calc(100vw-2rem)] overflow-y-auto overscroll-contain rounded-xl border border-field p-1 shadow-lg"
        >
          {rows.map((row) => {
            const picked = selectedProjectAgentProfile(row);
            return (
              <li key={row.agentId} role="none">
                <button
                  type="button"
                  role="menuitem"
                  disabled={disabled}
                  aria-label={`将 ${row.label} 设为项目默认`}
                  onClick={() => {
                    onPick(row.agentId);
                    setOpen(false);
                  }}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <AgentIcon agent={row.agentId} label={row.label} size={12} />
                    <span className="truncate font-medium text-l1">{row.label}</span>
                  </span>
                  <span className="max-w-[8.5rem] shrink-0 truncate font-mono text-micro text-l3">
                    {picked ? picked.model : "未配连接"}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
