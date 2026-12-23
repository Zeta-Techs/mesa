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
  type InstructionDeliveryMode,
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

/** 落点的白话说明，写在「实际发出去的内容」标题下 */
const DELIVERY_PLAIN: Record<InstructionDeliveryMode, string> = {
  system_append: "作为系统指令发送。",
  first_message: "附在第一句话前面，只发一次。",
  cli_managed: "Mesa 不附带内容，由 CLI 自己读项目里的规则文件。",
  unverified: "还不能确认这个版本收不收得到。",
};

function FoldSection({
  title,
  count,
  open,
  onToggle,
  mark,
  children,
}: {
  title: string;
  count?: string;
  open: boolean;
  onToggle: () => void;
  mark: string;
  children: ReactNode;
}) {
  return (
    <section className="mt-4">
      <button
        type="button"
        data-instruction-fold={mark}
        aria-expanded={open}
        onClick={onToggle}
        className="flex h-8 items-center gap-1 rounded-md pr-2 text-sm font-medium text-l1 hover:bg-hover"
      >
        <FoldMark open={open} />
        <span>{title}</span>
        {count && <span className="ml-1 text-xs font-normal text-l3">{count}</span>}
      </button>
      <Collapse open={open}>
        <div className="ccode-well mt-2 rounded-xl border border-hairline px-4 py-3">{children}</div>
      </Collapse>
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

  // 编辑草稿状态（仅在点击保存/复制版本/重置时落盘，草稿绝不当作已生效系统字段）
  const [personalDraft, setPersonalDraft] = useState("");
  const [agentDraft, setAgentDraft] = useState("");
  // 切到别家时留住没保存的正文，切回来接着写
  const [heldDrafts, setHeldDrafts] = useState<Record<string, string>>({});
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
    setAgentDraft(heldDrafts[selectedAgent] ?? currentRecord.body ?? "");
    setHeldDrafts(({ [selectedAgent]: _restored, ...rest }) => rest);
    setInheritPersonal(currentRecord.inheritPersonal !== false);
    setRequireSystemLevel(Boolean(currentRecord.requireSystemLevel));
    setVersionLabelDraft("");
    const prevVer =
      currentRecord.versions.length >= 2
        ? currentRecord.versions[currentRecord.versions.length - 2]!.id
        : (currentRecord.versions[0]?.id ?? "");
    setCompareVersionId(prevVer);
  }, [selectedAgent, currentRecord]);

  function chooseAgent(id: string) {
    if (id === selectedAgent) return;
    if (agentDraft !== (currentRecord.body ?? "")) {
      setHeldDrafts((prev) => ({ ...prev, [selectedAgent]: agentDraft }));
    }
    setSelectedAgent(id);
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
          hasBrokenProfile || strictConflict || (!installed && ownProfiles.length > 0)
            ? "需处理"
            : heldDrafts[id] !== undefined
              ? "未保存"
              : !installed
                ? "未安装"
                : rec?.body?.trim()
                  ? "已写"
                  : "",
      };
    });
  }, [agents, profiles, storeDto.agents, heldDrafts]);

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
          ? `（发送时再附上项目「${selectedProject.name}」的规则与长期知识）`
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

  const savedConnection = storeDto.connections[selectedProfileId];
  const hasUnsavedDraft =
    personalDraft !== (storeDto.personalDefault ?? "") ||
    agentDraft !== (currentRecord.body ?? "") ||
    inheritPersonal !== (currentRecord.inheritPersonal !== false) ||
    requireSystemLevel !== Boolean(currentRecord.requireSystemLevel) ||
    connMode !== (savedConnection?.mode ?? "inherit") ||
    connDraft !== (savedConnection?.body ?? "");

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
      toast(preview.delivery.strictBlockReason ?? "「只按系统级发送」开着，当前连接做不到", "error");
      return;
    }
    if (hasUnsavedDraft) {
      toast("有改动没保存，先点「保存版本」再试跑", "warning");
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

  const sceneLabel =
    INSTRUCTION_PATH_OPTIONS.find((o) => o.id === selectedPathKind)?.label ?? "";

  return (
    <div data-agent-instruction-editor="1" className="max-w-3xl">
      <div data-instruction-agent-select="1" className="mb-6 flex items-center gap-3">
        <span className="text-sm text-l2">写给</span>
        <MenuSelect
          aria-label="选择 Agent"
          className="w-56"
          value={selectedAgent}
          onChange={chooseAgent}
          options={navItems.map((item) => ({
            value: item.id,
            label: item.note ? `${item.label} · ${item.note}` : item.label,
            short: item.label,
            icon: <AgentIcon agent={item.id} label={item.label} size={15} />,
          }))}
        />
      </div>

      <Card
        title={`只给 ${agentLabel}`}
        hint={`存在 Mesa 里，不改 ${agentLabel} 自己的配置文件。`}
        action={
          hasUnsavedDraft ? (
            <span data-unsaved-draft-badge="1" className="pt-0.5 text-xs text-warn-text">
              有改动未保存
            </span>
          ) : null
        }
      >
        <textarea
          rows={5}
          aria-label={`${agentLabel} 专属指令`}
          data-agent-instruction-input="1"
          disabled={loading || saving}
          value={agentDraft}
          onChange={(e) => setAgentDraft(e.target.value)}
          placeholder="例如：修改代码或脚本前先说明涉及哪些文件，完成后列出执行过的验证命令"
          className={`${surfaceFieldClass} my-2.5 block resize-y leading-6 text-l1`}
        />
        {privilegeWarnings.length > 0 && (
          <InlineNotice tone="warn" className="pb-2.5">
            写了「{privilegeWarnings.join("、")}」，但指令改不了权限。账号、可写目录、审批和联网仍按对话里选的权限执行。
          </InlineNotice>
        )}
        <div className="divide-y divide-hairline border-t border-hairline">
          <Row label="带上共用指令" hint="把下面「所有 Agent 共用」那段也发给它。">
            <span data-inherit-personal-toggle="1" className="inline-flex">
              <Toggle checked={inheritPersonal} onChange={setInheritPersonal} label="带上共用指令" />
            </span>
          </Row>
          <Row label="只按系统级发送" hint="当前连接做不到时直接拦下，不会退成附在第一句话前面。">
            <span data-strict-system-toggle="1" className="inline-flex">
              <Toggle
                checked={requireSystemLevel}
                onChange={setRequireSystemLevel}
                label="只按系统级发送"
              />
            </span>
          </Row>
          {agentProfiles.length > 0 && (
            <Row
              label="按连接单独设置"
              hint="某个连接要多说几句，或者不带指令时用。"
              extra={
                connMode === "append" ? (
                  <textarea
                    rows={2}
                    aria-label="这个连接的补充说明"
                    data-connection-instruction-input="1"
                    value={connDraft}
                    onChange={(e) => setConnDraft(e.target.value)}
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
                value={connMode}
                onChange={(v) => setConnMode(v as ConnectionInstructionMode)}
                options={[
                  { value: "inherit", label: "照上面发送" },
                  { value: "append", label: "再加一段" },
                  { value: "disable", label: "不带指令" },
                ]}
              />
            </Row>
          )}
        </div>
      </Card>

      <Card title="所有 Agent 共用" hint="开着「带上共用指令」的 Agent 都会收到这段。">
        <textarea
          rows={2}
          aria-label="个人默认指令"
          data-personal-instruction-input="1"
          disabled={loading || saving}
          value={personalDraft}
          onChange={(e) => setPersonalDraft(e.target.value)}
          placeholder="例如：回答优先用中文，保留关键英文学术术语与单位"
          className={`${surfaceFieldClass} my-2.5 block resize-y leading-6 text-l1`}
        />
      </Card>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <input
          type="text"
          aria-label="版本备注"
          data-version-label-input="1"
          value={versionLabelDraft}
          onChange={(e) => setVersionLabelDraft(e.target.value)}
          placeholder="版本备注（可不填）"
          className={`${surfaceFieldClass} h-8 min-w-40 flex-1 text-xs text-l1`}
        />
        <button
          type="button"
          data-save-instruction-btn="1"
          disabled={saving}
          onClick={() => void handleSaveAll()}
          className={primaryActionClass}
        >
          {saving ? "保存中…" : "保存版本"}
        </button>
      </div>

      {currentRecord.versions.length > 0 && (
        <FoldSection
          title="历史版本"
          count={`${currentRecord.versions.length} 个`}
          open={versionsOpen}
          onToggle={() => setVersionsOpen((v) => !v)}
          mark="versions"
        >
          <div className="flex flex-wrap items-center gap-2">
            <MenuSelect
              aria-label="选择对比版本"
              className="w-56"
              value={compareVersionId}
              onChange={setCompareVersionId}
              options={currentRecord.versions.map((v) => ({
                value: v.id,
                label: `和「${v.label}」比较`,
              }))}
            />
            <span className="flex-1" />
            <button
              type="button"
              data-fork-version-btn="1"
              disabled={saving}
              onClick={() => void handleForkVersion()}
              className={secondaryActionClass}
            >
              复制为新版本
            </button>
            <button
              type="button"
              data-reset-prev-btn="1"
              disabled={saving || currentRecord.versions.length < 2}
              onClick={() => void handleResetPrev()}
              className={secondaryActionClass}
            >
              重置到上一个版本
            </button>
          </div>
          {compareVersion && (
            <div
              data-version-diff-box="1"
              className="mt-2.5 max-h-48 overflow-y-auto font-mono text-xs leading-6"
            >
              {diffLines.every((l) => l.kind === "same") ? (
                <p className="font-sans text-l3">和「{compareVersion.label}」内容一致</p>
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
        </FoldSection>
      )}

      <Card
        title="实际发出去的内容"
        hint={`${sceneLabel}${selectedProject ? ` · ${selectedProject.name}` : ""}：${DELIVERY_PLAIN[preview.delivery.mode]}`}
        action={
          <span
            data-delivery-mode-badge={preview.delivery.mode}
            className={`rounded-full px-2 py-0.5 text-micro font-medium ${modeBadgeClass(preview.delivery.mode)}`}
          >
            {preview.delivery.modeLabel}
          </span>
        }
      >
        {preview.delivery.strictBlocked && (
          <div data-strict-block-alert="1" className="border-b border-hairline py-2.5">
            <InlineNotice>
              「只按系统级发送」开着，但这里只能{preview.delivery.modeLabel}，发送时会被拦下。可以关掉它，或换一个支持系统级的连接。
            </InlineNotice>
          </div>
        )}
        <pre
          data-combined-preview-text="1"
          className={`max-h-56 overflow-y-auto whitespace-pre-wrap break-words py-2.5 font-sans text-sm leading-6 ${
            preview.combinedText ? "text-l2" : "text-l4"
          }`}
        >
          {preview.combinedText || "还没写指令，发送时不附带任何内容。"}
        </pre>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-hairline py-2.5">
          {selectedProfile && trialMeta ? (
            <>
              <p className="min-w-0 flex-1 text-xs leading-5 text-l3">
                {selectedProfile.name} · {trialMeta.model} · {trialMeta.billing}
              </p>
              <button
                type="button"
                data-run-sample-trial="1"
                disabled={preview.delivery.strictBlocked}
                onClick={handleRunTrial}
                title="打开一个新对话，发送一条示例问题"
                className={secondaryActionClass}
              >
                <Play size={12.5} aria-hidden="true" />
                用示例试跑
              </button>
            </>
          ) : (
            <p className="text-xs leading-5 text-l3">
              {agentLabel} 还没有能对话的连接，添加后可以在这里试跑。
            </p>
          )}
        </div>
      </Card>

      <FoldSection
        title="按场景核对"
        open={checkOpen}
        onToggle={() => setCheckOpen((v) => !v)}
        mark="check"
      >
        <div className="space-y-4">
          <div className="-mx-2 text-xs" role="group" aria-label="选择场景">
            {fourPathMatrix.map((row) => (
              <button
                key={row.id}
                type="button"
                data-matrix-path={row.id}
                aria-pressed={selectedPathKind === row.id}
                onClick={() => setSelectedPathKind(row.id)}
                className={`flex h-8 w-full items-center justify-between gap-3 rounded-md px-2 text-left transition-colors ${
                  selectedPathKind === row.id
                    ? "bg-seg-sel font-medium text-l1"
                    : "text-l2 hover:bg-hover hover:text-l1"
                }`}
              >
                <span className="truncate">{row.label}</span>
                <span className="shrink-0 font-normal text-l3">{row.report.modeLabel}</span>
              </button>
            ))}
          </div>

          <div className="grid grid-cols-[repeat(auto-fit,minmax(11rem,1fr))] gap-3 text-xs">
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
            <div className="space-y-1">
              <p className="text-l3">对照另一个项目</p>
              <MenuSelect
                aria-label="对照第二项目"
                disabled={!selectedProject || !selectedRole}
                title={!selectedProject || !selectedRole ? "先选项目和角色" : undefined}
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
          </div>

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

          <div data-delivery-report="1" className="space-y-0.5 border-t border-hairline pt-3 text-xs leading-5 text-l3">
            <p>发送方式：{preview.delivery.mesaSentLayer}</p>
            <p>接收方式：{preview.delivery.wireAcceptedAs}</p>
            <p>{agentLabel} 自己还会读：{preview.delivery.cliManagedFiles.join("、")}</p>
            {preview.delivery.requiresTerminalNotice && (
              <p className="text-warn-text">{preview.delivery.requiresTerminalNotice}</p>
            )}
            <p className="text-l4">{preview.delivery.complianceNote}</p>
          </div>
        </div>
      </FoldSection>
    </div>
  );
}
