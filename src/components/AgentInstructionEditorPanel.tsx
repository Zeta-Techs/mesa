import { useEffect, useMemo, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Play } from "lucide-react";
import { useAppStore } from "../store";
import { AGENTS, type DetectResult, type Profile, type ProjectDto } from "../types";
import { toast } from "../toast";
import { openQuickChat } from "../quick-chat-launch";
import { chatEligibleModelsForProfile } from "../chat-model-eligibility";
import {
  buildLocalInstructionPreview,
  classifyInstructionDelivery,
  detectInstructionPrivilegeOverreach,
  diffInstructionLines,
  emptyAgentInstructionRecord,
  emptyInstructionStore,
  INSTRUCTION_PATH_OPTIONS,
  KNOWN_INSTRUCTION_AGENTS,
  type AgentInstructionRecordDto,
  type AgentInstructionStoreDto,
  type ConnectionInstructionMode,
  type ConnectionInstructionOverrideDto,
  type InstructionDeliveryMode,
  type InstructionPathKind,
} from "../agent-instructions";
import { shortWhen } from "../rel-time";
import {
  syncNeedsAttention,
  useInstructionSync,
  type InstructionSyncKeep,
} from "../instruction-sync";
import AgentIcon from "./AgentIcon";
import {
  InstructionDiffLines,
  InstructionSyncNotice,
  InstructionSyncRow,
  OwnGlobalInstruction,
} from "./InstructionGlobalSync";
import InstructionLayerPreviewCard, {
  type RoleOptionForPreview,
} from "./InstructionLayerPreviewCard";
import type { ExpertDto } from "../experts";
import type { StructuredPreferenceKey } from "../instruction-layering";
import type { ProjectConfigReadDto } from "../types";
import {
  Collapse,
  FoldMark,
  InlineNotice,
  MenuSelect,
  primaryActionClass,
  secondaryActionClass,
  surfaceFieldClass,
  Toggle,
} from "./PageFrame";
import { Card, Row } from "./SettingsPrimitives";

const FALLBACK_PREVIEW_ROLES: readonly RoleOptionForPreview[] = [
  {
    id: "evidence-auditor",
    name: "原文与证据核对",
    permission: "discuss",
    scopeDirs: [],
    instructions: "独立核对文中统计量与来源，输出原句、页码与不确定性；输出格式：Markdown 表格。",
  },
  {
    id: "table-curator",
    name: "主表与单位整理",
    permission: "specialist",
    scopeDirs: ["analysis"],
    instructions: "统一主表单位并输出修订草稿；只改隔离目录内表格。",
  },
];

const SAMPLE_TRIAL_PROMPT =
  "请简短说明你收到的回答规范与输出格式要求（无需调用外部工具或读写项目文件）。";

/** 落点的白话说明，写在「实际发出去的内容」里 */
const DELIVERY_PLAIN: Record<InstructionDeliveryMode, string> = {
  system_append: "作为系统指令发送。",
  first_message: "附在第一句话前面，只发一次。",
  cli_managed: "Mesa 不附带内容，由 CLI 自己读项目里的规则文件。",
  unverified: "还不能确认这个版本收不收得到。",
};

type AgentDraft = Partial<
  Pick<
    AgentInstructionRecordDto,
    "body" | "inheritPersonal" | "requireSystemLevel" | "syncGlobal"
  >
>;
type ConnectionDraft = { mode: ConnectionInstructionMode; body: string };

function omitKey<T>(map: Record<string, T>, key: string): Record<string, T> {
  const { [key]: _gone, ...rest } = map;
  return rest;
}

function FoldSection({
  title,
  summary,
  open,
  onToggle,
  mark,
  className = "",
  children,
}: {
  title: string;
  /** 收着时也看得到的一句现状 */
  summary?: string;
  open: boolean;
  onToggle: () => void;
  mark: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={className}>
      <button
        type="button"
        data-instruction-fold={mark}
        aria-expanded={open}
        onClick={onToggle}
        className="-ml-1 flex min-h-8 max-w-full items-center gap-1 rounded-md pr-2 text-left text-xs font-medium text-l2 hover:bg-hover hover:text-l1"
      >
        <FoldMark open={open} />
        <span className="shrink-0">{title}</span>
        {summary && (
          <span data-fold-summary={mark} className="ml-1 min-w-0 truncate font-normal text-l3">
            {summary}
          </span>
        )}
      </button>
      <Collapse open={open}>{children}</Collapse>
    </section>
  );
}

export function AgentInstructionEditorPanel({
  initialAgent,
  agents,
  profiles,
  projects: projectsProp,
}: {
  initialAgent?: string | null;
  agents: readonly DetectResult[];
  profiles: readonly Profile[];
  projects?: readonly ProjectDto[];
}) {
  const gateways = useAppStore((s) => s.gateways);
  const [loadedProjects, setLoadedProjects] = useState<ProjectDto[]>([]);
  const projects: readonly ProjectDto[] = projectsProp ?? loadedProjects;
  const [storeDto, setStoreDto] = useState<AgentInstructionStoreDto>(() => emptyInstructionStore());
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const [moreOpen, setMoreOpen] = useState(false);
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [checkOpen, setCheckOpen] = useState(false);
  const [selectedAgent, setSelectedAgent] = useState<string>(() =>
    initialAgent && (KNOWN_INSTRUCTION_AGENTS as readonly string[]).includes(initialAgent)
      ? initialAgent
      : "claude-code",
  );

  useEffect(() => {
    if (initialAgent && (KNOWN_INSTRUCTION_AGENTS as readonly string[]).includes(initialAgent)) {
      setSelectedAgent(initialAgent);
    }
  }, [initialAgent]);

  // 草稿只记改过的部分，按 Agent / 连接各存一份：切到别家不丢，点保存才落盘
  const [personalEdit, setPersonalEdit] = useState<string | null>(null);
  const [agentEdits, setAgentEdits] = useState<Record<string, AgentDraft>>({});
  const [connEdits, setConnEdits] = useState<Record<string, ConnectionDraft>>({});
  const [versionLabelDraft, setVersionLabelDraft] = useState("");
  const [pickedVersionId, setPickedVersionId] = useState<string>("");
  const [selectedProfileId, setSelectedProfileId] = useState<string>("");

  const [selectedProjectPath, setSelectedProjectPath] = useState<string>("");
  const [compareProjectPath, setCompareProjectPath] = useState<string>("");
  const [selectedRoleId, setSelectedRoleId] = useState<string>("");
  const [roleOptions, setRoleOptions] = useState<RoleOptionForPreview[]>(() => [
    ...FALLBACK_PREVIEW_ROLES,
  ]);
  const [projectRulesByPath, setProjectRulesByPath] = useState<
    Record<string, { rules: string[]; locked: string[] }>
  >({});
  const [ignoredPrefs, setIgnoredPrefs] = useState<StructuredPreferenceKey[]>([]);
  const [selectedPathKind, setSelectedPathKind] = useState<InstructionPathKind>("new_chat");

  useEffect(() => {
    let alive = true;
    setLoading(true);
    invoke<AgentInstructionStoreDto>("get_agent_instructions")
      .then((dto) => {
        if (!alive || !dto) return;
        setStoreDto(dto);
      })
      .catch((e) => {
        if (alive) toast(`读取 Agent 指令失败：${String(e)}`, "warning");
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (projectsProp !== undefined) return;
    let alive = true;
    invoke<ProjectDto[]>("list_projects")
      .then((rows) => {
        if (alive && Array.isArray(rows)) setLoadedProjects(rows);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [projectsProp]);

  useEffect(() => {
    const paths = [selectedProjectPath, compareProjectPath].filter(Boolean);
    if (paths.length === 0) {
      setRoleOptions([...FALLBACK_PREVIEW_ROLES]);
      return;
    }
    let alive = true;
    void Promise.all([
      selectedProjectPath
        ? invoke<ExpertDto[]>("experts_list", { projectRoot: selectedProjectPath }).catch(
            () => [] as ExpertDto[],
          )
        : Promise.resolve([] as ExpertDto[]),
      ...paths.map((p) =>
        invoke<ProjectConfigReadDto>("read_project_config", { path: p })
          .then((r) => ({ path: p, settings: r?.config?.settings ?? [] }))
          .catch(() => ({ path: p, settings: [] as string[] })),
      ),
    ]).then(([experts, ...cfgRows]) => {
      if (!alive) return;
      if (Array.isArray(experts) && experts.length > 0) {
        setRoleOptions(
          experts.map((e) => ({
            id: e.id,
            name: e.name,
            permission: e.role === "specialist" ? "specialist" : e.permission,
            scopeDirs: e.scopeDirs,
            instructions: e.instructions,
          })),
        );
      } else {
        setRoleOptions([...FALLBACK_PREVIEW_ROLES]);
      }
      if (cfgRows.length > 0) {
        setProjectRulesByPath((prev) => {
          const next = { ...prev };
          for (const row of cfgRows) {
            const locked = row.settings.filter((s) => /不得|严禁|必须|务必|禁止/.test(s));
            const rules = row.settings.filter((s) => !locked.includes(s));
            next[row.path] = { rules, locked };
          }
          return next;
        });
      }
    });
    return () => {
      alive = false;
    };
  }, [selectedProjectPath, compareProjectPath]);

  const currentRecord = useMemo(
    () => storeDto.agents[selectedAgent] ?? emptyAgentInstructionRecord(selectedAgent),
    [storeDto.agents, selectedAgent],
  );

  const draft = agentEdits[selectedAgent];
  const agentDraft = draft?.body ?? currentRecord.body ?? "";
  const inheritPersonal = draft?.inheritPersonal ?? currentRecord.inheritPersonal !== false;
  const requireSystemLevel = draft?.requireSystemLevel ?? Boolean(currentRecord.requireSystemLevel);
  const personalDraft = personalEdit ?? storeDto.personalDefault ?? "";
  const savedSync = Boolean(currentRecord.syncGlobal);
  const syncGlobal = draft?.syncGlobal ?? savedSync;
  const sync = useInstructionSync(selectedAgent, selectedProfileId, savedSync);
  const syncStatus = sync.statuses[selectedAgent];

  function editAgent(patch: AgentDraft) {
    setAgentEdits((prev) => ({ ...prev, [selectedAgent]: { ...prev[selectedAgent], ...patch } }));
  }

  const agentProfiles = useMemo(
    () => profiles.filter((p) => p.agent === selectedAgent),
    [profiles, selectedAgent],
  );

  useEffect(() => {
    const firstId = agentProfiles[0]?.id ?? "";
    setSelectedProfileId((prev) =>
      agentProfiles.some((p) => p.id === prev) ? prev : firstId,
    );
  }, [agentProfiles]);

  const savedConn = storeDto.connections[selectedProfileId];
  const connMode = connEdits[selectedProfileId]?.mode ?? savedConn?.mode ?? "inherit";
  const connDraft = connEdits[selectedProfileId]?.body ?? savedConn?.body ?? "";

  function editConnection(patch: Partial<ConnectionDraft>) {
    if (!selectedProfileId) return;
    setConnEdits((prev) => ({
      ...prev,
      [selectedProfileId]: { mode: connMode, body: connDraft, ...patch },
    }));
  }

  // 和已保存的不一样才算没保存（改回原样不算）
  const personalDirty = personalDraft !== (storeDto.personalDefault ?? "");
  const dirtyAgents = useMemo(
    () =>
      Object.keys(agentEdits).filter((id) => {
        const rec = storeDto.agents[id] ?? emptyAgentInstructionRecord(id);
        const d = agentEdits[id]!;
        return (
          (d.body !== undefined && d.body !== (rec.body ?? "")) ||
          (d.inheritPersonal !== undefined &&
            d.inheritPersonal !== (rec.inheritPersonal !== false)) ||
          (d.requireSystemLevel !== undefined &&
            d.requireSystemLevel !== Boolean(rec.requireSystemLevel)) ||
          (d.syncGlobal !== undefined && d.syncGlobal !== Boolean(rec.syncGlobal))
        );
      }),
    [agentEdits, storeDto.agents],
  );
  const dirtyConnections = useMemo(
    () =>
      Object.keys(connEdits).filter((id) => {
        const saved = storeDto.connections[id];
        const d = connEdits[id]!;
        return d.mode !== (saved?.mode ?? "inherit") || d.body !== (saved?.body ?? "");
      }),
    [connEdits, storeDto.connections],
  );
  const hasUnsavedDraft =
    personalDirty || dirtyAgents.length > 0 || dirtyConnections.length > 0;

  const navItems = useMemo(() => {
    return KNOWN_INSTRUCTION_AGENTS.map((id) => {
      const meta = AGENTS.find((a) => a.id === id);
      const det = agents.find((a) => a.id === id);
      const rec = storeDto.agents[id];
      const ownProfiles = profiles.filter((p) => p.agent === id);
      const installed = Boolean(det?.binaryPath);
      const hasBrokenProfile = ownProfiles.some(
        (p) =>
          p.slotMissing ||
          p.connectionStatus === "probe_failed" ||
          p.connectionStatus === "credential_missing",
      );
      const strictConflict =
        Boolean(rec?.requireSystemLevel && rec?.body?.trim()) &&
        classifyInstructionDelivery({
          agent: id,
          pathKind: "new_chat",
          accountType: ownProfiles[0]?.accountType ?? "api",
          cliInstalled: installed,
          cliVersion: det?.version ?? null,
          directApiEligible: id !== "cursor" && (ownProfiles[0]?.accountType ?? "api") === "api",
          hasInstructionText: true,
          hasRepoRules: false,
          requireSystemLevel: true,
        }).strictBlocked;
      return {
        id,
        label: meta?.label ?? id,
        note:
          hasBrokenProfile ||
          strictConflict ||
          syncNeedsAttention(sync.statuses[id]?.state) ||
          (!installed && ownProfiles.length > 0)
            ? "需处理"
            : dirtyAgents.includes(id) || ownProfiles.some((p) => dirtyConnections.includes(p.id))
              ? "未保存"
              : !installed
                ? "未安装"
                : rec?.body?.trim()
                  ? "已写"
                  : "",
      };
    });
  }, [agents, profiles, storeDto.agents, sync.statuses, dirtyAgents, dirtyConnections]);

  const selectedDet = useMemo(
    () => agents.find((a) => a.id === selectedAgent),
    [agents, selectedAgent],
  );
  const selectedProfile = useMemo(
    () => agentProfiles.find((p) => p.id === selectedProfileId) ?? null,
    [agentProfiles, selectedProfileId],
  );
  const selectedProject: ProjectDto | null = useMemo(
    () => projects.find((p) => p.path === selectedProjectPath) ?? null,
    [projects, selectedProjectPath],
  );
  const compareProject: ProjectDto | null = useMemo(
    () => projects.find((p) => p.path === compareProjectPath) ?? null,
    [projects, compareProjectPath],
  );
  const selectedRole: RoleOptionForPreview | null = useMemo(
    () => roleOptions.find((r) => r.id === selectedRoleId) ?? null,
    [roleOptions, selectedRoleId],
  );

  const directApiEligible = useMemo(() => {
    if (!selectedProfile) return selectedAgent !== "cursor";
    if (selectedProfile.accountType === "official" || selectedAgent === "cursor") return false;
    return true;
  }, [selectedProfile, selectedAgent]);

  // 纯本地零费用组合预览（0 网络请求、0 模型计费）
  const previewInput = useMemo(
    () => ({
      personalDraft,
      agentDraft,
      inheritPersonal,
      requireSystemLevel,
      connectionMode: connMode,
      connectionDraft: connDraft,
      agent: selectedAgent,
      profileId: selectedProfile?.id ?? null,
      accountType: selectedProfile?.accountType ?? "api",
      cliInstalled: Boolean(selectedDet?.binaryPath),
      cliVersion: selectedDet?.version ?? null,
      directApiEligible,
      // 刚打开还没保存的，按保存后的样子预览
      syncedGlobally: syncGlobal && (!savedSync || sync.covers),
    }),
    [
      personalDraft,
      agentDraft,
      inheritPersonal,
      requireSystemLevel,
      connMode,
      connDraft,
      selectedAgent,
      selectedProfile,
      selectedDet,
      directApiEligible,
      syncGlobal,
      savedSync,
      sync.covers,
    ],
  );
  // 该家在全部四类场景下的投递表现（供用户核对普通/恢复/终端/无头差异）
  const fourPathMatrix = useMemo(
    () =>
      INSTRUCTION_PATH_OPTIONS.map((opt) => ({
        ...opt,
        preview: buildLocalInstructionPreview({
          ...previewInput,
          projectInstruction: selectedProject
            ? `（发送时再附上项目「${selectedProject.name}」的规则与长期知识）`
            : null,
          pathKind: opt.id,
          hasRepoRules: Boolean(selectedProject),
        }),
      })),
    [previewInput, selectedProject],
  );
  const preview = (fourPathMatrix.find((row) => row.id === selectedPathKind) ?? fourPathMatrix[0]!)
    .preview;
  // 这个场景下共用与专属两段是 CLI 从全局指令里读的，不在 Mesa 发的内容里
  const readFromGlobal =
    previewInput.syncedGlobally && selectedPathKind !== "headless_inspect"
      ? [preview.personalSegment, preview.agentSegment].filter(Boolean).join("\n\n")
      : "";

  const privilegeWarnings = useMemo(
    () =>
      detectInstructionPrivilegeOverreach(
        [personalDraft, agentDraft, connDraft].join("\n"),
      ),
    [personalDraft, agentDraft, connDraft],
  );

  // 试跑和平时说话都是新开对话：会不会被拦按这一种算，不随预览里选的场景、项目变
  const hasOwnText = Boolean(
    preview.personalSegment || preview.agentSegment || preview.connectionSegment,
  );
  const newChatReport = buildLocalInstructionPreview({
    ...previewInput,
    pathKind: "new_chat",
    hasRepoRules: false,
  }).delivery;

  const versions = currentRecord.versions;
  const activeIndex = versions.findIndex((v) => v.id === currentRecord.activeVersionId);
  // 默认和正在用的前一版比
  const compareVersion =
    versions.find((v) => v.id === pickedVersionId) ??
    versions[activeIndex > 0 ? activeIndex - 1 : activeIndex === 0 ? 1 : versions.length - 1] ??
    versions[0] ??
    null;
  const diffLines = useMemo(
    () =>
      compareVersion ? diffInstructionLines(compareVersion.body, agentDraft) : [],
    [compareVersion, agentDraft],
  );

  async function handleSave() {
    if (saving || !hasUnsavedDraft) return;
    setSaving(true);
    try {
      // 存好一份就清掉那份草稿：中途失败时，没存上的还留在页面里
      if (personalDirty) {
        const updated = await invoke<AgentInstructionStoreDto>("save_personal_instruction", {
          body: personalDraft,
        });
        setStoreDto((prev) => ({ ...prev, personalDefault: updated.personalDefault }));
        setPersonalEdit(null);
      }
      for (const id of dirtyAgents) {
        const saved = storeDto.agents[id] ?? emptyAgentInstructionRecord(id);
        const d = agentEdits[id]!;
        const adopt = (rec: AgentInstructionRecordDto) =>
          setStoreDto((prev) => ({ ...prev, agents: { ...prev.agents, [id]: rec } }));
        const setSync = (enabled: boolean) =>
          invoke<AgentInstructionRecordDto>("set_instruction_sync", { agent: id, enabled });
        const wantSync = d.syncGlobal ?? Boolean(saved.syncGlobal);
        // 先撤后存、先存后写：关同步不受新正文影响，开同步写的就是刚存的这份
        if (saved.syncGlobal && !wantSync) adopt(await setSync(false));
        const { syncGlobal: _sync, ...textEdits } = d;
        if (Object.keys(textEdits).length > 0) {
          adopt(
            await invoke<AgentInstructionRecordDto>("save_agent_instruction", {
              agent: id,
              body: d.body ?? saved.body ?? "",
              inheritPersonal: d.inheritPersonal ?? saved.inheritPersonal !== false,
              requireSystemLevel: d.requireSystemLevel ?? Boolean(saved.requireSystemLevel),
              versionLabel: null,
            }),
          );
          setAgentEdits((prev) => ({ ...prev, [id]: { syncGlobal: wantSync } }));
        }
        if (!saved.syncGlobal && wantSync) adopt(await setSync(true));
        setAgentEdits((prev) => omitKey(prev, id));
      }
      for (const id of dirtyConnections) {
        const saved = await invoke<ConnectionInstructionOverrideDto>(
          "save_connection_instruction",
          { profileId: id, ...connEdits[id]! },
        );
        setStoreDto((prev) => ({
          ...prev,
          connections:
            saved.mode === "inherit" && !saved.body
              ? omitKey(prev.connections, id)
              : { ...prev.connections, [id]: saved },
        }));
        setConnEdits((prev) => omitKey(prev, id));
      }
      toast("已保存，新开的对话按这份发", "success");
    } catch (e) {
      toast(`保存指令失败：${String(e)}`, "error");
    } finally {
      setSaving(false);
      sync.refresh();
    }
  }

  async function handleResolveSync(keep: InstructionSyncKeep) {
    if (saving) return;
    setSaving(true);
    try {
      const rec = await invoke<AgentInstructionRecordDto>("resolve_instruction_sync", {
        agent: selectedAgent,
        keep,
      });
      setStoreDto((prev) => ({ ...prev, agents: { ...prev.agents, [selectedAgent]: rec } }));
      // 选了文件里的，这家没保存的改动就不要了
      if (keep === "file") setAgentEdits((prev) => omitKey(prev, selectedAgent));
      toast(rec.syncGlobal ? "已同步" : "已关掉同步", "success");
    } catch (e) {
      toast(`同步没做成：${String(e)}`, "error");
    } finally {
      setSaving(false);
      sync.refresh();
    }
  }

  /** 正文已由后端写成某个版本：收下新记录，只丢掉正文草稿，没保存的开关还留着 */
  function adoptRecord(rec: AgentInstructionRecordDto) {
    setStoreDto((prev) => ({ ...prev, agents: { ...prev.agents, [selectedAgent]: rec } }));
    setAgentEdits((prev) => {
      const { body: _saved, ...rest } = prev[selectedAgent] ?? {};
      return { ...prev, [selectedAgent]: rest };
    });
    setPickedVersionId("");
    sync.refresh();
  }

  async function handleForkVersion() {
    if (saving) return;
    setSaving(true);
    try {
      const label = versionLabelDraft.trim() || `副本 ${versions.length + 1}`;
      adoptRecord(
        await invoke<AgentInstructionRecordDto>("fork_agent_instruction_version", {
          agent: selectedAgent,
          sourceVersionId: currentRecord.activeVersionId ?? null,
          newLabel: label,
          overrideBody: agentDraft,
        }),
      );
      setVersionLabelDraft("");
      toast(`已存为「${label}」`, "success");
    } catch (e) {
      toast(`另存版本失败：${String(e)}`, "error");
    } finally {
      setSaving(false);
    }
  }

  async function handleRestoreVersion() {
    if (saving || !compareVersion) return;
    setSaving(true);
    try {
      adoptRecord(
        await invoke<AgentInstructionRecordDto>("reset_agent_instruction_prev", {
          agent: selectedAgent,
          targetVersionId: compareVersion.id,
        }),
      );
      toast(`已恢复「${compareVersion.label}」`, "success");
    } catch (e) {
      toast(`恢复版本失败：${String(e)}`, "warning");
    } finally {
      setSaving(false);
    }
  }

  const trialMeta = useMemo(() => {
    if (!selectedProfile) return null;
    const elig = chatEligibleModelsForProfile(selectedProfile);
    if (elig.hasOnlyNonChatModels) return null;
    const model =
      elig.models[0] ||
      (selectedProfile.accountType === "official" ? "CLI 官方默认模型" : "连接默认模型");
    const gw = selectedProfile.gatewayId
      ? gateways.find((g) => g.id === selectedProfile.gatewayId)
      : null;
    const billing =
      selectedProfile.accountType === "official"
        ? "使用官方账号 / 订阅额度"
        : gw?.noAuth
          ? "免密钥本地端点"
          : "按量 API 计费（产生真实模型调用）";
    return { model, billing };
  }, [selectedProfile, gateways]);

  function handleRunTrial() {
    if (!selectedProfile || !trialMeta) return;
    if (newChatReport.strictBlocked) {
      toast(newChatReport.strictBlockReason ?? "「只按系统级发送」开着，当前连接做不到", "error");
      return;
    }
    if (hasUnsavedDraft) {
      toast("有改动没保存，先点「保存」再试跑", "warning");
      return;
    }
    void openQuickChat(SAMPLE_TRIAL_PROMPT, {
      id: selectedProfile.id,
      agent: selectedProfile.agent,
      models: selectedProfile.models,
    });
  }

  const agentLabel =
    AGENTS.find((a) => a.id === selectedAgent)?.label ?? selectedAgent;

  // 收着的「更多设置」也要看得出改过哪几项
  const customConnectionCount = agentProfiles.filter(
    (p) => (connEdits[p.id]?.mode ?? storeDto.connections[p.id]?.mode ?? "inherit") !== "inherit",
  ).length;
  const moreSummary = [
    !inheritPersonal && "不带共用指令",
    requireSystemLevel && "只按系统级发送",
    syncGlobal && "同步到全局指令",
    customConnectionCount > 0 && `${customConnectionCount} 个连接单独设置`,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div data-agent-instruction-editor="1" className="max-w-3xl">
      <Card title="所有 Agent 共用" hint="每家都会收到。存在 Mesa 里，打开了同步的才会写进它自己的全局指令。">
        <textarea
          rows={4}
          aria-label="所有 Agent 共用的指令"
          data-personal-instruction-input="1"
          disabled={loading || saving}
          value={personalDraft}
          onChange={(e) => setPersonalEdit(e.target.value)}
          placeholder="例如：回答优先用中文，保留关键英文学术术语与单位"
          className={`${surfaceFieldClass} my-2.5 block resize-y leading-6 text-l1`}
        />
      </Card>

      <Card
        title="只给某一家"
        hint={
          inheritPersonal
            ? `接在共用指令后面，只发给 ${agentLabel}。没有就空着。`
            : `${agentLabel} 只收这一段，不带共用指令。`
        }
        action={
          <span data-instruction-agent-select="1" className="inline-flex">
            <MenuSelect
              aria-label="选择 Agent"
              className="w-48"
              value={selectedAgent}
              onChange={setSelectedAgent}
              options={navItems.map((item) => ({
                value: item.id,
                label: item.note ? `${item.label} · ${item.note}` : item.label,
                short: item.label,
                icon: <AgentIcon agent={item.id} label={item.label} size={15} />,
              }))}
            />
          </span>
        }
      >
        <textarea
          rows={4}
          aria-label={`${agentLabel} 专属指令`}
          data-agent-instruction-input="1"
          disabled={loading || saving}
          value={agentDraft}
          onChange={(e) => editAgent({ body: e.target.value })}
          placeholder="例如：修改代码或脚本前先说明涉及哪些文件，完成后列出执行过的验证命令"
          className={`${surfaceFieldClass} mt-2.5 block resize-y leading-6 text-l1`}
        />
        {newChatReport.strictBlocked && (
          <div data-strict-block-alert="1" className="pt-2">
            <InlineNotice>
              「只按系统级发送」开着，但{selectedProfile ? `「${selectedProfile.name}」` : agentLabel}
              新开对话时只能{newChatReport.modeLabel}，发送会被拦下。
              <button
                type="button"
                data-strict-off="1"
                className="ml-1 text-link hover:underline"
                onClick={() => editAgent({ requireSystemLevel: false })}
              >
                关掉这一项
              </button>
            </InlineNotice>
          </div>
        )}
        <InstructionSyncNotice
          status={syncStatus}
          mesaText={[
            currentRecord.inheritPersonal !== false ? storeDto.personalDefault.trim() : "",
            currentRecord.body.trim(),
          ]
            .filter(Boolean)
            .join("\n\n")}
          busy={saving}
          onResolve={(keep) => void handleResolveSync(keep)}
        />
        <OwnGlobalInstruction agentLabel={agentLabel} status={syncStatus} />
        <FoldSection
          title="更多设置"
          summary={moreSummary || undefined}
          open={moreOpen}
          onToggle={() => setMoreOpen((v) => !v)}
          mark="more"
          className="py-1.5"
        >
          <div className="divide-y divide-hairline">
            <Row label="带上共用指令" hint={`关掉后，${agentLabel} 只收上面这一段。`}>
              <span data-inherit-personal-toggle="1" className="inline-flex">
                <Toggle
                  checked={inheritPersonal}
                  disabled={saving}
                  onChange={(v) => editAgent({ inheritPersonal: v })}
                  label="带上共用指令"
                />
              </span>
            </Row>
            <InstructionSyncRow
              agentLabel={agentLabel}
              status={syncStatus}
              checked={syncGlobal}
              strict={requireSystemLevel}
              busy={saving}
              onChange={(v) => editAgent({ syncGlobal: v })}
            />
            <Row
              label="只按系统级发送"
              hint={
                syncGlobal
                  ? "已选同步到全局指令，这一项用不上。"
                  : "当前连接做不到时直接拦下，不会退成附在第一句话前面。"
              }
              disabled={syncGlobal}
            >
              <span data-strict-system-toggle="1" className="inline-flex">
                <Toggle
                  checked={requireSystemLevel}
                  disabled={saving || syncGlobal}
                  onChange={(v) => editAgent({ requireSystemLevel: v })}
                  label="只按系统级发送"
                />
              </span>
            </Row>
            {agentProfiles.length > 0 && (
              <Row
                label="按连接单独设置"
                hint={
                  syncGlobal
                    ? "同步的那段每个连接都会读到，选「不带指令」也拦不住。"
                    : "某个连接要多说几句，或者不带指令时用。"
                }
                extra={
                  connMode === "append" ? (
                    <textarea
                      rows={2}
                      aria-label="这个连接的补充说明"
                      data-connection-instruction-input="1"
                      disabled={saving}
                      value={connDraft}
                      onChange={(e) => editConnection({ body: e.target.value })}
                      placeholder="例如：公司网关仅使用已许可的公开术语表，不上传受控附录"
                      className={`${surfaceFieldClass} block resize-y leading-6 text-l1`}
                    />
                  ) : undefined
                }
              >
                <MenuSelect
                  aria-label="选择连接"
                  className="w-40"
                  value={selectedProfileId}
                  onChange={setSelectedProfileId}
                  options={agentProfiles.map((p) => ({ value: p.id, label: p.name }))}
                />
                <MenuSelect
                  aria-label="这个连接怎么带指令"
                  className="w-36"
                  disabled={saving}
                  value={connMode}
                  onChange={(v) => editConnection({ mode: v as ConnectionInstructionMode })}
                  options={[
                    { value: "inherit", label: "照上面发送" },
                    { value: "append", label: "再加一段" },
                    { value: "disable", label: "不带指令" },
                  ]}
                />
              </Row>
            )}
          </div>
        </FoldSection>
      </Card>

      {privilegeWarnings.length > 0 && (
        <InlineNotice tone="warn" className="mt-3">
          写了「{privilegeWarnings.join("、")}」，但指令改不了权限。账号、可写目录、审批和联网仍按对话里选的权限执行。
        </InlineNotice>
      )}

      <div className="mt-4 flex items-center justify-end gap-3">
        {hasUnsavedDraft && (
          <span data-unsaved-draft-badge="1" className="text-xs text-warn-text">
            有改动未保存
          </span>
        )}
        <button
          type="button"
          data-save-instruction-btn="1"
          disabled={loading || saving || !hasUnsavedDraft}
          onClick={() => void handleSave()}
          className={primaryActionClass}
        >
          {saving ? "保存中…" : "保存"}
        </button>
      </div>

      <div className="mt-4 space-y-1 border-t border-hairline pt-3">
        <FoldSection
          title="实际发出去的内容"
          summary={`${agentLabel} · ${hasOwnText ? newChatReport.modeLabel : "还没写指令"}`}
          open={checkOpen}
          onToggle={() => setCheckOpen((v) => !v)}
          mark="check"
        >
          <div className="space-y-3 pb-3 pt-2 text-xs">
            <div className="grid grid-cols-[repeat(auto-fit,minmax(11rem,1fr))] gap-3">
              <div data-instruction-scene="1" className="space-y-1">
                <p className="text-l3">场景</p>
                <MenuSelect
                  aria-label="选择场景"
                  value={selectedPathKind}
                  onChange={(v) => setSelectedPathKind(v as InstructionPathKind)}
                  menuMinWidth={320}
                  options={fourPathMatrix.map((row) => ({
                    value: row.id,
                    label: `${row.label} · ${row.preview.delivery.modeLabel}`,
                    short: row.label,
                  }))}
                />
              </div>
              <div className="space-y-1">
                <p className="text-l3">项目</p>
                <MenuSelect
                  aria-label="预览目标项目"
                  value={selectedProjectPath}
                  onChange={setSelectedProjectPath}
                  options={[
                    { value: "", label: "无项目" },
                    ...projects.map((p) => ({ value: p.path, label: p.name })),
                  ]}
                />
              </div>
              <div className="space-y-1">
                <p className="text-l3">角色</p>
                <MenuSelect
                  aria-label="预览角色职责"
                  value={selectedRoleId}
                  onChange={setSelectedRoleId}
                  options={[
                    { value: "", label: "不带角色" },
                    ...roleOptions.map((r) => ({ value: r.id, label: r.name })),
                  ]}
                />
              </div>
              {selectedProject && selectedRole && (
                <div className="space-y-1">
                  <p className="text-l3">对照另一个项目</p>
                  <MenuSelect
                    aria-label="对照第二项目"
                    value={compareProjectPath}
                    onChange={setCompareProjectPath}
                    options={[
                      { value: "", label: "不对照" },
                      ...projects
                        .filter((p) => p.path !== selectedProjectPath)
                        .map((p) => ({ value: p.path, label: p.name })),
                    ]}
                  />
                </div>
              )}
            </div>

            <div className="ccode-well rounded-xl border border-hairline px-4 py-3">
              <p data-delivery-mode={preview.delivery.mode} className="leading-5 text-l3">
                {preview.delivery.strictBlocked
                  ? `这个场景只能${preview.delivery.modeLabel}，「只按系统级发送」开着，会被拦下。`
                  : readFromGlobal
                    ? `已同步：${agentLabel} 从自己的全局指令里读到${preview.combinedText ? "前面的内容，Mesa 再附上最后这段" : "这些，Mesa 不重复附带"}。`
                    : `${preview.delivery.modeLabel}：${DELIVERY_PLAIN[preview.delivery.mode]}`}
              </p>
              <pre
                data-combined-preview-text="1"
                className={`mt-2 max-h-56 overflow-y-auto whitespace-pre-wrap break-words font-sans text-sm leading-6 ${
                  preview.combinedText || readFromGlobal ? "text-l2" : "text-l4"
                }`}
              >
                {[readFromGlobal, preview.combinedText].filter(Boolean).join("\n\n") ||
                  "还没写指令，发送时不附带任何内容。"}
              </pre>
            </div>

            {/* 只有共用和专属两段时，上面的全文已经说清来源；带上项目或角色才需要逐层看 */}
            {(selectedProject || selectedRole) && (
              <InstructionLayerPreviewCard
                layerInput={{
                  personalText: personalDraft,
                  agentText: agentDraft,
                  agentVersionId: currentRecord.activeVersionId,
                  inheritPersonal,
                  connectionMode: connMode,
                  connectionText: connDraft,
                  connectionName: selectedProfile?.name ?? null,
                  projectName: selectedProject?.name ?? null,
                  projectRules: selectedProject
                    ? (projectRulesByPath[selectedProject.path]?.rules ?? [])
                    : [],
                  lockedRules: selectedProject
                    ? (projectRulesByPath[selectedProject.path]?.locked ?? [])
                    : [],
                  roleId: selectedRole?.id ?? null,
                  roleName: selectedRole?.name ?? null,
                  rolePermission: selectedRole?.permission ?? null,
                  roleScopeDirs: selectedRole?.scopeDirs ?? [],
                  roleInstructions: selectedRole?.instructions ?? null,
                  runtimeExecution: {
                    permission: selectedPathKind === "headless_inspect" ? "discuss" : "write_tree",
                    allowedWriteRoots: selectedPathKind === "headless_inspect" ? [] : ["."],
                    networkAllowed: false,
                  },
                }}
                ignoredPreferenceKeys={ignoredPrefs}
                onToggleIgnorePreference={(key) =>
                  setIgnoredPrefs((prev) =>
                    prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
                  )
                }
                compareConfig={
                  selectedRole && selectedProject && compareProject
                    ? {
                        store: {
                          ...storeDto,
                          personalDefault: personalDraft,
                          agents: {
                            ...storeDto.agents,
                            [selectedAgent]: {
                              ...currentRecord,
                              body: agentDraft,
                              inheritPersonal,
                            },
                          },
                        },
                        agent: selectedAgent,
                        profileId: selectedProfile?.id ?? null,
                        connectionName: selectedProfile?.name ?? null,
                        role: selectedRole,
                        projectA: {
                          projectName: selectedProject.name,
                          projectRules: projectRulesByPath[selectedProject.path]?.rules ?? [],
                          lockedRules: projectRulesByPath[selectedProject.path]?.locked ?? [],
                          runtimePermission:
                            selectedPathKind === "headless_inspect" ? "discuss" : "write_tree",
                          allowedWriteRoots: selectedPathKind === "headless_inspect" ? [] : ["."],
                        },
                        projectB: {
                          projectName: compareProject.name,
                          projectRules: projectRulesByPath[compareProject.path]?.rules ?? [],
                          lockedRules: projectRulesByPath[compareProject.path]?.locked ?? [],
                          runtimePermission:
                            selectedPathKind === "headless_inspect" ? "discuss" : "write_tree",
                          allowedWriteRoots: selectedPathKind === "headless_inspect" ? [] : ["."],
                        },
                      }
                    : null
                }
              />
            )}

            {preview.delivery.requiresTerminalNotice && (
              <InlineNotice tone="warn">{preview.delivery.requiresTerminalNotice}</InlineNotice>
            )}

            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
              {selectedProfile && trialMeta ? (
                <>
                  <p className="min-w-0 flex-1 leading-5 text-l3">
                    {selectedProfile.name} · {trialMeta.model} · {trialMeta.billing}
                  </p>
                  <button
                    type="button"
                    data-run-sample-trial="1"
                    disabled={newChatReport.strictBlocked}
                    onClick={handleRunTrial}
                    title="打开一个新对话，发送一条示例问题"
                    className={secondaryActionClass}
                  >
                    <Play size={12.5} aria-hidden="true" />
                    用示例试跑
                  </button>
                </>
              ) : (
                <p className="leading-5 text-l3">
                  {agentLabel} 还没有能对话的连接，添加后可以在这里试跑。
                </p>
              )}
            </div>

            <details data-delivery-report="1" className="leading-5 text-l3">
              <summary>技术细节</summary>
              <div className="mt-1 space-y-0.5 pl-5">
                <p>发送方式：{preview.delivery.mesaSentLayer}</p>
                <p>接收方式：{preview.delivery.wireAcceptedAs}</p>
                <p>
                  {agentLabel} 自己还会读：{preview.delivery.cliManagedFiles.join("、")}
                </p>
                <p className="text-l4">{preview.delivery.complianceNote}</p>
              </div>
            </details>
          </div>
        </FoldSection>

        {versions.length > 0 && (
          <FoldSection
            title="历史版本"
            summary={`${agentLabel} · ${versions.length} 个`}
            open={versionsOpen}
            onToggle={() => setVersionsOpen((v) => !v)}
            mark="versions"
          >
            <div className="space-y-2.5 pb-3 pt-2">
              {versions.length > 1 && compareVersion && (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <MenuSelect
                      aria-label="选择版本"
                      className="w-64"
                      value={compareVersion.id}
                      onChange={setPickedVersionId}
                      options={[...versions].reverse().map((v) => ({
                        value: v.id,
                        label: `${v.label} · ${
                          v.id === currentRecord.activeVersionId
                            ? "正在用"
                            : shortWhen(new Date(v.createdAt).toISOString())
                        }`,
                      }))}
                    />
                    <button
                      type="button"
                      data-restore-version-btn="1"
                      disabled={saving || compareVersion.id === currentRecord.activeVersionId}
                      onClick={() => void handleRestoreVersion()}
                      className={secondaryActionClass}
                    >
                      恢复这一版
                    </button>
                  </div>
                  <div
                    data-version-diff-box="1"
                    className="ccode-well max-h-48 overflow-y-auto rounded-xl border border-hairline px-4 py-3 font-mono text-xs leading-6"
                  >
                    {diffLines.every((l) => l.kind === "same") ? (
                      <p className="font-sans text-l3">和「{compareVersion.label}」内容一致</p>
                    ) : (
                      <InstructionDiffLines lines={diffLines} />
                    )}
                  </div>
                </>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  aria-label="版本备注"
                  data-version-label-input="1"
                  value={versionLabelDraft}
                  onChange={(e) => setVersionLabelDraft(e.target.value)}
                  placeholder="给现在这份起个名字，例如：投稿前"
                  className={`${surfaceFieldClass} h-8 !w-64 text-xs text-l1`}
                />
                <button
                  type="button"
                  data-fork-version-btn="1"
                  disabled={saving}
                  onClick={() => void handleForkVersion()}
                  className={secondaryActionClass}
                >
                  另存为新版本
                </button>
              </div>
            </div>
          </FoldSection>
        )}
      </div>
    </div>
  );
}
