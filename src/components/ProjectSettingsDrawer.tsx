import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open as openDirectory } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { FolderMinus, FolderOpen, LocateFixed, X } from "lucide-react";
import ResearchRecordPanel from "./ResearchRecordPanel";
import AcceptanceLogList from "./AcceptanceLogList";
import ProjectInjectionPanel from "./ProjectInjectionPanel";
import ProjectMemoryPanel from "./ProjectMemoryPanel";
import ProjectRulesPanel from "./ProjectRulesPanel";
import ProjectAutoCollabPanel, { useProjectAutoCollab } from "./ProjectAutoCollabPanel";
import { confirmDialog } from "./ConfirmDialog";
import {
  ProjectExitManageActions,
  ProjectExitTransferModal,
} from "./ProjectExitTransferModal";
import type { ProjectExitModalMode } from "../project-exit-transfer";
import { toast } from "../toast";
import {
  SegTabs,
  compactFieldClass,
  ghostActionClass,
  inlineActionClass,
} from "./PageFrame";
import { useExitRender } from "../exit-animation";
import { useAppStore } from "../store";
import { normalizeWorkMode, type WorkMode } from "../work-mode";
import { TEAM_CHOICE_LABEL, teamChoiceOf, type ProjectKind, type TeamChoice } from "../project-kind";
import { pathKey } from "../path-utils";
import { IS_WINDOWS } from "../hotkeys";
import type { AcceptanceLogEntryDto, ProjectConfigReadDto } from "../types";

/**
 * 「项目类型」一行（2026-12-06 用户拍板）：
 * 默认只露出「普通项目 / 科研项目」两项，不再主动推编程与日常工作模式；
 * 已是代码项目或日常工作的老项目保留自身选项在末尾，方便识别与随时切回普通项目。
 */
function teamItemsFor(current: TeamChoice): readonly { id: TeamChoice; label: string }[] {
  const order: TeamChoice[] =
    current === "coding" || current === "office"
      ? ["chat", "research", current]
      : ["chat", "research"];
  return order.map((id) => ({ id, label: TEAM_CHOICE_LABEL[id] }));
}

/** 侧栏现算的归类 → 这一行亮哪一格；记过目标的老科研项目按办公团显示 */
export function teamOfKind(kind: ProjectKind | undefined, rawMode: string | null | undefined): TeamChoice {
  if (kind === "chat") return "chat";
  if (kind === "pipeline") return "research";
  if (kind === "coding") return "coding";
  if (kind === "goals") return "office";
  return teamChoiceOf(rawMode);
}

const rowActionClass =
  "inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-field px-2 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-45";

/** 分区内容卡：一行一项、发丝线分隔，与「高级流程」页同一套 */
const settingsCardClass =
  "divide-y divide-hairline overflow-hidden rounded-xl border border-hairline px-4 text-xs";

const dangerGhostClass =
  "inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-field px-2.5 text-xs text-l3 transition-colors hover:border-err-text/40 hover:bg-hover hover:text-err-text disabled:opacity-45";

/** 项目设置抽屉外壳：三种工作方式共用同一套右侧滑出 / 退场 / Esc / 焦点口径
 *  （与 Modal 侧滑 sheet 同款）；内容列 space-y-5，分区一律 h3 小标 + ccode-well。 */
export function SettingsDrawerShell({
  open,
  onClose,
  subtitle,
  title = "项目设置",
  headerActions,
  titleIcon,
  footer,
  className = "",
  backdropClassName = "",
  docked = null,
  headerExtra,
  fillBody = false,
  children,
}: {
  open: boolean;
  onClose: () => void;
  /** 抽屉标题；工作台任务面板借这个外壳时传任务名（2026-10-27） */
  title?: string;
  /** 头部副题：项目名，让抽屉自己说明服务的是哪个项目。 */
  subtitle?: string;
  /** 固定在标题下的操作区；任务 / 审批详情复用，其他设置抽屉不传。 */
  headerActions?: ReactNode;
  /** 标题前的形象（项目助手的 Mesa 图标，2026-11-04）；其他抽屉不传 */
  titleIcon?: ReactNode;
  /** 钉在底部、不随内容滚动的一栏（项目助手的输入框）；其他抽屉不传 */
  footer?: ReactNode;
  className?: string;
  backdropClassName?: string;
  /** 常驻在页面右侧（项目助手，2026-11-05 用户拍板「右侧常驻侧栏」）：不压暗、不锁滚动、不困住焦点，页面照常能点；
   *  宽度由宿主给，左缘可拖。不给就是原来的浮层抽屉 */
  docked?: { width: number; onResize: (width: number) => void; onResizeEnd?: () => void } | null;
  /** 标题行里、关闭钮前面的小控件（停靠位「项目助手 / 文件」轮流切换，2026-11-11）；其他抽屉不传 */
  headerExtra?: ReactNode;
  /** 内容区交给子元素撑满（文件栏的预览自己滚动）：不加段间距、不在外层滚 */
  fillBody?: boolean;
  children: ReactNode;
}) {
  const titleId = useId();
  const panelRef = useRef<HTMLElement>(null);
  const onCloseRef = useRef(onClose);
  const { render, exiting } = useExitRender(open);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open || docked) return;
    const previous = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab" || !panelRef.current) return;
      const focusable = Array.from(
        panelRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => !element.closest("[hidden], [inert]"));
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === panelRef.current)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    const frame = requestAnimationFrame(() => panelRef.current?.focus());
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      previous?.focus();
    };
    // docked 只看有没有，宽度变不重挂
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, !!docked]);

  if (!render) return null;
  // 常驻侧栏关掉就收，不等退场动画（它不是从右边滑进来的浮层）
  if (docked && !open) return null;
  const inner = renderInner();
  // 常驻侧栏与浮层抽屉共用同一 DOM 树结构，窗口宽度跨阈值切换时不卸载 children/footer（正在发送的会话、输入草稿和滚动位置完整保留）
  return (
    <div
      className={
        docked
          ? "contents"
          : `fixed inset-0 z-40 flex justify-end bg-black/40 ccode-fade ${backdropClassName}${exiting ? " ccode-exiting" : ""}`
      }
      onMouseDown={!docked ? (event) => event.target === event.currentTarget && onClose() : undefined}
    >
      <aside
        ref={panelRef}
        data-surface="canvas"
        role={docked ? "complementary" : "dialog"}
        aria-modal={docked ? undefined : true}
        aria-labelledby={titleId}
        tabIndex={-1}
        style={docked ? { width: docked.width } : undefined}
        className={
          docked
            ? `ccode-docked-panel relative flex h-full shrink-0 flex-col bg-canvas outline-none ${className}`
            : `ccode-sheet-right flex h-full w-[34rem] max-w-[92vw] flex-col bg-canvas outline-none ${className}${exiting ? " ccode-exiting" : ""}`
        }
        onKeyDown={
          docked
            ? (event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  onClose();
                }
              }
            : undefined
        }
      >
        {docked && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="拖动调整宽度"
            title="拖动调整宽度，双击恢复默认"
            className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-hairline"
            onPointerDown={(event) => {
              event.preventDefault();
              const startX = event.clientX;
              const startW = docked.width;
              const move = (e: PointerEvent) => docked.onResize(startW + (startX - e.clientX));
              const up = () => {
                window.removeEventListener("pointermove", move);
                window.removeEventListener("pointerup", up);
                document.body.style.cursor = "";
                docked.onResizeEnd?.();
              };
              document.body.style.cursor = "col-resize";
              window.addEventListener("pointermove", move);
              window.addEventListener("pointerup", up);
            }}
            onDoubleClick={() => {
              docked.onResize(-1);
              docked.onResizeEnd?.();
            }}
          />
        )}
        {inner}
      </aside>
    </div>
  );

  function renderInner() {
    const closeBtn = (
      <button
        type="button"
        className="-mr-1 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
        onClick={onClose}
        aria-label={`关闭${title}`}
      >
        <X size={15} strokeWidth={1.8} aria-hidden="true" />
      </button>
    );
    return (
      <>
        {titleIcon ? (
          <header className="flex shrink-0 items-center gap-3 px-5 pb-2 pt-3">
            {titleIcon}
            <div className="min-w-0 flex-1">
              <h2 id={titleId} className="truncate text-base font-semibold leading-5 text-l1">
                {title}
              </h2>
              {subtitle && (
                <p className="truncate text-xs text-l3" title={subtitle}>
                  {subtitle}
                </p>
              )}
            </div>
            {headerExtra}
            {closeBtn}
          </header>
        ) : fillBody ? (
          <header className="flex shrink-0 items-center gap-2 border-b border-hairline px-3.5 py-2">
            <div className="min-w-0 flex-1">
              <h2 id={titleId} className="truncate text-sm font-semibold leading-5 text-l1" title={title}>
                {title}
              </h2>
              {subtitle && (
                <p className="truncate text-micro leading-4 text-l4" title={subtitle}>
                  {subtitle}
                </p>
              )}
            </div>
            {headerExtra}
            {closeBtn}
          </header>
        ) : headerActions ? (
          <header className="ccode-drawer-head shrink-0 border-b border-field/75 px-5 pb-3.5 pt-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <h2
                  id={titleId}
                  className="line-clamp-2 break-words text-base font-semibold leading-snug tracking-tight text-l1"
                  title={title}
                >
                  {title}
                </h2>
                {subtitle && (
                  <p className="mt-0.5 truncate text-xs text-l3" title={subtitle}>
                    {subtitle}
                  </p>
                )}
              </div>
              {headerExtra}
              {closeBtn}
            </div>
            <div className="mt-3">{headerActions}</div>
          </header>
        ) : (
          <header className="flex h-12 shrink-0 items-center gap-2 px-5">
            <h2 id={titleId} className="min-w-0 shrink truncate text-base font-semibold text-l1">
              {title}
            </h2>
            <span className="min-w-0 flex-1 truncate text-micro text-l4" title={subtitle}>
              {subtitle}
            </span>
            {headerExtra}
            {closeBtn}
          </header>
        )}
        {fillBody ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{children}</div>
        ) : (
          <div className={`min-h-0 flex-1 overflow-auto px-5 pb-6 ${headerActions ? "space-y-4 pt-4" : titleIcon ? "space-y-5 pt-4" : "space-y-5"}`}>
            {children}
          </div>
        )}
        {footer && <div className="shrink-0 border-t border-hairline px-5 pb-4 pt-3">{footer}</div>}
      </>
    );
  }
}

/** 分区一：基本信息（科研 / 编程 / 工作统一具备：项目名就地改、课题主题/项目简介就地改、路径复制+打开文件夹、切换工作方式） */
export function SettingsBasicSection({
  hideTitle = false,
  projectPath,
  projectName,
  activeMode,
  team,
  hideAdvancedFlowLink = false,
  onOpenAdvancedFlow,
  onNameSaved,
  onTeamChanged,
  onPickResearchTeam,
  onSaved,
  onError,
}: {
  /** 项目设置窗里页名已写过一遍，分区标题不再重复 */
  hideTitle?: boolean;
  projectPath: string;
  projectName: string;
  activeMode: WorkMode;
  team: TeamChoice;
  /** 悬浮项目设置大窗左侧已常驻「高级流程」分区时，基本档案区不再重复展示跳转行 */
  hideAdvancedFlowLink?: boolean;
  onOpenAdvancedFlow?: () => void;
  onNameSaved: (nextName: string) => void;
  onTeamChanged: (next: TeamChoice) => void;
  /** 还没有步骤的项目选研究流程团：得先到专家团页挑一个团 */
  onPickResearchTeam: () => void;
  onSaved?: () => void;
  onError?: (message: string) => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState(projectName);
  const [nameBusy, setNameBusy] = useState(false);
  const [topic, setTopic] = useState<string>("");
  const [topicLoaded, setTopicLoaded] = useState(false);
  const [editingTopic, setEditingTopic] = useState(false);
  const [topicDraft, setTopicDraft] = useState("");
  const [topicBusy, setTopicBusy] = useState(false);
  const [modeBusy, setModeBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setNameDraft(projectName);
  }, [projectName]);

  useEffect(() => {
    let stale = false;
    setTopicLoaded(false);
    invoke<ProjectConfigReadDto>("read_project_config", { path: projectPath })
      .then((read) => {
        if (stale) return;
        setTopic(read.config.topic?.trim() ?? "");
        setTopicLoaded(true);
      })
      .catch(() => {
        if (!stale) setTopicLoaded(true);
      });
    return () => {
      stale = true;
    };
  }, [projectPath]);

  async function submitRename(event: FormEvent) {
    event.preventDefault();
    const next = nameDraft.trim();
    if (!next || nameBusy) return;
    setNameBusy(true);
    try {
      await invoke("register_project", { path: projectPath, name: next });
      setRenaming(false);
      onNameSaved(next);
      useAppStore.getState().bumpProjectsVersion();
      onSaved?.();
    } catch (reason) {
      onError?.(`重命名项目失败：${String(reason)}`);
    } finally {
      setNameBusy(false);
    }
  }

  async function submitTopic(event: FormEvent) {
    event.preventDefault();
    if (topicBusy) return;
    const next = topicDraft.trim();
    setTopicBusy(true);
    try {
      const latest = await invoke<ProjectConfigReadDto>("read_project_config", {
        path: projectPath,
      });
      await invoke("write_project_config", {
        path: projectPath,
        config: { ...latest.config, topic: next || null },
        expectedVersion: latest.version ?? null,
      });
      setTopic(next);
      setEditingTopic(false);
      useAppStore.getState().bumpProjectsVersion();
      onSaved?.();
    } catch (reason) {
      onError?.(`保存主题失败：${String(reason)}`);
    } finally {
      setTopicBusy(false);
    }
  }

  async function changeTeam(next: TeamChoice) {
    if (next === team || modeBusy) return;
    setModeBusy(true);
    try {
      if (next === "research") {
        const read = await invoke<ProjectConfigReadDto>("read_project_config", { path: projectPath });
        if (read.config.steps.length === 0) {
          onPickResearchTeam();
          return;
        }
      }
      if (
        next === "chat" &&
        !(await confirmDialog(
          "改成「普通项目」后这个项目不再有项目页，侧栏只列对话；步骤、目标和文件都原样保留，以后随时可以再套模板。继续？",
          { confirmText: "改成普通项目" },
        ))
      ) {
        return;
      }
      await invoke("set_work_mode", { projectRoot: projectPath, mode: next });
      onTeamChanged(next);
      useAppStore.getState().bumpProjectsVersion();
      onSaved?.();
    } catch (reason) {
      onError?.(`切换项目类型失败：${String(reason)}`);
    } finally {
      setModeBusy(false);
    }
  }

  function copyPath() {
    navigator.clipboard.writeText(projectPath).then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      },
      (reason) => onError?.(`复制项目路径失败：${String(reason)}`),
    );
  }

  const topicLabel = activeMode === "research" ? "课题主题" : "项目简介";
  const topicPlaceholder =
    activeMode === "research"
      ? "一句话说明课题方向（会写入任务书与对话背景）；留空清除"
      : "一句话说明项目定位（会写入新对话背景）；留空清除";

  return (
    <section aria-label="基本信息">
      {!hideTitle && <h3 className="mb-2 text-xs font-medium text-l3">基本信息</h3>}
      <div className={`ccode-well ${settingsCardClass}`}>
        <div className="flex min-h-12 items-center gap-2 py-2">
          <span className="w-20 shrink-0 text-xs text-l3">项目名</span>
          {renaming ? (
            <form onSubmit={submitRename} className="flex min-w-0 flex-1 items-center gap-1">
              <input
                aria-label="项目名输入"
                className={`${compactFieldClass} min-w-0 flex-1`}
                value={nameDraft}
                onChange={(event) => setNameDraft(event.target.value)}
                disabled={nameBusy}
                autoFocus
                required
              />
              <button type="submit" className={inlineActionClass} disabled={nameBusy || !nameDraft.trim()}>
                保存
              </button>
              <button
                type="button"
                className={ghostActionClass}
                disabled={nameBusy}
                onClick={() => {
                  setNameDraft(projectName);
                  setRenaming(false);
                }}
              >
                取消
              </button>
            </form>
          ) : (
            <>
              <span className="min-w-0 flex-1 truncate text-sm font-medium text-l1" title={projectName}>
                {projectName}
              </span>
              <button
                type="button"
                className={rowActionClass}
                onClick={() => {
                  setNameDraft(projectName);
                  setRenaming(true);
                }}
              >
                重命名
              </button>
            </>
          )}
        </div>

        <div className="flex min-h-12 items-center gap-2 py-2">
          <span className="w-20 shrink-0 text-xs text-l3">{topicLabel}</span>
          {editingTopic ? (
            <form onSubmit={submitTopic} className="flex min-w-0 flex-1 items-center gap-1">
              <input
                aria-label={`${topicLabel}输入`}
                className={`${compactFieldClass} min-w-0 flex-1`}
                value={topicDraft}
                placeholder={topicPlaceholder}
                onChange={(event) => setTopicDraft(event.target.value)}
                disabled={topicBusy}
                autoFocus
              />
              <button type="submit" className={inlineActionClass} disabled={topicBusy}>
                保存
              </button>
              <button
                type="button"
                className={ghostActionClass}
                disabled={topicBusy}
                onClick={() => setEditingTopic(false)}
              >
                取消
              </button>
            </form>
          ) : (
            <>
              <span className="min-w-0 flex-1 truncate text-sm text-l2" title={topic || undefined}>
                {topic ? topic : <span className="text-xs text-l4">{topicLoaded ? "未填写" : "读取中…"}</span>}
              </span>
              <button
                type="button"
                className={rowActionClass}
                disabled={!topicLoaded}
                onClick={() => {
                  setTopicDraft(topic);
                  setEditingTopic(true);
                }}
              >
                编辑
              </button>
            </>
          )}
        </div>

        <div className="flex min-h-12 items-center gap-2 py-2">
          <span className="w-20 shrink-0 text-xs text-l3">项目路径</span>
          <span
            className="min-w-0 flex-1 truncate font-mono text-micro text-l3"
            title={projectPath}
          >
            {projectPath}
          </span>
          <button type="button" className={rowActionClass} onClick={copyPath}>
            {copied ? "已复制" : "复制"}
          </button>
          <button
            type="button"
            className={rowActionClass}
            title="在访达 / 资源管理器中显示项目目录"
            onClick={() =>
              void revealItemInDir(projectPath).catch((reason) =>
                onError?.(`打开文件夹失败：${String(reason)}`),
              )
            }
          >
            <FolderOpen size={12.5} aria-hidden="true" />
            打开文件夹
          </button>
        </div>

        <div className="flex min-h-12 items-center gap-2 py-2">
          <span className="w-20 shrink-0 text-xs text-l3">项目类型</span>
          <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2">
            <SegTabs<TeamChoice>
              items={teamItemsFor(team)}
              value={team}
              onChange={(next) => void changeTeam(next)}
              variant="boxed"
              size="sm"
            />
            <span className="text-micro text-l4">只换项目页，不改动磁盘文件</span>
          </div>
        </div>

        {team === "research" && !hideAdvancedFlowLink && (
          <div className="flex min-h-12 items-center justify-between gap-2 py-2">
            <span className="text-xs text-l3">高级流程编辑（步骤模板、交付合同与副本恢复）</span>
            <button
              type="button"
              data-testid="drawer-open-advanced-flow"
              className={rowActionClass}
              onClick={() => {
                if (onOpenAdvancedFlow) {
                  onOpenAdvancedFlow();
                  return;
                }
                useAppStore.getState().setProjectSettingsReq({
                  path: projectPath,
                  tab: "flow",
                  nonce: Date.now(),
                });
              }}
            >
              打开高级流程编辑…
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

/** 分区二：「AI 规则与项目记忆」——规则 + 项目长期知识 + 新对话附带项目背景，三种工作方式统一口径。 */
export function SettingsRulesSection({
  hideTitle = false,
  projectPath,
  projectName,
  workMode,
  onPreviewFile,
  onSaved,
  onError,
}: {
  /** 项目设置窗里页名已写过一遍，分区标题不再重复 */
  hideTitle?: boolean;
  projectPath: string;
  projectName: string;
  workMode?: string | null;
  onPreviewFile?: (relPath: string) => void;
  onSaved?: () => void;
  onError?: (message: string) => void;
}) {
  return (
    <section aria-label="AI 规则与项目记忆">
      {!hideTitle && <h3 className="mb-2 text-xs font-medium text-l3">AI 规则与项目记忆</h3>}
      <div className={`ccode-well ${settingsCardClass}`}>
      <div className="py-3">
        <ProjectRulesPanel
          projectPath={projectPath}
          workMode={workMode}
          compact
          defaultOpen
          onPreviewFile={onPreviewFile}
          onSaved={onSaved}
          onError={onError}
        />
      </div>
      <div className="py-3">
        <ProjectMemoryPanel
          key={`${projectPath}:${normalizeWorkMode(workMode)}`}
          projectPath={projectPath}
          workMode={workMode}
          compact
        />
      </div>
      <div className="py-3">
        <ProjectInjectionPanel
          projectPath={projectPath}
          projectName={projectName}
          workMode={workMode}
          compact
          onSaved={onSaved}
          onError={onError}
        />
      </div>
      </div>
    </section>
  );
}

/** 分区四：记录与管理（只读验收账本 + 研究记录与导出 + 低频移除项目注册） */
export function SettingsRecordsAndManageSection({
  hideTitle = false,
  projectPath,
  projectName,
  onClose,
  onProjectChanged,
  onError,
}: {
  /** 项目设置窗里页名已写过一遍，分区标题不再重复 */
  hideTitle?: boolean;
  projectPath: string;
  projectName: string;
  onClose: () => void;
  onProjectChanged?: () => void;
  onError?: (message: string) => void;
}) {
  const [acceptLog, setAcceptLog] = useState<AcceptanceLogEntryDto[]>([]);
  const [removing, setRemoving] = useState(false);
  const [relocating, setRelocating] = useState(false);
  const [exitModalMode, setExitModalMode] = useState<ProjectExitModalMode | null>(null);

  useEffect(() => {
    let stale = false;
    invoke<AcceptanceLogEntryDto[]>("read_acceptance_log", { path: projectPath })
      .then((rows) => {
        if (!stale) setAcceptLog(rows);
      })
      .catch(() => {
        if (!stale) setAcceptLog([]);
      });
    return () => {
      stale = true;
    };
  }, [projectPath]);

  async function handleRemove() {
    if (removing) return;
    const ok = await confirmDialog(
      `只移除「${projectName}」的项目注册，不删除本地磁盘目录；项目内工作区保留。继续？`,
      { focusCancel: true },
    );
    if (!ok) return;
    setRemoving(true);
    try {
      await invoke("remove_project", { path: projectPath });
      onClose();
      useAppStore.getState().bumpProjectsVersion();
      onProjectChanged?.();
    } catch (reason) {
      onError?.(`移除项目失败：${String(reason)}`);
    } finally {
      setRemoving(false);
    }
  }

  async function handleRelocate() {
    if (relocating) return;
    const picked = await openDirectory({ directory: true, multiple: false });
    if (!picked || Array.isArray(picked)) return;
    setRelocating(true);
    try {
      await invoke("relocate_project", {
        oldPath: projectPath,
        newPath: picked,
        allowUntaggedTarget: false,
      });
      onClose();
      useAppStore.getState().bumpProjectsVersion();
      onProjectChanged?.();
    } catch (reason) {
      onError?.(`重新定位项目失败：${String(reason)}`);
    } finally {
      setRelocating(false);
    }
  }

  return (
    <section aria-label="记录与管理">
      {!hideTitle && <h3 className="mb-2 text-xs font-medium text-l3">记录与管理</h3>}
      <div className={`ccode-well ${settingsCardClass}`}>
        <AcceptanceLogList entries={acceptLog} className="py-3" />
        <ResearchRecordPanel projectPath={projectPath} className="py-3" />
        <div className="flex items-center justify-between gap-3 py-3">
          <div className="min-w-0 flex-1">
            <span className="text-sm font-medium text-l1">重新定位项目文件夹</span>
            <p className="mt-0.5 leading-5 text-l3">
              文件夹搬到新位置后重新绑定路径，自动校验项目身份并保留主对话与设置
            </p>
          </div>
          <button
            type="button"
            className={`${rowActionClass} shrink-0`}
            disabled={relocating}
            onClick={() => void handleRelocate()}
          >
            <LocateFixed size={12.5} aria-hidden="true" />
            {relocating ? "定位中…" : "重新定位…"}
          </button>
        </div>
        <div className="flex items-center justify-between gap-3 py-3">
          <div className="min-w-0 flex-1">
            <span className="text-sm font-medium text-l1">从 Mesa 移除项目</span>
            <p className="mt-0.5 leading-5 text-l3">
              只从左侧项目列表摘掉，不删除磁盘文件夹与已有成果
            </p>
          </div>
          <button
            type="button"
            className={dangerGhostClass}
            disabled={removing}
            onClick={() => void handleRemove()}
          >
            <FolderMinus size={12.5} aria-hidden="true" />
            {removing ? "移除中…" : "从 Mesa 移除"}
          </button>
        </div>
        <ProjectExitManageActions
          projectPath={projectPath}
          projectName={projectName}
          actionBtnClass={rowActionClass}
          dangerBtnClass={dangerGhostClass}
          onOpenMode={setExitModalMode}
        />
      </div>
      <ProjectExitTransferModal
        mode={exitModalMode}
        projectPath={projectPath}
        projectName={projectName}
        onClose={() => setExitModalMode(null)}
        onProjectMutated={(ev) => {
          if (ev?.notice) toast(ev.notice);
          useAppStore.getState().bumpProjectsVersion();
          onProjectChanged?.();
          if (ev?.closedProject || ev?.activeProject) {
            onClose();
          }
        }}
      />
    </section>
  );
}

/** 统一项目设置抽屉（科研 / 编程 / 工作共用）：
 *  1. 基本信息  2. AI 规则与项目记忆  3. 模式专属（children）  4. 记录与管理 */
export default function ProjectSettingsDrawer({
  open,
  onClose,
  projectPath,
  projectName,
  workMode,
  children,
  onSaved,
  onProjectChanged,
  onError,
}: {
  open: boolean;
  onClose: () => void;
  projectPath: string;
  projectName: string;
  workMode?: string | null;
  children?: ReactNode;
  onSaved?: () => void;
  onProjectChanged?: () => void;
  onError?: (message: string) => void;
}) {
  const [liveName, setLiveName] = useState(projectName);
  const [activeMode, setActiveMode] = useState<WorkMode>(() => normalizeWorkMode(workMode));
  const kind = useAppStore((s) => s.projectKinds[pathKey(projectPath, IS_WINDOWS)]);
  const collaboration = useProjectAutoCollab(open ? projectPath : null);
  const [team, setTeam] = useState<TeamChoice>(() => teamOfKind(kind, workMode));

  useEffect(() => {
    setLiveName(projectName);
  }, [projectName]);

  useEffect(() => {
    setActiveMode(normalizeWorkMode(workMode));
  }, [workMode]);

  useEffect(() => {
    setTeam(teamOfKind(kind, workMode));
  }, [kind, workMode]);

  function handlePreviewFile(relPath: string) {
    onClose();
    useAppStore.getState().setFilePreviewReq({
      projectRoot: projectPath,
      path: relPath,
      token: Date.now(),
    });
  }

  return (
    <SettingsDrawerShell open={open} onClose={onClose} subtitle={liveName}>
      <SettingsBasicSection
        projectPath={projectPath}
        projectName={liveName}
        activeMode={activeMode}
        team={team}
        onNameSaved={(next) => {
          setLiveName(next);
          onProjectChanged?.();
        }}
        onTeamChanged={(next) => {
          setTeam(next);
          setActiveMode(normalizeWorkMode(next));
          onProjectChanged?.();
        }}
        onPickResearchTeam={() => {
          const st = useAppStore.getState();
          st.setTeamTargetProject({ path: projectPath, name: liveName });
          st.setPage("workbench");
          onClose();
        }}
        onSaved={onSaved}
        onError={onError}
      />
      <SettingsRulesSection
        projectPath={projectPath}
        projectName={liveName}
        workMode={activeMode}
        onPreviewFile={handlePreviewFile}
        onSaved={onSaved}
        onError={onError}
      />
      {open && <ProjectAutoCollabPanel key={projectPath} projectRoot={projectPath} snapshot={collaboration} />}
      {children}
      <SettingsRecordsAndManageSection
        projectPath={projectPath}
        projectName={liveName}
        onClose={onClose}
        onProjectChanged={onProjectChanged}
        onError={onError}
      />
    </SettingsDrawerShell>
  );
}
