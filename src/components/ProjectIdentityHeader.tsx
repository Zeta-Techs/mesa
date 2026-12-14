import {
  Copy,
  FolderMinus,
  History,
  PenLine,
  Plus,
  Settings2,
  TriangleAlert,
  Workflow,
} from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type Ref } from "react";
import { createPortal } from "react-dom";
import { toast } from "../toast";
import { invoke } from "@tauri-apps/api/core";
import ContextMenu from "./ContextMenu";
import { confirmDialog } from "./ConfirmDialog";
import { HoverTip, useHoverTip } from "./HoverTip";
import {
  compactFieldClass,
  inlineActionClass,
  useTitlebarPageSlots,
} from "./PageFrame";
import { abbrevHome, pathKey, samePath } from "../path-utils";
import { IS_MAC, IS_WINDOWS } from "../hotkeys";
import { normalizeWorkMode, WORK_MODE_LABEL, headerShowsTopic } from "../work-mode";
import type { ProjectConfigDto, ProjectConfigReadDto, ProjectDto } from "../types";

export type ProjectChromeAction =
  | "settings"
  | "editor"
  | "history"
  | "rename"
  | "topic";

/** 按项目路径缓存最近一次 project.toml 读结果，切回已看过的项目时首帧直接渲染正确主题，不带着上一个项目的主题抖动页头宽度 */
const projectConfigCache = new Map<string, ProjectConfigReadDto>();
function cacheProjectConfig(key: string, read: ProjectConfigReadDto) {
  projectConfigCache.set(key, read);
  if (projectConfigCache.size > 32) {
    const first = projectConfigCache.keys().next().value;
    if (first !== undefined) projectConfigCache.delete(first);
  }
}

export default function ProjectIdentityHeader({
  project,
  repoPath,
  repoName,
  homeDir,
  refreshToken,
  chromeReq,
  onRegisterProject,
  onRefresh,
  onError,
  onChromeAction,
  tabsSlotRef,
  bleed = false,
}: {
  project: ProjectDto | null;
  repoPath: string;
  repoName: string;
  homeDir: string;
  refreshToken: number;
  chromeReq?: { action: ProjectChromeAction; token: number } | null;
  onRegisterProject: (repoPath: string) => void;
  onRefresh: () => Promise<void>;
  onError: (message: string) => void;
  onChromeAction: (action: ProjectChromeAction) => void;
  /** 页签行挂进这一行的槽位（ProjectSurfaceTabs barHost）；传了就不再常驻路径，路径进标题悬停与 ⋯ 菜单 */
  tabsSlotRef?: Ref<HTMLDivElement>;
  /** 主区贴边铺满时（未走单层顶栏的回退态），页头自带左右留白与底边分隔线 */
  bleed?: boolean;
}) {
  const registered = project !== null;
  const displayName = project?.name ?? repoName;
  const workMode = normalizeWorkMode(project?.workMode);
  const [cfgState, setCfgState] = useState<{ path: string | null; read: ProjectConfigReadDto | null }>({
    path: null,
    read: null,
  });
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [editingTopic, setEditingTopic] = useState(false);
  const [topicDraft, setTopicDraft] = useState("");
  const [warnOpen, setWarnOpen] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const topicBtnRef = useRef<HTMLButtonElement>(null);
  const topicTip = useHoverTip(topicBtnRef);

  const projectPath = project?.path ?? null;
  const projectCacheKey = projectPath ? pathKey(projectPath, IS_WINDOWS) : "";
  const activeRead = projectPath
    ? cfgState.path && samePath(cfgState.path, projectPath, IS_WINDOWS)
      ? cfgState.read
      : (projectConfigCache.get(projectCacheKey) ?? null)
    : null;
  const cfg: ProjectConfigDto | null = activeRead?.config ?? null;
  const cfgWarnings: string[] = activeRead?.warnings ?? [];

  useEffect(() => {
    if (!projectPath) {
      setCfgState({ path: null, read: null });
      return;
    }
    let stale = false;
    invoke<ProjectConfigReadDto>("read_project_config", { path: projectPath })
      .then((read) => {
        if (stale) return;
        cacheProjectConfig(pathKey(projectPath, IS_WINDOWS), read);
        setCfgState({ path: projectPath, read });
      })
      .catch(() => {
        if (!stale) setCfgState({ path: projectPath, read: null });
      });
    return () => {
      stale = true;
    };
  }, [projectPath, refreshToken]);

  useEffect(() => {
    if (chromeReq?.action === "rename") {
      setNameDraft(project?.name ?? "");
      setRenaming(true);
    }
    if (chromeReq?.action === "topic") {
      setTopicDraft(cfg?.topic ?? "");
      setEditingTopic(true);
    }
  }, [chromeReq, cfg?.topic, project?.name]);

  const liteResearch =
    registered &&
    workMode === "research" &&
    !!cfg?.pipelineOptOut &&
    (cfg.steps?.length ?? 0) === 0;
  const showTopic = headerShowsTopic({
    registered,
    workMode: project?.workMode,
  });
  const showMenu = registered;
  const topicText = cfg?.topic?.trim() ?? "";
  // 课题主题与项目标题同名时不重复印第二遍（如「HER催化综述  科研  HER催化综述」），改为安静的补充说明入口
  const topicDuplicatesTitle = Boolean(topicText) && topicText === displayName.trim();

  async function submitRename(event: FormEvent) {
    event.preventDefault();
    if (!project) return;
    try {
      await invoke("register_project", {
        path: project.path,
        name: nameDraft.trim(),
      });
      setRenaming(false);
      await onRefresh();
    } catch (reason) {
      onError(String(reason));
    }
  }

  async function submitTopic(event: FormEvent) {
    event.preventDefault();
    if (!project || !cfg) return;
    const topic = topicDraft.trim();
    try {
      const nextCfg = { ...cfg, topic: topic || null };
      const nextVersion = await invoke<string | undefined>("write_project_config", {
        path: project.path,
        config: nextCfg,
        expectedVersion: cfgState.read?.version ?? null,
      });
      const nextRead: ProjectConfigReadDto = {
        config: nextCfg,
        warnings: cfgWarnings,
        version: typeof nextVersion === "string" ? nextVersion : cfgState.read?.version,
      };
      cacheProjectConfig(pathKey(project.path, IS_WINDOWS), nextRead);
      setCfgState({ path: project.path, read: nextRead });
      setEditingTopic(false);
    } catch (reason) {
      const msg = String(reason);
      if (msg.includes("CONFIG_VERSION_CONFLICT")) {
        void invoke<ProjectConfigReadDto>("read_project_config", { path: project.path })
          .then((fresh) => {
            cacheProjectConfig(pathKey(project.path, IS_WINDOWS), fresh);
            setCfgState({ path: project.path, read: fresh });
          })
          .catch(() => {});
        onError("项目配置刚在别处被更新，已刷新最新版本号，请再点一次保存（输入的课题内容已保留）");
      } else {
        onError(msg);
      }
    }
  }

  async function removeRegistration() {
    if (!project) return;
    if (
      !(await confirmDialog(
        `只移除「${project.name}」的项目注册，不删除磁盘目录；项目内工作区保留。继续？`,
      ))
    )
      return;
    try {
      await invoke("remove_project", { path: project.path });
      await onRefresh();
    } catch (reason) {
      onError(String(reason));
    }
  }

  const titlebarSlots = useTitlebarPageSlots();
  const portaled = Boolean(titlebarSlots.title && titlebarSlots.actions);
  const dragAttr = IS_MAC || IS_WINDOWS ? true : undefined;

  const identityLeft = (
    <>
      {renaming ? (
        <form onSubmit={submitRename} className="flex min-w-0 items-center gap-1">
          <input
            className={compactFieldClass}
            value={nameDraft}
            onChange={(event) => setNameDraft(event.target.value)}
            autoFocus
            required
          />
          <button type="submit" className={inlineActionClass}>
            确定
          </button>
          <button
            type="button"
            className={inlineActionClass}
            onClick={() => setRenaming(false)}
          >
            取消
          </button>
        </form>
      ) : (
        <h1
          data-tauri-drag-region={portaled ? dragAttr : undefined}
          className={
            portaled
              ? "max-w-[14rem] shrink-0 truncate text-sm font-semibold tracking-[-0.01em] text-l1"
              : "shrink-0 text-xl font-semibold tracking-tight text-l1"
          }
          title={tabsSlotRef ? abbrevHome(repoPath, homeDir, IS_WINDOWS) : undefined}
        >
          {displayName}
        </h1>
      )}
      {registered && (
        <span
          data-tauri-drag-region={portaled ? dragAttr : undefined}
          className="shrink-0 rounded-full bg-strip px-2 py-0.5 text-micro text-l2"
        >
          {WORK_MODE_LABEL[workMode]}
        </span>
      )}
      {showTopic &&
        (topicText && !topicDuplicatesTitle ? (
          <>
            <button
              ref={topicBtnRef}
              type="button"
              className={`min-w-0 truncate text-left text-l3 hover:text-l1 ${
                portaled
                  ? "hidden max-w-[10rem] text-xs xl:inline-block"
                  : tabsSlotRef
                    ? "max-w-[12rem] text-sm"
                    : "max-w-[16rem] text-sm"
              }`}
              onMouseEnter={topicTip.show}
              onMouseLeave={topicTip.hide}
              onFocus={topicTip.show}
              onBlur={topicTip.hide}
              onClick={() => {
                topicTip.hide();
                setTopicDraft(topicText);
                setEditingTopic(true);
              }}
            >
              {topicText}
            </button>
            <HoverTip tip={topicTip.tip} text={`${topicText}\n点击编辑课题主题`} />
          </>
        ) : topicDuplicatesTitle ? (
          <>
            <button
              ref={topicBtnRef}
              type="button"
              onMouseEnter={topicTip.show}
              onMouseLeave={topicTip.hide}
              onFocus={topicTip.show}
              onBlur={topicTip.hide}
              onClick={() => {
                topicTip.hide();
                setTopicDraft(topicText);
                setEditingTopic(true);
              }}
              aria-label="补充课题说明"
              className="inline-flex shrink-0 items-center gap-1 rounded-sm px-1.5 py-0.5 text-xs text-l4 transition-colors hover:bg-hover hover:text-l2"
            >
              <PenLine size={12} strokeWidth={1.8} aria-hidden="true" />
              {/* 与页签同一行时只留铅笔，说明在悬停里（2026-12-03 用户：项目群上方太占地方） */}
              {!tabsSlotRef && "补充课题说明"}
            </button>
            <HoverTip
              tip={topicTip.tip}
              text={`当前课题主题与项目名相同（${topicText}）\n点击补充一句更具体的说明，会写进每次开工的 TASK.md`}
            />
          </>
        ) : (
          <>
            <button
              ref={topicBtnRef}
              type="button"
              onMouseEnter={topicTip.show}
              onMouseLeave={topicTip.hide}
              onFocus={topicTip.show}
              onBlur={topicTip.hide}
              onClick={() => {
                topicTip.hide();
                setTopicDraft("");
                setEditingTopic(true);
              }}
              aria-label="写一句课题主题"
              className="inline-flex shrink-0 items-center gap-1 rounded-sm px-1.5 py-0.5 text-xs text-l4 transition-colors hover:bg-hover hover:text-l2"
            >
              <Plus size={12} strokeWidth={1.8} aria-hidden="true" />
              {!tabsSlotRef && "写一句课题主题"}
            </button>
            <HoverTip tip={topicTip.tip} text="课题主题会写进每次开工的 TASK.md" />
          </>
        ))}
      {!registered && (
        <span className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-inset px-1.5 py-0.5 text-xs text-l3">
          <span className="size-2 rounded-full bg-l4" />
          未添加
        </span>
      )}
      {cfgWarnings.length > 0 && (
        <span className="relative shrink-0">
          <button
            type="button"
            aria-expanded={warnOpen}
            title="查看全部校验提示"
            className="inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-xs tabular-nums text-warn-text hover:bg-hover"
            onClick={() => setWarnOpen((open) => !open)}
          >
            <TriangleAlert size={12} strokeWidth={1.8} aria-hidden="true" />
            <span>{cfgWarnings.length}</span>
          </button>
          {warnOpen && (
            <>
              <div
                className="fixed inset-0 z-40"
                onClick={() => setWarnOpen(false)}
              />
              <ul className="absolute left-0 z-50 mt-1 w-72 space-y-1.5 rounded-md border border-hairline p-2 ccode-float-surface">
                {cfgWarnings.map((warning, index) => (
                  <li key={index} className="break-words text-xs text-l2">
                    {warning}
                  </li>
                ))}
              </ul>
            </>
          )}
        </span>
      )}
      {tabsSlotRef && registered ? (
        <div
          ref={tabsSlotRef}
          data-tauri-drag-region={portaled ? dragAttr : undefined}
          className={`flex min-w-0 flex-1 items-center gap-2 text-xs ${portaled ? "h-full" : "min-w-fit"}`}
        />
      ) : (
        <span
          data-tauri-drag-region={portaled ? dragAttr : undefined}
          className="min-w-0 flex-1 truncate font-mono text-micro text-l4"
          title={repoPath}
        >
          {abbrevHome(repoPath, homeDir, IS_WINDOWS)}
        </span>
      )}
    </>
  );

  const actionsNode = (
    <>
      {!registered && (
        <button
          type="button"
          className={inlineActionClass}
          title="添加到 Mesa"
          onClick={() => onRegisterProject(repoPath)}
        >
          添加到 Mesa
        </button>
      )}
      {showMenu && (
        <>
          <button
            type="button"
            onClick={() => onChromeAction("settings")}
            title="项目设置"
            aria-label={`项目设置：${displayName}`}
            className="flex h-7 w-7 items-center justify-center rounded-sm text-l3 hover:bg-hover hover:text-l1"
          >
            <Settings2 size={14} strokeWidth={1.8} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              setMenu({ x: rect.right, y: rect.bottom + 4 });
            }}
            title="更多项目操作"
            aria-label={`项目操作：${displayName}`}
            className="flex h-7 w-7 items-center justify-center rounded-sm text-sm text-l3 hover:bg-hover hover:text-l1"
          >
            ⋯
          </button>
        </>
      )}
    </>
  );

  const topicForm = editingTopic && cfg && (
    <form
      onSubmit={submitTopic}
      className={`${portaled ? "mb-2.5" : "mt-1"} flex shrink-0 items-center gap-1`}
    >
      <input
        className={`${compactFieldClass} min-w-0 flex-1`}
        value={topicDraft}
        onChange={(event) => setTopicDraft(event.target.value)}
        placeholder="课题主题：开始步骤时写进任务书；留空清除"
        autoFocus
      />
      <button type="submit" className={inlineActionClass}>
        保存
      </button>
      <button
        type="button"
        className={inlineActionClass}
        onClick={() => setEditingTopic(false)}
      >
        取消
      </button>
    </form>
  );

  const contextMenu = menu && project && (
    <ContextMenu
      x={menu.x}
      y={menu.y}
      alignRight
      onClose={() => setMenu(null)}
      items={[
        ...(workMode === "research" && !liteResearch
          ? [
              {
                icon: Workflow,
                label: "编辑研究流程",
                disabled: !cfg,
                title: cfg
                  ? "编辑步骤名称、简报、预期产物和脚本"
                  : "project.toml 尚未加载完成",
                onSelect: () => onChromeAction("editor"),
              },
            ]
          : []),
        {
          icon: Settings2,
          label: "项目设置…",
          title: "规则、验收记录和项目低频项",
          onSelect: () => onChromeAction("settings"),
        },
        ...(workMode === "research" && !liteResearch
          ? [
              {
                icon: History,
                label: "历史",
                title: "项目的白话保存时间线（只读）",
                onSelect: () => onChromeAction("history"),
              },
            ]
          : []),
        {
          icon: Copy,
          label: "复制项目路径",
          title: repoPath,
          onSelect: () => {
            void navigator.clipboard
              .writeText(repoPath)
              .then(() => toast("已复制项目路径"))
              .catch(() => toast("复制项目路径失败", "error"));
          },
        },
        {
          icon: FolderMinus,
          label: "从 Mesa 移除",
          title:
            "只把项目从 Mesa 列表里摘掉，不动磁盘文件；清除痕迹与删除目录在左侧项目栏右键菜单里",
          onSelect: () => void removeRegistration(),
        },
      ]}
    />
  );

  if (portaled && titlebarSlots.title && titlebarSlots.actions) {
    return (
      <>
        {createPortal(
          <div
            data-tauri-drag-region={dragAttr}
            className="flex h-full min-w-0 flex-1 items-center gap-2"
          >
            {identityLeft}
          </div>,
          titlebarSlots.title,
        )}
        {createPortal(actionsNode, titlebarSlots.actions)}
        {topicForm}
        {contextMenu}
      </>
    );
  }

  return (
    <header
      className={`ccode-page-header sticky top-0 z-20 py-1.5 ${
        bleed ? "border-b border-hairline bg-rail2 px-6" : tabsSlotRef ? "mb-3" : "mb-4"
      }`}
    >
      {/* 窄窗放不下时页签整段折到下一行（槽位最窄 = 页签本身宽），不压扁也不盖住右边按钮 */}
      <div className="flex min-h-9 min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        {identityLeft}
        <div className="ml-auto flex shrink-0 items-center gap-1">{actionsNode}</div>
      </div>
      {topicForm}
      {contextMenu}
    </header>
  );
}
