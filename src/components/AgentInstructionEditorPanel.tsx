import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AlertTriangle, CopyPlus, Eye, Play, RotateCcw, Save, ShieldAlert } from "lucide-react";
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
  filterAgentsForInstructionNav,
  INSTRUCTION_PATH_OPTIONS,
  KNOWN_INSTRUCTION_AGENTS,
  type AgentInstructionRecordDto,
  type AgentInstructionStoreDto,
  type ConnectionInstructionMode,
  type InstructionDeliveryMode,
  type InstructionNavFilter,
  type InstructionPathKind,
} from "../agent-instructions";
import AgentIcon from "./AgentIcon";
import InstructionLayerPreviewCard, {
  type RoleOptionForPreview,
} from "./InstructionLayerPreviewCard";
import type { ExpertDto } from "../experts";
import type { StructuredPreferenceKey } from "../instruction-layering";
import type { ProjectConfigReadDto } from "../types";
import {
  InlineNotice,
  primaryActionClass,
  quietActionClass,
  secondaryActionClass,
  surfaceFieldClass,
} from "./PageFrame";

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

function modeBadgeClass(mode: InstructionDeliveryMode): string {
  switch (mode) {
    case "system_append":
      return "bg-ok/85 text-ok-text";
    case "first_message":
      return "bg-cta/15 text-cta";
    case "cli_managed":
      return "bg-inset text-l2";
    case "unverified":
      return "bg-warn/85 text-warn-text";
  }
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

  const [navFilter, setNavFilter] = useState<InstructionNavFilter>("all");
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

  // 编辑草稿状态（仅在点击保存/复制版本/重置时落盘，草稿绝不当作已生效系统字段）
  const [personalDraft, setPersonalDraft] = useState("");
  const [agentDraft, setAgentDraft] = useState("");
  const [inheritPersonal, setInheritPersonal] = useState(true);
  const [requireSystemLevel, setRequireSystemLevel] = useState(false);
  const [versionLabelDraft, setVersionLabelDraft] = useState("");
  const [compareVersionId, setCompareVersionId] = useState<string>("");

  const [selectedProfileId, setSelectedProfileId] = useState<string>("");
  const [connMode, setConnMode] = useState<ConnectionInstructionMode>("inherit");
  const [connDraft, setConnDraft] = useState("");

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
        setPersonalDraft(dto.personalDefault ?? "");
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

  // 切换 Agent 时同步该家独立存档草稿（修改 A 绝不串入 B）
  useEffect(() => {
    setAgentDraft(currentRecord.body ?? "");
    setInheritPersonal(currentRecord.inheritPersonal !== false);
    setRequireSystemLevel(Boolean(currentRecord.requireSystemLevel));
    setVersionLabelDraft("");
    const prevVer =
      currentRecord.versions.length >= 2
        ? currentRecord.versions[currentRecord.versions.length - 2]!.id
        : (currentRecord.versions[0]?.id ?? "");
    setCompareVersionId(prevVer);
  }, [selectedAgent, currentRecord]);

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

  useEffect(() => {
    if (!selectedProfileId) {
      setConnMode("inherit");
      setConnDraft("");
      return;
    }
    const ov = storeDto.connections[selectedProfileId];
    setConnMode(ov?.mode ?? "inherit");
    setConnDraft(ov?.body ?? "");
  }, [selectedProfileId, storeDto.connections]);

  const navItems = useMemo(() => {
    return KNOWN_INSTRUCTION_AGENTS.map((id) => {
      const meta = AGENTS.find((a) => a.id === id);
      const det = agents.find((a) => a.id === id);
      const rec = storeDto.agents[id];
      const ownProfiles = profiles.filter((p) => p.agent === id);
      const installed = Boolean(det?.binaryPath);
      const configured =
        Boolean(rec?.body?.trim()) || ownProfiles.length > 0;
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
        installed,
        configured,
        needsRepair: hasBrokenProfile || strictConflict || (!installed && ownProfiles.length > 0),
      };
    });
  }, [agents, profiles, storeDto.agents]);

  const visibleNavItems = useMemo(
    () => filterAgentsForInstructionNav(navItems, navFilter),
    [navItems, navFilter],
  );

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
  const preview = useMemo(
    () =>
      buildLocalInstructionPreview({
        personalDraft,
        agentDraft,
        inheritPersonal,
        requireSystemLevel,
        connectionMode: connMode,
        connectionDraft: connDraft,
        projectInstruction: selectedProject
          ? `项目目录：${selectedProject.name}（项目规则与长期知识将在发送前按 R10/R14 分层合并）`
          : null,
        agent: selectedAgent,
        profileId: selectedProfile?.id ?? null,
        pathKind: selectedPathKind,
        accountType: selectedProfile?.accountType ?? "api",
        cliInstalled: Boolean(selectedDet?.binaryPath),
        cliVersion: selectedDet?.version ?? null,
        directApiEligible,
        hasRepoRules: Boolean(selectedProject),
      }),
    [
      personalDraft,
      agentDraft,
      inheritPersonal,
      requireSystemLevel,
      connMode,
      connDraft,
      selectedProject,
      selectedAgent,
      selectedProfile,
      selectedPathKind,
      selectedDet,
      directApiEligible,
    ],
  );

  // 该家在全部四类路径下的投递表现矩阵（供用户一眼核对普通/恢复/终端/无头差异）
  const fourPathMatrix = useMemo(
    () =>
      INSTRUCTION_PATH_OPTIONS.map((opt) => ({
        ...opt,
        report: classifyInstructionDelivery({
          agent: selectedAgent,
          pathKind: opt.id,
          accountType: selectedProfile?.accountType ?? "api",
          cliInstalled: Boolean(selectedDet?.binaryPath),
          cliVersion: selectedDet?.version ?? null,
          directApiEligible,
          hasInstructionText: preview.combinedText.trim().length > 0,
          hasRepoRules: Boolean(selectedProject),
          requireSystemLevel,
        }),
      })),
    [
      selectedAgent,
      selectedProfile,
      selectedDet,
      directApiEligible,
      preview.combinedText,
      selectedProject,
      requireSystemLevel,
    ],
  );

  const privilegeWarnings = useMemo(
    () =>
      detectInstructionPrivilegeOverreach(
        [personalDraft, agentDraft, connDraft].join("\n"),
      ),
    [personalDraft, agentDraft, connDraft],
  );

  const hasUnsavedDraft =
    personalDraft !== (storeDto.personalDefault ?? "") ||
    agentDraft !== (currentRecord.body ?? "") ||
    inheritPersonal !== (currentRecord.inheritPersonal !== false) ||
    requireSystemLevel !== Boolean(currentRecord.requireSystemLevel);

  const compareVersion = useMemo(
    () => currentRecord.versions.find((v) => v.id === compareVersionId) ?? null,
    [currentRecord.versions, compareVersionId],
  );
  const diffLines = useMemo(
    () =>
      compareVersion ? diffInstructionLines(compareVersion.body, agentDraft) : [],
    [compareVersion, agentDraft],
  );

  async function handleSaveAll() {
    if (saving) return;
    setSaving(true);
    try {
      let nextPersonal = storeDto.personalDefault;
      if (personalDraft !== storeDto.personalDefault) {
        const updatedStore = await invoke<AgentInstructionStoreDto>(
          "save_personal_instruction",
          { body: personalDraft },
        );
        nextPersonal = updatedStore.personalDefault;
      }
      const rec = await invoke<AgentInstructionRecordDto>("save_agent_instruction", {
        agent: selectedAgent,
        body: agentDraft,
        inheritPersonal,
        requireSystemLevel,
        versionLabel: versionLabelDraft.trim() || null,
      });
      let nextConns = { ...storeDto.connections };
      if (selectedProfileId) {
        const savedConn = await invoke<{
          profileId: string;
          mode: ConnectionInstructionMode;
          body: string;
          updatedAt: number;
        }>("save_connection_instruction", {
          profileId: selectedProfileId,
          mode: connMode,
          body: connDraft,
        });
        if (savedConn.mode === "inherit" && !savedConn.body) {
          delete nextConns[selectedProfileId];
        } else {
          nextConns[selectedProfileId] = savedConn;
        }
      }
      setStoreDto((prev) => ({
        ...prev,
        personalDefault: nextPersonal,
        agents: { ...prev.agents, [selectedAgent]: rec },
        connections: nextConns,
      }));
      setVersionLabelDraft("");
      toast(`已保存 ${AGENTS.find((a) => a.id === selectedAgent)?.label ?? selectedAgent} 指令版本`, "success");
    } catch (e) {
      toast(`保存指令失败：${String(e)}`, "error");
    } finally {
      setSaving(false);
    }
  }

  async function handleForkVersion() {
    if (saving) return;
    setSaving(true);
    try {
      const label =
        versionLabelDraft.trim() ||
        `副本 ${currentRecord.versions.length + 1}`;
      const rec = await invoke<AgentInstructionRecordDto>(
        "fork_agent_instruction_version",
        {
          agent: selectedAgent,
          sourceVersionId: compareVersion?.id ?? currentRecord.activeVersionId ?? null,
          newLabel: label,
          overrideBody: agentDraft,
        },
      );
      setStoreDto((prev) => ({
        ...prev,
        agents: { ...prev.agents, [selectedAgent]: rec },
      }));
      setVersionLabelDraft("");
      toast(`已复制为新版本「${label}」`, "success");
    } catch (e) {
      toast(`复制新版本失败：${String(e)}`, "error");
    } finally {
      setSaving(false);
    }
  }

  async function handleResetPrev() {
    if (saving) return;
    setSaving(true);
    try {
      const rec = await invoke<AgentInstructionRecordDto>(
        "reset_agent_instruction_prev",
        {
          agent: selectedAgent,
          targetVersionId: null,
        },
      );
      setStoreDto((prev) => ({
        ...prev,
        agents: { ...prev.agents, [selectedAgent]: rec },
      }));
      setAgentDraft(rec.body);
      toast("已重置到上一个已保存版本", "success");
    } catch (e) {
      toast(`重置版本失败：${String(e)}`, "warning");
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
    if (preview.delivery.strictBlocked) {
      toast(preview.delivery.strictBlockReason ?? "严格系统级要求阻断了当前通道", "error");
      return;
    }
    if (hasUnsavedDraft) {
      toast("当前有未保存的编辑草稿；草稿不会自动写入运行会话，请先点「保存版本」再试跑", "warning");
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

  return (
    <div
      data-agent-instruction-editor="1"
      className="grid grid-cols-1 gap-4 lg:grid-cols-12"
    >
      {/* 左列：按已安装 / 已配置 / 需修复 / 全部筛选十家 Agent */}
      <aside className="space-y-2.5 rounded-xl border border-hairline bg-canvas/70 p-3 lg:col-span-3">
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-l1">选择 Agent</p>
          <div
            role="group"
            aria-label="筛选 Agent"
            className="flex flex-wrap gap-1 text-micro"
          >
            {(
              [
                ["all", "全部"],
                ["installed", "已安装"],
                ["configured", "已配置"],
                ["needs_repair", "需修复"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                data-agent-filter={id}
                aria-pressed={navFilter === id}
                onClick={() => setNavFilter(id)}
                className={`rounded-full px-2 py-0.5 transition-colors ${
                  navFilter === id
                    ? "bg-cta font-medium text-cta-text"
                    : "bg-inset text-l3 hover:bg-hover hover:text-l1"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <ul className="space-y-1 text-xs" data-instruction-agent-list="1">
          {visibleNavItems.map((item) => {
            const active = item.id === selectedAgent;
            return (
              <li key={item.id}>
                <button
                  type="button"
                  data-instruction-agent={item.id}
                  aria-pressed={active}
                  onClick={() => setSelectedAgent(item.id)}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition-colors ${
                    active
                      ? "bg-cta/12 font-medium text-l1"
                      : "text-l2 hover:bg-hover hover:text-l1"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <AgentIcon agent={item.id} label={item.label} size={15} />
                    <span className="truncate">{item.label}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1 text-micro">
                    {item.needsRepair ? (
                      <span className="rounded-full bg-warn/80 px-1.5 py-px text-warn-text">
                        需修复
                      </span>
                    ) : item.installed ? (
                      <span className="rounded-full bg-ok/70 px-1.5 py-px text-ok-text">
                        已装
                      </span>
                    ) : (
                      <span className="text-l4">未装</span>
                    )}
                  </span>
                </button>
              </li>
            );
          })}
          {visibleNavItems.length === 0 && (
            <li className="px-2 py-4 text-center text-micro text-l4">
              当前筛选条件下无匹配 Agent
            </li>
          )}
        </ul>
      </aside>

      {/* 中列：个人默认 + 指定 Agent 独立指令编辑 + 版本比较/复制/重置 + 连接级增补 */}
      <section className="space-y-4 rounded-xl border border-hairline bg-canvas/70 p-4 lg:col-span-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AgentIcon agent={selectedAgent} label={agentLabel} size={18} />
            <div>
              <h3 className="text-sm font-semibold text-l1">
                {agentLabel} 独立指令
              </h3>
              <p className="text-micro text-l3">
                仅保存在 Mesa 自有指令库，不改写 {agentLabel} 原生配置目录，也不影响其他九家 Agent
              </p>
            </div>
          </div>
          {hasUnsavedDraft && (
            <span
              data-unsaved-draft-badge="1"
              className="rounded-full bg-warn/80 px-2 py-0.5 text-micro text-warn-text"
            >
              未保存草稿（仅本地预览，尚未生效）
            </span>
          )}
        </div>

        <label className="block space-y-1 text-xs">
          <span className="font-medium text-l2">
            个人默认指令（所有勾选继承的 Agent 共用）
          </span>
          <textarea
            rows={2}
            aria-label="个人默认指令"
            data-personal-instruction-input="1"
            disabled={loading || saving}
            value={personalDraft}
            onChange={(e) => setPersonalDraft(e.target.value)}
            placeholder="例如：回答优先用中文，保留关键英文学术术语与单位"
            className={`${surfaceFieldClass} w-full resize-y px-2.5 py-1.5 text-xs leading-5 text-l1`}
          />
        </label>

        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-medium text-l1">{agentLabel} 专属指令</span>
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-micro text-l2">
              <input
                type="checkbox"
                data-inherit-personal-toggle="1"
                checked={inheritPersonal}
                onChange={(e) => setInheritPersonal(e.target.checked)}
                className="accent-cta"
              />
              <span>继承个人默认</span>
            </label>
          </div>
          <textarea
            rows={5}
            aria-label={`${agentLabel} 专属指令`}
            data-agent-instruction-input="1"
            disabled={loading || saving}
            value={agentDraft}
            onChange={(e) => setAgentDraft(e.target.value)}
            placeholder={`例如：在 ${agentLabel} 中修改代码或脚本前先说明涉及哪些文件，完成后列出执行过的验证命令`}
            className={`${surfaceFieldClass} w-full resize-y px-2.5 py-2 text-xs leading-5 text-l1`}
          />
        </div>

        <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-hairline bg-inset/45 p-2.5 text-xs">
          <input
            type="checkbox"
            data-strict-system-toggle="1"
            checked={requireSystemLevel}
            onChange={(e) => setRequireSystemLevel(e.target.checked)}
            className="mt-0.5 accent-cta"
          />
          <span className="space-y-0.5">
            <span className="block font-medium text-l1">
              严格要求系统级投递（通道不支持时阻止误发）
            </span>
            <span className="block text-micro leading-4 text-l3">
              开启后，若当前连接与通道只能「随首条消息附带」「由 CLI 管理」或「尚未验证」，Mesa 将直接阻断启动与发送，绝不静默降级为用户首句。
            </span>
          </span>
        </label>

        {privilegeWarnings.length > 0 && (
          <InlineNotice tone="warn">
            <span className="inline-flex items-center gap-1 font-medium">
              <ShieldAlert size={13} aria-hidden="true" />
              指令编辑不能提权：
            </span>{" "}
            检测到「{privilegeWarnings.join("、")}」表述。运行时的账号、目录读写范围、审批档位与联网能力仅由执行层权限控制，写入提示词不会扩大真实授权。
          </InlineNotice>
        )}

        {/* 指定连接级增补 / 停用 */}
        {agentProfiles.length > 0 && (
          <div className="space-y-2 rounded-lg border border-hairline bg-inset/30 p-2.5 text-xs">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="space-y-0.5">
                <span className="block text-micro text-l3">针对指定连接</span>
                <select
                  data-instruction-profile-select="1"
                  value={selectedProfileId}
                  onChange={(e) => setSelectedProfileId(e.target.value)}
                  className="h-7 w-full rounded-md border border-field bg-canvas px-2 text-xs text-l1"
                >
                  {agentProfiles.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="space-y-0.5">
                <span className="block text-micro text-l3">连接级策略</span>
                <select
                  data-connection-instruction-mode="1"
                  value={connMode}
                  onChange={(e) =>
                    setConnMode(e.target.value as ConnectionInstructionMode)
                  }
                  className="h-7 w-full rounded-md border border-field bg-canvas px-2 text-xs text-l1"
                >
                  <option value="inherit">仅继承上级指令</option>
                  <option value="append">继承并追加本连接说明</option>
                  <option value="disable">停用本连接的所有 Mesa 指令</option>
                </select>
              </label>
            </div>
            {connMode === "append" && (
              <textarea
                rows={2}
                data-connection-instruction-input="1"
                value={connDraft}
                onChange={(e) => setConnDraft(e.target.value)}
                placeholder="例如：公司网关仅使用已许可的公开术语表，不上传受控附录"
                className={`${surfaceFieldClass} w-full resize-y px-2 py-1.5 text-xs text-l1`}
              />
            )}
          </div>
        )}

        {/* 版本保存、复制为新版本、重置上一版本与历史对照 */}
        <div className="space-y-2.5 border-t border-hairline pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              data-version-label-input="1"
              value={versionLabelDraft}
              onChange={(e) => setVersionLabelDraft(e.target.value)}
              placeholder="版本备注（可选，如：综述严审版）"
              className="h-8 min-w-0 flex-1 rounded-lg border border-field bg-canvas px-2.5 text-xs text-l1"
            />
            <button
              type="button"
              data-save-instruction-btn="1"
              disabled={saving}
              onClick={() => void handleSaveAll()}
              className={`${primaryActionClass} gap-1`}
            >
              <Save size={13} aria-hidden="true" />
              <span>{saving ? "保存中…" : "保存版本"}</span>
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <button
              type="button"
              data-fork-version-btn="1"
              disabled={saving}
              onClick={() => void handleForkVersion()}
              className={`${secondaryActionClass} gap-1`}
            >
              <CopyPlus size={12.5} aria-hidden="true" />
              <span>复制为新版本</span>
            </button>
            <button
              type="button"
              data-reset-prev-btn="1"
              disabled={saving || currentRecord.versions.length < 2}
              onClick={() => void handleResetPrev()}
              className={`${quietActionClass} gap-1`}
            >
              <RotateCcw size={12.5} aria-hidden="true" />
              <span>重置到上一个版本</span>
            </button>
            {currentRecord.versions.length > 0 && (
              <select
                aria-label="选择对比版本"
                data-compare-version-select="1"
                value={compareVersionId}
                onChange={(e) => setCompareVersionId(e.target.value)}
                className="ml-auto h-7 rounded-md border border-field bg-canvas px-2 text-micro text-l2"
              >
                {currentRecord.versions.map((v) => (
                  <option key={v.id} value={v.id}>
                    对比：{v.label}
                  </option>
                ))}
              </select>
            )}
          </div>

          {compareVersion && (
            <div
              data-version-diff-box="1"
              className="max-h-36 overflow-y-auto rounded-lg border border-hairline bg-inset/45 p-2 font-mono text-micro leading-5"
            >
              {diffLines.length === 0 ? (
                <p className="text-l4">当前草稿与「{compareVersion.label}」内容一致</p>
              ) : (
                diffLines.map((line, idx) => (
                  <div
                    key={idx}
                    className={
                      line.kind === "add"
                        ? "bg-ok/25 px-1 text-ok-text"
                        : line.kind === "del"
                          ? "bg-err/20 px-1 text-err-text line-through"
                          : "px-1 text-l3"
                    }
                  >
                    {line.kind === "add" ? "+ " : line.kind === "del" ? "- " : "  "}
                    {line.text || " "}
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </section>

      {/* 右列：零费用本地组合预览、四类通道表现核对与明确标出计费的「用示例试跑」 */}
      <section className="space-y-3.5 rounded-xl border border-hairline bg-canvas/70 p-4 lg:col-span-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-l1">
            <Eye size={15} className="text-cta" aria-hidden="true" />
            <span>本地组合预览</span>
          </div>
          <span className="rounded-full bg-inset px-2 py-0.5 text-micro text-l3">
            本地组装 · 0 费用
          </span>
        </div>

        <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
          <label className="space-y-0.5">
            <span className="block text-micro text-l3">预览运行路径</span>
            <select
              data-preview-path-select="1"
              value={selectedPathKind}
              onChange={(e) =>
                setSelectedPathKind(e.target.value as InstructionPathKind)
              }
              className="h-7 w-full rounded-md border border-field bg-canvas px-2 text-xs text-l1"
            >
              {INSTRUCTION_PATH_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-0.5">
            <span className="block text-micro text-l3">预览目标项目</span>
            <select
              data-preview-project-select="1"
              value={selectedProjectPath}
              onChange={(e) => setSelectedProjectPath(e.target.value)}
              className="h-7 w-full rounded-md border border-field bg-canvas px-2 text-xs text-l1"
            >
              <option value="">无项目（随手聊）</option>
              {projects.map((proj) => (
                <option key={proj.path} value={proj.path}>
                  {proj.name}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-0.5">
            <span className="block text-micro text-l3">预览角色职责</span>
            <select
              data-preview-role-select="1"
              value={selectedRoleId}
              onChange={(e) => setSelectedRoleId(e.target.value)}
              className="h-7 w-full rounded-md border border-field bg-canvas px-2 text-xs text-l1"
            >
              <option value="">不挂角色（常规对话）</option>
              {roleOptions.map((role) => (
                <option key={role.id} value={role.id}>
                  {role.name}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-0.5">
            <span className="block text-micro text-l3">对照第二项目（同角色差异）</span>
            <select
              data-compare-project-select="1"
              value={compareProjectPath}
              onChange={(e) => setCompareProjectPath(e.target.value)}
              className="h-7 w-full rounded-md border border-field bg-canvas px-2 text-xs text-l1"
            >
              <option value="">不对照其他项目</option>
              {projects
                .filter((p) => p.path !== selectedProjectPath)
                .map((proj) => (
                  <option key={proj.path} value={proj.path}>
                    {proj.name}
                  </option>
                ))}
            </select>
          </label>
        </div>

        {/* 当前选定路径真实落点与三层可观测说明 */}
        <div
          data-delivery-report="1"
          className="space-y-1.5 rounded-lg border border-hairline bg-inset/45 p-3 text-micro leading-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="font-medium text-l2">本次通道实际表现</span>
            <span
              data-delivery-mode-badge={preview.delivery.mode}
              className={`rounded-full px-2 py-0.5 font-medium ${modeBadgeClass(preview.delivery.mode)}`}
            >
              {preview.delivery.modeLabel}
            </span>
          </div>
          <p className="text-l3">
            <strong className="text-l2">Mesa 送出层：</strong>
            {preview.delivery.mesaSentLayer}
          </p>
          <p className="text-l3">
            <strong className="text-l2">协议接收形态：</strong>
            {preview.delivery.wireAcceptedAs}
          </p>
          <p className="text-l3">
            <strong className="text-l2">CLI 目录规则：</strong>
            {preview.delivery.cliManagedFiles.join("、")}（由 CLI 自行读取管理）
          </p>
          {preview.delivery.requiresTerminalNotice && (
            <p className="text-warn-text">{preview.delivery.requiresTerminalNotice}</p>
          )}
          <p className="text-l4">{preview.delivery.complianceNote}</p>
        </div>

        {preview.delivery.strictBlocked && (
          <div
            role="alert"
            data-strict-block-alert="1"
            className="flex items-start gap-2 rounded-lg border border-err-bd/60 bg-err-bg/35 p-2.5 text-micro leading-5 text-err-text"
          >
            <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>{preview.delivery.strictBlockReason}</span>
          </div>
        )}

        {/* 四类路径对照微表 */}
        <div className="space-y-1">
          <p className="text-micro font-medium text-l3">
            {agentLabel} 四类路径落点一览
          </p>
          <div className="divide-y divide-hairline rounded-lg border border-hairline text-micro">
            {fourPathMatrix.map((row) => (
              <div
                key={row.id}
                data-matrix-path={row.id}
                className="flex items-center justify-between gap-2 px-2.5 py-1.5"
              >
                <span className="truncate text-l2">{row.label}</span>
                <span
                  className={`shrink-0 rounded-full px-2 py-px ${modeBadgeClass(row.report.mode)}`}
                >
                  {row.report.modeLabel}
                </span>
              </div>
            ))}
          </div>
        </div>

        {/* 七层叠加、偏好优先级、越权核查与双项目同角色差异预览（R14 · V14A / V14B） */}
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

        {/* 最终分段合并文本预览 */}
        <div className="space-y-1">
          <p className="text-micro font-medium text-l3">
            合并文本预览（个人 → Agent → 连接 → 项目）
          </p>
          <pre
            data-combined-preview-text="1"
            className="max-h-44 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-hairline bg-inset/50 p-2.5 font-mono text-micro leading-5 text-l2"
          >
            {preview.combinedText || "（当前未配置任何 Mesa 指令文本）"}
          </pre>
        </div>

        {/* 用示例试跑：明确标出连接、模型与计费方式，仅用户主动发起 */}
        <div className="space-y-2 border-t border-hairline pt-3 text-micro">
          {selectedProfile && trialMeta ? (
            <>
              <div className="rounded-lg bg-inset/45 px-2.5 py-2 leading-5 text-l3">
                <div>
                  试跑连接：<strong className="text-l1">{selectedProfile.name}</strong>（
                  {trialMeta.model}）
                </div>
                <div>计费说明：{trialMeta.billing}</div>
              </div>
              <button
                type="button"
                data-run-sample-trial="1"
                disabled={preview.delivery.strictBlocked}
                onClick={handleRunTrial}
                className={`${secondaryActionClass} w-full justify-center gap-1.5`}
              >
                <Play size={12.5} aria-hidden="true" />
                <span>用示例试跑（打开新会话并发送）</span>
              </button>
            </>
          ) : (
            <p className="text-l4">
              当前 Agent 尚未配置可对话连接；本地预览仍可正常编辑和保存版本，添加连接后可用示例试跑。
            </p>
          )}
        </div>
      </section>
    </div>
  );
}
