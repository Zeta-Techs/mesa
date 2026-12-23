import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Archive,
  Bot,
  Clock3,
  FileText,
  GitBranch,
  History,
  Layers,
  MessageSquare,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import { useAppStore, type ProjectSettingsTab } from "../store";
import { toast } from "../toast";
import { pathKey, samePath } from "../path-utils";
import { IS_WINDOWS } from "../hotkeys";
import { normalizeWorkMode, type WorkMode } from "../work-mode";
import { TEAM_CHOICE_LABEL, type TeamChoice } from "../project-kind";
import { openProjectMain } from "../quick-chat-launch";
import type {
  ProjectConfigDto,
  ProjectConfigReadDto,
  ProjectDto,
  ProjectStepDto,
  WorkspaceDto,
} from "../types";
import { Modal } from "./Modal";
import { primaryActionClass, secondaryActionClass } from "./PageFrame";
import {
  SettingsBasicSection,
  SettingsRecordsAndManageSection,
  SettingsRulesSection,
  teamOfKind,
} from "./ProjectSettingsDrawer";
import ProjectAutoCollabPanel, { useProjectAutoCollab } from "./ProjectAutoCollabPanel";

const ProjectAgentsView = lazy(() => import("./ProjectAgentsView"));
const ProjectSchedulesView = lazy(() => import("./ProjectSchedulesView"));
const PipelineEditor = lazy(() => import("./PipelineEditor"));
const HistoryOverlay = lazy(() => import("./HistoryOverlay"));
const TemplatePickModal = lazy(() => import("./TemplatePickModal"));

interface ProjectNavItem {
  id: ProjectSettingsTab;
  label: string;
  description: string;
  icon: typeof SlidersHorizontal;
}

const BASE_NAV: readonly ProjectNavItem[] = [
  {
    id: "general",
    label: "基本信息",
    description: "项目名称、主题简介、本地路径与项目类型",
    icon: SlidersHorizontal,
  },
  {
    id: "rules",
    label: "AI 规则与记忆",
    description: "项目规则、长期知识、对话背景附带与自动协作",
    icon: FileText,
  },
  {
    id: "agents",
    label: "任务偏好",
    description: "项目默认 Agent、主对话与各任务模型偏好、审稿专家",
    icon: Bot,
  },
  {
    id: "schedules",
    label: "定时任务",
    description: "文献雷达与项目级周期巡检任务",
    icon: Clock3,
  },
  {
    id: "flow",
    label: "高级流程",
    description: "研究步骤模板、交付合同、保存历史与工作副本管理",
    icon: GitBranch,
  },
  {
    id: "manage",
    label: "记录与管理",
    description: "验收与核验记录、路径重定位、移出与清理",
    icon: Archive,
  },
];

/**
 * 统一悬浮项目设置大窗（2026-12-21 彻底替代整页 WorkspacesPage）：
 * - 与全局设置大窗共用同一套居中悬浮壳面（左轻灰导航 + 右纯白内容区 + 独立右上 × + Esc 秒回当前对话）；
 * - 科研/团项目与普通项目统一收口到同一弹窗内，直接承接「基本信息 / AI 规则与记忆 / 任务偏好 / 定时任务 / 高级流程 / 记录与管理」；
 * - 流程编辑器（PipelineEditor）、保存历史（HistoryOverlay）与模板选择（TemplatePickModal）就地叠开，全程不跳转旧项目页。
 */
export default function ProjectSettingsHost() {
  const req = useAppStore((s) => s.projectSettingsReq);
  const projectsVersion = useAppStore((s) => s.projectsVersion);
  const kinds = useAppStore((s) => s.projectKinds);
  const [project, setProject] = useState<ProjectDto | null>(null);
  const [open, setOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<ProjectSettingsTab>("general");
  const [liveName, setLiveName] = useState("");
  const [activeMode, setActiveMode] = useState<WorkMode>("research");
  const [team, setTeam] = useState<TeamChoice>("chat");

  // 高级流程区状态（仅在切到 flow 分区或打开编辑器/历史时按需读取，零多余后台轮询）
  const [cfg, setCfg] = useState<ProjectConfigDto | null>(null);
  const [cfgWarnings, setCfgWarnings] = useState<string[]>([]);
  const [cfgLoading, setCfgLoading] = useState(false);
  const cfgVersionRef = useRef<string | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceDto[]>([]);
  const [editorOpen, setEditorOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [pipelineSaving, setPipelineSaving] = useState(false);
  const [archivingId, setArchivingId] = useState<string | null>(null);

  const projectPath = project?.path ?? null;
  const kind = projectPath ? kinds[pathKey(projectPath, IS_WINDOWS)] : undefined;
  const chatFolder = kind === "chat" || team === "chat";
  const showFlowTab = !chatFolder && activeMode === "research";
  const collaboration = useProjectAutoCollab(open && activeTab === "rules" ? projectPath : null);

  const navItems = useMemo(
    () => BASE_NAV.filter((item) => item.id !== "flow" || showFlowTab),
    [showFlowTab],
  );

  const reloadFlowData = useCallback(async (targetPath: string) => {
    setCfgLoading(true);
    try {
      const [read, wsList] = await Promise.all([
        invoke<ProjectConfigReadDto>("read_project_config", { path: targetPath }),
        invoke<WorkspaceDto[] | null>("list_workspaces").catch(() => null),
      ]);
      cfgVersionRef.current = read.version ?? null;
      setCfg(read.config);
      setCfgWarnings(read.warnings ?? []);
      setWorkspaces(
        Array.isArray(wsList)
          ? wsList.filter((w) => w.status !== "archived" && samePath(w.repoPath, targetPath, IS_WINDOWS))
          : [],
      );
    } catch (reason) {
      toast(`读取研究流程失败：${String(reason)}`, "error");
    } finally {
      setCfgLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!req) return;
    let stale = false;
    invoke<ProjectDto[]>("list_projects")
      .then((list) => {
        if (stale) return;
        const hit = list.find((p) => samePath(p.path, req.path, IS_WINDOWS)) ?? null;
        if (!hit) {
          toast("没找到这个项目，它可能已从 Mesa 移除", "error");
          useAppStore.getState().setProjectSettingsReq(null);
          return;
        }
        const hitKind = useAppStore.getState().projectKinds[pathKey(hit.path, IS_WINDOWS)];
        const hitTeam = teamOfKind(hitKind, hit.workMode);
        const hitMode = normalizeWorkMode(hit.workMode);
        const canFlow = hitKind !== "chat" && hitTeam !== "chat" && hitMode === "research";
        const wanted = req.tab ?? "general";
        const nextTab: ProjectSettingsTab = wanted === "flow" && !canFlow ? "general" : wanted;
        setProject(hit);
        setLiveName(hit.name);
        setActiveMode(hitMode);
        setTeam(hitTeam);
        setActiveTab(nextTab);
        setEditorOpen(false);
        setHistoryOpen(false);
        setTemplateOpen(false);
        setOpen(true);
      })
      .catch((reason) => {
        if (!stale) toast(`打不开项目设置：${String(reason)}`, "error");
      });
    return () => {
      stale = true;
    };
  }, [req]);

  // 弹窗开着时项目被别处改了（换团、重命名）：同步最新元数据
  useEffect(() => {
    if (!open || !project) return;
    let stale = false;
    invoke<ProjectDto[]>("list_projects")
      .then((list) => {
        const hit = list.find((p) => samePath(p.path, project.path, IS_WINDOWS));
        if (!stale && hit) {
          setProject(hit);
          setLiveName(hit.name);
          const nextMode = normalizeWorkMode(hit.workMode);
          setActiveMode(nextMode);
          setTeam(teamOfKind(useAppStore.getState().projectKinds[pathKey(hit.path, IS_WINDOWS)], hit.workMode));
        }
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectsVersion, open]);

  // 侧栏的项目分类比上面那次刷新晚到：分类一变就重算类型，免得切成科研后整页仍按普通项目显示
  const projectWorkMode = project?.workMode;
  useEffect(() => {
    if (!open || !project) return;
    setTeam(teamOfKind(kind, projectWorkMode));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, kind, projectWorkMode]);

  // 切到「高级流程」分区时按需拉取步骤与工作区
  useEffect(() => {
    if (!open || !projectPath || activeTab !== "flow" || !showFlowTab) return;
    void reloadFlowData(projectPath);
  }, [open, projectPath, activeTab, showFlowTab, reloadFlowData]);

  // 若项目类型从科研切回普通项目且正停在 flow 分区，自动退回 general
  useEffect(() => {
    if (activeTab === "flow" && !showFlowTab) {
      setActiveTab("general");
    }
  }, [activeTab, showFlowTab]);

  const wsStepMap = useMemo(() => {
    const out: Record<string, string> = {};
    for (const s of cfg?.steps ?? []) {
      if (s.workspaceName) out[s.workspaceName] = s.name;
    }
    for (const w of workspaces) {
      if (!(w.name in out)) out[w.name] = w.name;
    }
    return out;
  }, [cfg?.steps, workspaces]);

  if (!project) return null;

  const close = () => {
    setEditorOpen(false);
    setHistoryOpen(false);
    setTemplateOpen(false);
    setOpen(false);
    useAppStore.getState().setProjectSettingsReq(null);
  };

  const onError = (message: string) => toast(message, "error");

  const handlePreviewFile = (relPath: string) => {
    close();
    useAppStore.getState().setFilePreviewReq({
      projectRoot: project.path,
      path: relPath,
      token: Date.now(),
    });
  };

  const savePipeline = async (steps: ProjectStepDto[], settings?: string[]) => {
    if (!cfg) return;
    setPipelineSaving(true);
    try {
      const next: ProjectConfigDto = {
        ...cfg,
        steps,
        ...(settings ? { settings } : {}),
      };
      const nextVersion = await invoke<string | undefined>("write_project_config", {
        path: project.path,
        config: next,
        expectedVersion: cfgVersionRef.current,
      });
      if (typeof nextVersion === "string" && nextVersion) cfgVersionRef.current = nextVersion;
      setEditorOpen(false);
      useAppStore.getState().bumpProjectsVersion();
      await reloadFlowData(project.path);
    } catch (reason) {
      const msg = String(reason);
      if (msg.includes("CONFIG_VERSION_CONFLICT")) {
        void reloadFlowData(project.path);
        onError("项目配置刚在别处被更新，已自动刷新最新版本号，请核对后再点保存（编辑器内的草稿未丢失）");
      } else {
        onError(msg);
      }
    } finally {
      setPipelineSaving(false);
    }
  };

  const openPipelineEditor = async () => {
    try {
      if (!cfg) await reloadFlowData(project.path);
      setEditorOpen(true);
    } catch (reason) {
      onError(String(reason));
    }
  };

  const archiveStepWorkspace = async (ws: WorkspaceDto) => {
    if (archivingId) return;
    setArchivingId(ws.id);
    try {
      await invoke("archive_workspace", { id: ws.id });
      toast(`已清理工作副本「${ws.name}」`, "info");
      await reloadFlowData(project.path);
    } catch (reason) {
      onError(`清理工作副本失败：${String(reason)}`);
    } finally {
      setArchivingId(null);
    }
  };

  const currentNav = navItems.find((n) => n.id === activeTab) ?? navItems[0];
  const steps = cfg?.steps ?? [];

  return (
    <>
      <Modal
        open={open && !editorOpen && !historyOpen && !templateOpen}
        onClose={close}
        title={`${liveName} · 项目设置`}
        bare
        panelClassName="ccode-settings-modal"
      >
        <div
          data-testid="project-settings-modal"
          className="flex h-full min-h-0 flex-col overflow-hidden sm:flex-row"
        >
          <aside className="ccode-settings-rail flex w-full shrink-0 flex-col border-b sm:w-[216px] sm:border-b-0 sm:border-r">
            <div className="shrink-0 px-3.5 pb-2.5 pt-4">
              <div className="flex items-center gap-2">
                <span
                  className="min-w-0 flex-1 truncate text-sm font-semibold text-l1"
                  title={project.path}
                >
                  {liveName}
                </span>
                <span className="shrink-0 rounded-full bg-l1/[0.06] px-2 py-0.5 text-micro text-l3">
                  {TEAM_CHOICE_LABEL[team]}
                </span>
              </div>
            </div>
            <nav
              aria-label="项目设置分区"
              className="ccode-rail-scroll min-h-0 flex-1 overflow-y-auto px-2 pb-4"
            >
              <ul className="flex flex-wrap gap-0.5 sm:flex-col">
                {navItems.map((nav) => {
                  const Icon = nav.icon;
                  const active = activeTab === nav.id;
                  return (
                    <li key={nav.id} className="min-w-0">
                      <button
                        type="button"
                        data-project-settings-nav={nav.id}
                        aria-current={active ? "page" : undefined}
                        onClick={() => setActiveTab(nav.id)}
                        className={`relative flex h-8 min-w-0 items-center gap-2.5 rounded-lg px-2.5 text-left text-sm transition-colors sm:w-full ${
                          active
                            ? "bg-l1/[0.075] font-medium text-l1"
                            : "text-l2 hover:bg-l1/[0.04] hover:text-l1"
                        }`}
                      >
                        <Icon
                          aria-hidden="true"
                          strokeWidth={1.5}
                          className={`h-[15px] w-[15px] shrink-0 ${active ? "text-l1" : "text-l3"}`}
                        />
                        <span className="min-w-0 truncate">{nav.label}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </nav>
          </aside>

          <div
            data-surface="canvas"
            className="ccode-settings-pane relative flex min-h-0 min-w-0 flex-1 flex-col"
          >
            <button
              type="button"
              onClick={close}
              aria-label="关闭项目设置"
              title="关闭项目设置（Esc）"
              className="absolute right-4 top-4 z-10 inline-flex size-7 items-center justify-center rounded-lg text-l3 transition-colors hover:bg-l1/[0.06] hover:text-l1"
            >
              <X size={16} strokeWidth={1.6} aria-hidden="true" />
            </button>
            <header className="shrink-0 px-10 pb-3 pt-7 pr-14">
              <div className="min-w-0">
                <h2 className="truncate text-xl font-semibold tracking-[-0.015em] text-l1">
                  {currentNav.label}
                </h2>
                <p className="mt-1 text-xs text-l3">{currentNav.description}</p>
              </div>
            </header>
            <div
              id="project-settings-content"
              role="region"
              aria-label={currentNav.label}
              className="ccode-rail-scroll min-h-0 min-w-0 flex-1 overflow-y-auto px-10 pb-8 pt-2"
            >
              <Suspense fallback={<div className="py-6 text-xs text-l4">正在加载…</div>}>
                {activeTab === "general" && (
                  <div className="space-y-5">
                    <SettingsBasicSection
                      hideTitle
                      projectPath={project.path}
                      projectName={liveName}
                      activeMode={activeMode}
                      team={team}
                      hideAdvancedFlowLink={showFlowTab}
                      onOpenAdvancedFlow={() => setActiveTab("flow")}
                      onNameSaved={(next) => {
                        setLiveName(next);
                        useAppStore.getState().bumpProjectsVersion();
                      }}
                      onTeamChanged={(next) => {
                        setTeam(next);
                        setActiveMode(normalizeWorkMode(next));
                        useAppStore.getState().bumpProjectsVersion();
                      }}
                      onPickResearchTeam={() => {
                        const st = useAppStore.getState();
                        st.setTeamTargetProject({ path: project.path, name: liveName });
                        st.setPage("workbench");
                        close();
                      }}
                      onError={onError}
                    />
                  </div>
                )}

                {activeTab === "rules" && (
                  <div className="space-y-5">
                    <SettingsRulesSection
                      hideTitle
                      projectPath={project.path}
                      projectName={liveName}
                      workMode={activeMode}
                      onPreviewFile={handlePreviewFile}
                      onError={onError}
                    />
                    <ProjectAutoCollabPanel
                      key={project.path}
                      projectRoot={project.path}
                      snapshot={collaboration}
                    />
                  </div>
                )}

                {activeTab === "agents" && (
                  <ProjectAgentsView
                    project={project}
                    onProjectChanged={(next) => {
                      setProject(next);
                      useAppStore.getState().bumpProjectsVersion();
                    }}
                    onError={onError}
                    chatOnly={chatFolder}
                  />
                )}

                {activeTab === "schedules" && (
                  <ProjectSchedulesView
                    hideTitle
                    project={project}
                    onError={onError}
                    chatOnly={chatFolder}
                  />
                )}

                {activeTab === "flow" && showFlowTab && (
                  <div className="space-y-5" data-testid="project-settings-flow-panel">
                    <section aria-label="流程操作">
                      <h3 className="mb-2 text-sm font-medium text-l1">流程与版本管理</h3>
                      <div className="ccode-well divide-y divide-hairline overflow-hidden rounded-xl border border-hairline px-4">
                        <div className="flex flex-wrap items-center justify-between gap-3 py-3.5">
                          <div className="min-w-0 flex-1">
                            <div className="text-sm font-medium text-l1">编辑研究流程</div>
                            <p className="mt-0.5 text-xs text-l3">
                              增删或重排研究步骤、调整交付合同、写作规范与核验脚本
                            </p>
                          </div>
                          <button
                            type="button"
                            data-testid="project-settings-open-pipeline-editor"
                            onClick={() => void openPipelineEditor()}
                            className={primaryActionClass}
                          >
                            <GitBranch size={13} aria-hidden="true" />
                            编辑流程…
                          </button>
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-3 py-3.5">
                          <div className="min-w-0 flex-1">
                            <div className="text-sm font-medium text-l1">套用或追加流程模板</div>
                            <p className="mt-0.5 text-xs text-l3">
                              从内置研究流程或我的任务一键追加标准步骤与全局设定
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => setTemplateOpen(true)}
                            className={secondaryActionClass}
                          >
                            <Sparkles size={13} aria-hidden="true" />
                            选择模板…
                          </button>
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-3 py-3.5">
                          <div className="min-w-0 flex-1">
                            <div className="text-sm font-medium text-l1">保存历史与主对话</div>
                            <p className="mt-0.5 text-xs text-l3">
                              查阅主仓提交时间线，或回到主对话原地推进日常研究步骤
                            </p>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <button
                              type="button"
                              onClick={() => setHistoryOpen(true)}
                              className={secondaryActionClass}
                            >
                              <History size={13} aria-hidden="true" />
                              保存历史
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                close();
                                void openProjectMain(project);
                              }}
                              className={secondaryActionClass}
                            >
                              <MessageSquare size={13} aria-hidden="true" />
                              打开主对话
                            </button>
                          </div>
                        </div>
                      </div>
                    </section>

                    <section aria-label="当前步骤清单">
                      <div className="mb-2 flex items-center justify-between">
                        <h3 className="text-sm font-medium text-l1">
                          当前研究步骤{steps.length > 0 ? `（${steps.length} 步）` : ""}
                        </h3>
                      </div>
                      <div className="ccode-well overflow-hidden rounded-xl border border-hairline px-4">
                        {cfgLoading && steps.length === 0 ? (
                          <div className="py-5 text-center text-xs text-l3">正在读取研究流程…</div>
                        ) : steps.length === 0 ? (
                          <div className="py-5 text-center text-xs text-l3">
                            尚未配置研究步骤，可点击上方「选择模板…」或「编辑流程…」开始定制。
                          </div>
                        ) : (
                          <ol className="divide-y divide-hairline">
                            {steps.map((step, idx) => (
                              <li
                                key={`${step.name}-${idx}`}
                                className="flex items-start justify-between gap-3 py-3"
                              >
                                <div className="flex min-w-0 items-start gap-2.5">
                                  <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-l1/[0.06] font-mono text-micro tabular-nums text-l3">
                                    {idx + 1}
                                  </span>
                                  <div className="min-w-0">
                                    <div className="truncate text-sm font-medium text-l1">
                                      {step.name}
                                    </div>
                                    {step.expectedArtifacts && step.expectedArtifacts.length > 0 && (
                                      <p className="mt-0.5 truncate text-xs text-l3">
                                        交付：{step.expectedArtifacts.join(" · ")}
                                      </p>
                                    )}
                                  </div>
                                </div>
                                {step.workspaceName && (
                                  <span className="shrink-0 rounded-md bg-l1/[0.05] px-1.5 py-0.5 font-mono text-micro text-l3">
                                    {step.workspaceName}
                                  </span>
                                )}
                              </li>
                            ))}
                          </ol>
                        )}
                      </div>
                    </section>

                    {workspaces.length > 0 && (
                      <section aria-label="步骤工作副本">
                        <h3 className="mb-2 text-sm font-medium text-l1">
                          活跃工作副本（{workspaces.length}）
                        </h3>
                        <div className="ccode-well divide-y divide-hairline overflow-hidden rounded-xl border border-hairline px-4">
                          {workspaces.map((ws) => (
                            <div
                              key={ws.id}
                              className="flex items-center justify-between gap-3 py-3"
                            >
                              <div className="flex min-w-0 items-center gap-2">
                                <Layers size={14} className="shrink-0 text-l3" aria-hidden="true" />
                                <div className="min-w-0">
                                  <div className="truncate text-sm font-medium text-l1">
                                    {wsStepMap[ws.name] ?? ws.name}
                                  </div>
                                  <div className="truncate font-mono text-micro text-l4">
                                    {ws.branch || ws.name}
                                  </div>
                                </div>
                              </div>
                              <button
                                type="button"
                                disabled={archivingId === ws.id}
                                onClick={() => void archiveStepWorkspace(ws)}
                                className={secondaryActionClass}
                              >
                                {archivingId === ws.id ? "清理中…" : "清理副本"}
                              </button>
                            </div>
                          ))}
                        </div>
                      </section>
                    )}
                  </div>
                )}

                {activeTab === "manage" && (
                  <div className="space-y-5">
                    <SettingsRecordsAndManageSection
                      hideTitle
                      projectPath={project.path}
                      projectName={liveName}
                      onClose={close}
                      onProjectChanged={() => useAppStore.getState().bumpProjectsVersion()}
                      onError={onError}
                    />
                  </div>
                )}
              </Suspense>
            </div>
          </div>
        </div>
      </Modal>

      {editorOpen && cfg && (
        <Suspense fallback={null}>
          <PipelineEditor
            projectName={liveName}
            projectPath={project.path}
            config={cfg}
            warnings={cfgWarnings}
            saving={pipelineSaving}
            taskBindings={project.taskBindings ?? null}
            onSave={(nextSteps, settings) => void savePipeline(nextSteps, settings)}
            onClose={() => setEditorOpen(false)}
            onConfigReload={(read) => {
              setCfg(read.config);
              setCfgWarnings(read.warnings ?? []);
            }}
          />
        </Suspense>
      )}

      {historyOpen && (
        <Suspense fallback={null}>
          <HistoryOverlay
            projectName={liveName}
            repoPath={project.path}
            wsSteps={wsStepMap}
            onClose={() => setHistoryOpen(false)}
          />
        </Suspense>
      )}

      {templateOpen && (
        <Suspense fallback={null}>
          <TemplatePickModal
            projectPath={project.path}
            projectName={liveName}
            onClose={() => setTemplateOpen(false)}
            onApplied={(_res, tplName) => {
              setTemplateOpen(false);
              toast(`已套用模板「${tplName}」`, "success");
              useAppStore.getState().bumpProjectsVersion();
              void reloadFlowData(project.path);
            }}
          />
        </Suspense>
      )}
    </>
  );
}
