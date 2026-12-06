import { useEffect, useRef, useState } from "react";
import {
  Briefcase,
  ChevronDown,
  ChevronRight,
  FileText,
  FolderOpen,
  FolderTree,
  PanelRightClose,
  Play,
  Settings,
  SquareTerminal,
  Users,
  X,
} from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { readableBrief } from "../acceptance-text";
import { memberRunStatus, type GroupMemberDto } from "../project-group";
import { buildDecidedSummary } from "../owner-dm";
import {
  formatOwnerFactStats,
  inboxKindLabel,
  inboxSourceLabel,
  selectBatchableInboxItems,
  type OwnerInboxItemDto,
  type SubscriptionQueryItem,
} from "../owner-inbox";
import { RetrievalQueryCard } from "./OwnerDmCards";
import type { MemberLaunchSource, ResolvedTaskBindingLaunch } from "../project-agents";
import { AGENTS, type Profile, type ProjectConfigDto, type ProjectStepDto, type WorkspaceDto } from "../types";
import { useHumanTasks } from "./HumanTasksList";
import StepFlow from "./StepFlow";
import ChatMarkdown from "./ChatMarkdown";
import ProjectFilePreview from "./ProjectFilePreview";
import { loadArtifactRows } from "./ArtifactChecklist";
import { FileVersionsButton } from "./FileVersions";
import RunCaret from "./RunCaret";
import type { RunCaretState } from "../run-caret";
import { absTime, relTime } from "../rel-time";
import {
  ghostActionClass,
  iconActionClass,
  inlineActionClass,
  secondaryActionClass,
} from "./PageFrame";

export type OwnerRightTab = "station" | "file";

/** 工位「这一步的对话」一行：标题、最近活动、行尾运行光标（同侧栏对话行） */
export type StepChatRow = {
  key: string;
  title: string;
  /** 清洗前的完整标题（悬停提示用） */
  fullTitle?: string;
  updatedAt: string | null;
  dot: RunCaretState | null;
};

/** 先列几段，「显示更多」每次多列几段（同侧栏对话列表的节奏） */
const STEP_CHATS_FIRST = 5;
const STEP_CHATS_MORE = 10;
/** 交付物超过 5 份时默认先露前 5 份，点击展开全部，避免长清单把面板撑爆 */
const ARTIFACTS_FIRST = 5;

function splitRelPath(rel: string): { dir: string; name: string } {
  const idx = Math.max(rel.lastIndexOf("/"), rel.lastIndexOf("\\"));
  if (idx < 0) return { dir: "", name: rel };
  return { dir: rel.slice(0, idx + 1), name: rel.slice(idx + 1) };
}

function statusDotClass(state: GroupMemberDto["state"]): string {
  if (state === "conflict" || state === "failed") return "bg-err-text";
  if (state === "review" || state === "confirm") return "bg-warn-text";
  if (state === "saved" || state === "archived") return "bg-ok-text";
  if (state === "open" || state === "working") return "bg-cta";
  return "bg-l4";
}

const LIT_SOURCE_OPTIONS: { id: string; label: string; hint: string }[] = [
  { id: "search", label: "联网", hint: "联网检索：从数据库/接口新检索并筛选" },
  { id: "zotero", label: "Zotero", hint: "读取本地 Zotero 已有文库" },
  { id: "endnote", label: "EndNote", hint: "读取本地 EndNote 文献库" },
  { id: "folder", label: "本地", hint: "直接读你放进来的 PDF / 题录" },
];

function absUnderRoot(root: string, relOrAbs: string): string {
  const trimmed = relOrAbs.trim();
  if (/^([a-zA-Z]:[\\/]|\/)/.test(trimmed)) return trimmed;
  const cleanRoot = root.replace(/[\\/]+$/, "");
  const cleanRel = trimmed.replace(/^\.\/+/, "").replace(/^\/+/, "");
  const sep = cleanRoot.includes("\\") && !cleanRoot.includes("/") ? "\\" : "/";
  return `${cleanRoot}${sep}${cleanRel}`;
}

function launchText(
  launch: ResolvedTaskBindingLaunch | null,
  profiles: readonly Profile[],
): string {
  if (!launch) return "开始时再选";
  const ag = AGENTS.find((a) => a.id === launch.agentId)?.label ?? launch.agentId;
  const p = profiles.find((x) => x.id === launch.profileId);
  return `${ag}${p ? ` · ${p.name}` : ""}${launch.model ? ` / ${launch.model}` : ""}`;
}

/**
 * 负责人私聊右栏：方案 D 同构「工位」+「文件」双页签（§17.9 / 拍板第 67 条）。
 * 取代旧 `StepFlow` 步骤卡片，按「前置条件 → 要你 → 在做 → 交了什么 → 任务书与已定方向 → 工作区与绑定 → ⋯ 我自己来」组织，
 * 没内容的段不占位（R2）；点任何交付物或任务书都在本栏「文件」页签原地打开，绝不外叠第四栏。
 */
export default function OwnerStationPane({
  projectRoot,
  member,
  step,
  cfg,
  workspace,
  draftRelPath,
  draftText,
  profiles,
  effectiveLaunch,
  effectiveSource,
  activeTab,
  previewRelPath,
  previewRoot,
  previewVirtual,
  onSelectTab,
  onCloseFileTab,
  onCollapse,
  onOpenFile,
  onEditDecisions,
  onOpenKickoff,
  onContinueStep,
  onFreshRound,
  onOpenTerminal,
  stepChats = [],
  onOpenStepChat,
  onStopRunning,
  onOpenReview,
  onOpenHelp,
  onOpenConsult,
  onOpenMembersTab,
  onLitSourceChange,
  onRequestChrome,
  onClearDm,
  onRefresh,
  inboxItems = [],
  onRunInboxRound,
  runningInbox = false,
  subscriptionQueries,
  onImportRis,
  onRework,
  onReworkPrefill,
  onFollowUpstream,
  followBusy = false,
  onImportComments,
  onGoNextStep,
}: {
  projectRoot: string;
  member: GroupMemberDto;
  step: ProjectStepDto;
  cfg: ProjectConfigDto | null;
  workspace: WorkspaceDto | undefined;
  draftRelPath: string;
  draftText: string;
  profiles: readonly Profile[];
  effectiveLaunch: ResolvedTaskBindingLaunch | null;
  effectiveSource: MemberLaunchSource;
  activeTab: OwnerRightTab;
  previewRelPath: string | null;
  /** 预览文件所在根（区分工作区 vs 已保存的主项目目录），缺省回落活跃工作区或项目根 */
  previewRoot?: string | null;
  /** 开工前且尚无草稿文件时，在「文件」页签展示由 buildTaskMdPreview 实时拼装的任务书 */
  previewVirtual?: { title: string; text: string } | null;
  onSelectTab: (tab: OwnerRightTab) => void;
  onCloseFileTab: () => void;
  onCollapse: () => void;
  onOpenFile: (relPath: string, preferredRoot?: string | null) => void;
  /** 在中间聊天顶部切换展开/收起「已定方向总表」以便修改步骤决定 */
  onEditDecisions?: () => void;
  onOpenKickoff: () => void;
  onContinueStep: () => void;
  onFreshRound: () => void;
  onOpenTerminal: () => void;
  stepChats?: readonly StepChatRow[];
  onOpenStepChat?: (key: string) => void;
  onStopRunning?: () => void;
  onOpenReview: () => void;
  onOpenHelp: () => void;
  onOpenConsult: () => void;
  onOpenMembersTab: () => void;
  onLitSourceChange: (nextSource: string) => Promise<void>;
  onRequestChrome?: (action: "settings" | "editor" | "history") => void;
  onClearDm: () => void;
  onRefresh: () => void;
  inboxItems?: readonly OwnerInboxItemDto[];
  onRunInboxRound?: () => void;
  runningInbox?: boolean;
  subscriptionQueries?: readonly SubscriptionQueryItem[];
  onImportRis?: () => void;
  /** 退回上游补文献 / 修改（ReworkDialog） */
  onRework?: () => void;
  onReworkPrefill?: (initial: { target: string; topics: string; reads?: string; reason: string }) => void;
  /** 上游有新保存时跟进更新 */
  onFollowUpstream?: () => void;
  followBusy?: boolean;
  /** 写作类步骤导入 Word 批注 */
  onImportComments?: () => void;
  /** 跳转到下一步负责人私聊 */
  onGoNextStep?: () => void;
}) {
  const [manualOpen, setManualOpen] = useState(false);
  const [briefOpen, setBriefOpen] = useState(false);
  const [artifactsExpanded, setArtifactsExpanded] = useState(false);
  const [artifactPresent, setArtifactPresent] = useState<Record<string, boolean>>({});
  const [artifactRoots, setArtifactRoots] = useState<Record<string, string>>({});
  const [stepChatsShown, setStepChatsShown] = useState(STEP_CHATS_FIRST);
  const [litSaving, setLitSaving] = useState(false);
  const asideRef = useRef<HTMLElement>(null);

  useEffect(() => {
    setManualOpen(false);
    setBriefOpen(false);
    setArtifactsExpanded(false);
    setStepChatsShown(STEP_CHATS_FIRST);
  }, [step.name]);

  // 已归档工作区的 worktreePath 已从磁盘移除，只有 active 工作区才探测工作树；
  // 同时兼顾已保存进项目主目录的交付物，避免已保存步骤把交付物全判成 0/N 且点不开真文件
  const activeWorktreeRoot = workspace?.status === "active" ? workspace.worktreePath : null;
  const preferWorktreeFirst = Boolean(
    activeWorktreeRoot &&
      (member.state === "review" ||
        member.state === "conflict" ||
        member.state === "working" ||
        member.state === "confirm"),
  );
  const expectedArtifactsKey = step.expectedArtifacts.join("\n");
  useEffect(() => {
    if (step.expectedArtifacts.length === 0) {
      setArtifactPresent({});
      setArtifactRoots({});
      return;
    }
    const rootsToProbe = activeWorktreeRoot
      ? preferWorktreeFirst
        ? [activeWorktreeRoot, projectRoot]
        : [projectRoot, activeWorktreeRoot]
      : [projectRoot];
    let stale = false;
    void Promise.all(
      rootsToProbe.map((root) =>
        loadArtifactRows(step.expectedArtifacts, root)
          .then((rows) => ({ root, rows }))
          .catch(() => ({ root, rows: [] as Awaited<ReturnType<typeof loadArtifactRows>> })),
      ),
    ).then((batches) => {
      if (stale) return;
      const present: Record<string, boolean> = {};
      const roots: Record<string, string> = {};
      for (const { root, rows } of batches) {
        for (const r of rows) {
          if (r.files.length > 0 && !present[r.entry]) {
            present[r.entry] = true;
            roots[r.entry] = root;
          }
        }
      }
      setArtifactPresent(present);
      setArtifactRoots(roots);
    });
    return () => {
      stale = true;
    };
  }, [expectedArtifactsKey, activeWorktreeRoot, projectRoot, preferWorktreeFirst, member.ahead, member.saved]);

  const effectivePreviewRoot = previewRoot ?? activeWorktreeRoot ?? projectRoot;

  // 这里只拿状态算「要你」计数；清单本身（勾选、导入、拖放、挂在事项上的待获取 / 待确认等面板）由下面嵌的步骤卡人工事项负责
  const human = useHumanTasks({
    projectPath: projectRoot,
    stepName: step.name,
    containerRef: asideRef,
    onChanged: onRefresh,
    acceptDrops: false,
  });

  const { items: decidedItems, unanswered } = buildDecidedSummary(
    cfg,
    step,
    draftText,
  );
  const mandatoryPendingHumans = (human.states ?? []).filter(
    (h) => !h.optional && !h.done,
  );
  const pendingInbox = inboxItems.filter((it) => it.status === "pending");
  const inboxBatch = selectBatchableInboxItems(inboxItems, member.stepKind);
  const factLine = formatOwnerFactStats(member.factStats);
  const isRunning = member.state === "working" || member.state === "confirm";
  const hasUnsaved = member.state === "review" || member.state === "conflict";
  const todoCount =
    unanswered.length +
    member.helpOpen +
    (hasUnsaved ? 1 : 0) +
    mandatoryPendingHumans.length +
    pendingInbox.length;

  const litSource = cfg?.litSource || "search";

  async function pickLitSource(next: string) {
    if (litSaving || next === litSource) return;
    setLitSaving(true);
    try {
      await onLitSourceChange(next);
    } finally {
      setLitSaving(false);
    }
  }

  return (
    <aside
      ref={asideRef}
      aria-label={`${member.shortName} 的工位与文件`}
      className="flex h-full w-[268px] shrink-0 flex-col border-l border-hairline bg-canvas xl:w-[310px]"
    >
      {/* 方案 D 顶栏：工位 + 文件 + 收起 */}
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-hairline px-2">
        <div role="tablist" aria-label="工位右栏视图" className="flex min-w-0 flex-1 items-center gap-1">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "station"}
            onClick={() => onSelectTab("station")}
            className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs transition-colors ${
              activeTab === "station"
                ? "border border-hairline bg-raised font-medium text-l1"
                : "text-l3 hover:bg-hover hover:text-l1"
            }`}
          >
            <Briefcase size={13} strokeWidth={1.8} aria-hidden="true" />
            <span>工位</span>
            {todoCount > 0 && (
              <span className="rounded-full bg-warn-bg px-1.5 py-0 text-micro font-medium tabular-nums text-warn-text">
                {todoCount}
              </span>
            )}
          </button>

          {(previewRelPath || previewVirtual) && (
            <div
              className={`group/ftab inline-flex h-7 max-w-[140px] items-center rounded-md text-xs transition-colors ${
                activeTab === "file"
                  ? "border border-hairline bg-raised font-medium text-l1"
                  : "text-l3 hover:bg-hover hover:text-l1"
              }`}
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "file"}
                onClick={() => onSelectTab("file")}
                className="inline-flex h-full min-w-0 items-center gap-1.5 pl-2 pr-1"
                title={previewRelPath ?? previewVirtual?.title}
              >
                <FolderTree size={13} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
                <span className="truncate">文件</span>
              </button>
              <button
                type="button"
                aria-label="关闭文件预览"
                onClick={onCloseFileTab}
                className="mr-1 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-l4 hover:bg-hover hover:text-l1"
              >
                <X size={11} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={onCollapse}
          aria-label="收起工位栏"
          title="收起工位栏"
          className={`${iconActionClass} shrink-0`}
        >
          <PanelRightClose size={14} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </div>

      {activeTab === "file" && (previewRelPath || previewVirtual) ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex items-center gap-2 border-b border-hairline bg-inset/50 px-3 py-1.5">
            <span
              className="min-w-0 flex-1 truncate font-mono text-micro text-l2"
              title={previewRelPath ?? previewVirtual?.title}
            >
              {previewRelPath ?? previewVirtual?.title}
            </span>
            {!previewRelPath && previewVirtual && (
              <span className="shrink-0 rounded bg-inset px-1.5 py-px text-micro text-l4">
                实时拼装
              </span>
            )}
          </div>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {previewRelPath ? (
              <ProjectFilePreview
                key={`${effectivePreviewRoot}:${previewRelPath}`}
                path={absUnderRoot(effectivePreviewRoot, previewRelPath)}
                root={effectivePreviewRoot}
                hideFileName
              />
            ) : (
              <div className="ccode-rail-scroll min-h-0 flex-1 overflow-auto px-3 py-3 text-xs">
                <ChatMarkdown text={previewVirtual?.text ?? ""} />
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="ccode-rail-scroll min-h-0 flex-1 space-y-3.5 overflow-auto px-3 py-3 text-xs">
          {/* 1. 顶部工位控制台：R1 前置文献来源 + 本步实时状态 + 唯一主动作 + 高频快捷操作与「我自己来」抽屉 */}
          <section
            aria-label="工位状态与快捷操作"
            className="rounded-xl border border-hairline/80 bg-inset/30 p-2.5 space-y-2.5"
          >
            {step.asksLitSource && (
              <div aria-label="确定文献来源" className="space-y-1.5">
                <span className="block px-0.5 text-micro font-medium text-l3">文献来源</span>
                <div className="ccode-seg-boxed is-sm is-fill flex w-full items-center">
                  {LIT_SOURCE_OPTIONS.map((opt) => {
                    const selected = litSource === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={litSaving}
                        aria-pressed={selected}
                        title={opt.hint}
                        onClick={() => void pickLitSource(opt.id)}
                        className="ccode-seg-boxed-item min-w-0 flex-1 justify-center truncate text-micro"
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* 状态与主动作行 */}
            <div
              className={`flex items-center justify-between gap-2 ${
                step.asksLitSource ? "border-t border-hairline/50 pt-2" : ""
              }`}
            >
              <div className="flex min-w-0 items-center gap-1.5">
                {isRunning ? (
                  <RunCaret state={member.state === "confirm" ? "confirm" : "working"} />
                ) : (
                  <span
                    className={`size-1.5 shrink-0 rounded-full ${statusDotClass(member.state)}`}
                    aria-hidden="true"
                  />
                )}
                <span className="shrink-0 text-xs font-medium text-l1">
                  {member.state === "confirm"
                    ? "等你确认"
                    : member.state === "working"
                      ? "正在干活"
                      : member.stateLabel}
                </span>
                {workspace && (
                  <span
                    className="min-w-0 truncate font-mono text-micro text-l4"
                    title={workspace.branch}
                  >
                    · {workspace.branch}
                  </span>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1">
                {/* 主动作（继续/开工/去评审）已在左侧顶栏唯一呈现，这里不再重复摆一颗同名按钮；
                    只在正在干活时保留「停下」快捷停止 */}
                {isRunning && onStopRunning && (
                  <button
                    type="button"
                    onClick={onStopRunning}
                    className={`${ghostActionClass} !h-6 !px-1.5 !text-micro text-err-text hover:text-err-text`}
                  >
                    停下
                  </button>
                )}
              </div>
            </div>

            {member.staleUpstream && (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-warn-text/20 bg-warn-bg/50 px-2 py-1.5 text-micro leading-4 text-warn-text">
                <span className="min-w-0 flex-1">
                  上游「{member.staleUpstream}」有新保存
                </span>
                {onFollowUpstream && (
                  <button
                    type="button"
                    disabled={followBusy || isRunning}
                    onClick={onFollowUpstream}
                    className={`${secondaryActionClass} !h-5 shrink-0 !px-2 !text-micro`}
                  >
                    {followBusy ? "检查中…" : "跟进更新"}
                  </button>
                )}
              </div>
            )}

            {/* 高频快捷操作条（窄栏 268px 下保证 3 键舒展不截断）+ 就地展开「我自己来」操作面板 */}
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={onOpenTerminal}
                title="打开这一步的终端"
                className="inline-flex h-7 min-w-0 flex-1 items-center justify-center gap-1 rounded-lg border border-hairline/70 bg-canvas/70 px-2 text-micro text-l2 transition-colors hover:border-field hover:bg-hover hover:text-l1"
              >
                <SquareTerminal size={12} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
                <span className="truncate">终端</span>
              </button>
              {workspace ? (
                <button
                  type="button"
                  onClick={() =>
                    void invoke("reveal_in_file_manager", {
                      path: activeWorktreeRoot ?? projectRoot,
                    }).catch(() => {})
                  }
                  title={
                    activeWorktreeRoot
                      ? "在系统文件管理器中打开工作区"
                      : "工作副本已收起，在系统文件管理器中打开项目文件夹"
                  }
                  className="inline-flex h-7 min-w-0 flex-1 items-center justify-center gap-1 rounded-lg border border-hairline/70 bg-canvas/70 px-2 text-micro text-l2 transition-colors hover:border-field hover:bg-hover hover:text-l1"
                >
                  <FolderOpen size={12} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
                  <span className="truncate">目录</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onOpenConsult}
                  title="请几家 AI 只读研讨这一步"
                  className="inline-flex h-7 min-w-0 flex-1 items-center justify-center gap-1 rounded-lg border border-hairline/70 bg-canvas/70 px-2 text-micro text-l2 transition-colors hover:border-field hover:bg-hover hover:text-l1"
                >
                  <Users size={12} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
                  <span className="truncate">研讨</span>
                </button>
              )}
              <button
                type="button"
                aria-expanded={manualOpen}
                onClick={() => setManualOpen((v) => !v)}
                title="展开更多手动操作（我自己来）"
                className={`inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-lg border px-2 text-micro transition-colors ${
                  manualOpen
                    ? "border-field bg-raised font-medium text-l1"
                    : "border-hairline/70 bg-canvas/70 text-l3 hover:border-field hover:bg-hover hover:text-l1"
                }`}
              >
                <span>我自己来</span>
                <ChevronDown
                  size={11}
                  strokeWidth={1.8}
                  className={`transition-transform ${manualOpen ? "rotate-180" : ""}`}
                  aria-hidden="true"
                />
              </button>
            </div>

            {manualOpen && (
              <div
                aria-label="手动操作"
                className="grid grid-cols-2 gap-1.5 border-t border-hairline/50 pt-2"
              >
                {!workspace ? (
                  <button type="button" onClick={onOpenKickoff} className={`${inlineActionClass} w-full justify-center`}>
                    <Play size={11} strokeWidth={1.8} className="mr-1 shrink-0" aria-hidden="true" />
                    <span className="truncate">弹层开工</span>
                  </button>
                ) : (
                  <>
                    <button type="button" onClick={onContinueStep} className={`${inlineActionClass} w-full justify-center`}>
                      <span className="truncate">继续这一步</span>
                    </button>
                    <button type="button" onClick={onFreshRound} className={`${inlineActionClass} w-full justify-center`}>
                      <span className="truncate">新开一轮</span>
                    </button>
                  </>
                )}
                {hasUnsaved && member.workspaceId && (
                  <button type="button" onClick={onOpenReview} className={`${inlineActionClass} w-full justify-center`}>
                    <span className="truncate">{member.state === "conflict" ? "去处理冲突" : "去评审成果"}</span>
                  </button>
                )}
                <button type="button" onClick={onOpenTerminal} className={`${inlineActionClass} w-full justify-center`}>
                  <SquareTerminal size={11} strokeWidth={1.8} className="mr-1 shrink-0" aria-hidden="true" />
                  <span className="truncate">打开终端</span>
                </button>
                <button type="button" onClick={onOpenConsult} className={`${inlineActionClass} w-full justify-center`}>
                  <Users size={11} strokeWidth={1.8} className="mr-1 shrink-0" aria-hidden="true" />
                  <span className="truncate">请大家研讨</span>
                </button>
                {workspace && (
                  <button
                    type="button"
                    onClick={() =>
                      void invoke("reveal_in_file_manager", {
                        path: activeWorktreeRoot ?? projectRoot,
                      }).catch(() => {})
                    }
                    className={`${inlineActionClass} w-full justify-center`}
                  >
                    <FolderOpen size={11} strokeWidth={1.8} className="mr-1 shrink-0" aria-hidden="true" />
                    <span className="truncate">打开文件夹</span>
                  </button>
                )}
                {onRework && (
                  <button
                    type="button"
                    onClick={onRework}
                    title="让上一步补充文献或按当前发现修改上游内容"
                    className={`${inlineActionClass} w-full justify-center`}
                  >
                    <span className="truncate">退回 / 补文献…</span>
                  </button>
                )}
                {onFollowUpstream && workspace && (
                  <button
                    type="button"
                    disabled={followBusy || isRunning}
                    onClick={onFollowUpstream}
                    title="并入上游最新保存的内容，只做增量更新"
                    className={`${inlineActionClass} w-full justify-center`}
                  >
                    <span className="truncate">{followBusy ? "检查更新…" : "跟进更新"}</span>
                  </button>
                )}
                {onImportComments && workspace && (
                  <button
                    type="button"
                    disabled={isRunning}
                    onClick={onImportComments}
                    title="从导师或合作者带批注的 Word 稿导入意见并逐条修改"
                    className={`${inlineActionClass} w-full justify-center`}
                  >
                    <span className="truncate">导入 Word 批注…</span>
                  </button>
                )}
                {workspace && (
                  <FileVersionsButton
                    root={projectRoot}
                    workspaceId={workspace.id}
                    className={`${inlineActionClass} w-full justify-center`}
                  />
                )}
                {onRequestChrome && (
                  <>
                    <button
                      type="button"
                      onClick={() => onRequestChrome("editor")}
                      className={`${inlineActionClass} w-full justify-center`}
                    >
                      <span className="truncate">编辑流程</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onRequestChrome("settings")}
                      className={`${inlineActionClass} w-full justify-center`}
                    >
                      <Settings size={11} strokeWidth={1.8} className="mr-1 shrink-0" aria-hidden="true" />
                      <span className="truncate">项目设置</span>
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={onClearDm}
                  className={`${ghostActionClass} col-span-2 w-full justify-center`}
                >
                  清空私聊问答
                </button>
              </div>
            )}
          </section>

          {/* 2. 待办箱（P1b §7.2–7.3：有待办才占位，支持一键同类合轮处理） */}
          {pendingInbox.length > 0 && (
            <section aria-label="负责人待办箱" className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 px-0.5">
                <h3 className="text-micro font-medium text-l3">
                  待办箱 · {pendingInbox.length} 件
                </h3>
                {onRunInboxRound && inboxBatch && (
                  <button
                    type="button"
                    disabled={runningInbox || isRunning || hasUnsaved}
                    onClick={onRunInboxRound}
                    title={
                      isRunning
                        ? "这一步正在干活或等你确认，做完这一轮再处理待办"
                        : hasUnsaved
                          ? "这一步还有待评审的成果，请先保存或退回修改后再处理待办"
                          : inboxBatch.deferredCount > 0
                            ? `${inboxBatch.label}（其余 ${inboxBatch.deferredCount} 件异类待办留在下一轮，防混改）`
                            : inboxBatch.label
                    }
                    className={`${secondaryActionClass} !h-6 !px-2 !text-micro disabled:opacity-50`}
                  >
                    <Play size={11} strokeWidth={2} className="mr-1" aria-hidden="true" />
                    {runningInbox
                      ? "正在启动…"
                      : `处理待办（${inboxBatch.items.length} 件）`}
                  </button>
                )}
              </div>
              <ul className="divide-y divide-hairline/50 overflow-hidden rounded-xl border border-hairline/80 bg-inset/20">
                {pendingInbox.slice(0, 6).map((item) => (
                  <li
                    key={item.id}
                    data-inbox-item={item.id}
                    className="px-2.5 py-2 text-micro"
                  >
                    <div className="flex items-center justify-between gap-1.5 text-l4">
                      <span>{inboxSourceLabel(item.source)}</span>
                      <span className="rounded bg-inset px-1.5 py-px text-l3">
                        {inboxKindLabel(item.kind)}
                      </span>
                    </div>
                    <p className="mt-1 leading-4 text-l1">{item.summary}</p>
                  </li>
                ))}
                {pendingInbox.length > 6 && (
                  <li className="px-2.5 py-1.5 text-micro text-l4">
                    另有 {pendingInbox.length - 6} 件待办排队中
                  </li>
                )}
              </ul>
              {inboxBatch && inboxBatch.deferredCount > 0 && (
                <p className="px-0.5 text-micro text-l4">
                  {inboxBatch.experimentSingleOnly
                    ? "实验步每次只处理 1 件，不自动合轮。"
                    : `本轮先合并同类 ${inboxBatch.items.length} 件，其余 ${inboxBatch.deferredCount} 件留作下一轮。`}
                </p>
              )}
            </section>
          )}

          {/* 3. 要你（有待答问题、未定前置或人工事项时才占位；无事时自动收起把空间留给交付物与对话） */}
          {(member.helpOpen > 0 || unanswered.length > 0 || (human.states ?? []).length > 0) && (
            <section aria-label="工位待你处理" className="space-y-1.5">
              <h3 className="px-0.5 text-micro font-medium text-l3">
                要你{todoCount > 0 ? ` · ${todoCount}` : ""}
              </h3>
              <div className="space-y-1.5">
                {member.helpOpen > 0 && (
                  <div className="flex items-center justify-between gap-2 rounded-xl border border-warn-text/25 bg-warn-bg/35 px-2.5 py-2">
                    <span className="text-xs font-medium text-l1">
                      有 {member.helpOpen} 个问题等你答复
                    </span>
                    <button
                      type="button"
                      onClick={onOpenHelp}
                      className={`${secondaryActionClass} !h-6 !px-2 !text-micro`}
                    >
                      去回答
                    </button>
                  </div>
                )}
                {unanswered.length > 0 && (
                  <div className="rounded-xl border border-hairline/80 bg-inset/25 px-2.5 py-2 text-micro text-l2">
                    还有 <strong className="font-medium text-l1">{unanswered.length}</strong> 项前置决定未拍板，可在左侧决策卡一键选定。
                  </div>
                )}
                {(human.states ?? []).length > 0 && (
                  // 与原步骤卡同一份人工事项：待获取清单、待确认篇目、检索 MCP 预设等挂在各自事项上，收进统一卡片框内
                  <div
                    aria-label="人工事项清单"
                    className="rounded-xl border border-hairline/75 bg-inset/20 px-2.5 py-2"
                  >
                    <StepFlow
                      key={step.name}
                      bare
                      humanOnly
                      projectPath={projectRoot}
                      step={step}
                      runStatus={memberRunStatus(member)}
                      agentAttention={
                        member.state === "working" ? "working" : member.state === "confirm" ? "confirm" : null
                      }
                      hasDraft={Boolean(draftText.trim())}
                      draft={{ relPath: draftRelPath, exists: Boolean(draftText.trim()), text: draftText }}
                      ws={workspace?.status === "active" ? workspace : undefined}
                      litSource={cfg?.litSource}
                      projectSettings={cfg?.settings ?? []}
                      onOpenResources={onRequestChrome ? () => onRequestChrome("settings") : undefined}
                      onStart={onOpenKickoff}
                      onContinueStep={onContinueStep}
                      onReworkPrefill={onReworkPrefill}
                      onFollowUpstream={onFollowUpstream}
                      onGoNextStep={onGoNextStep}
                      onChanged={() => {
                        void human.reload();
                        onRefresh();
                      }}
                    />
                  </div>
                )}
              </div>
            </section>
          )}

          {/* 4. 交了什么（带文件是否已产出状态点；点文件原地切本栏「文件」页签；超过 5 份可折叠） */}
          {step.expectedArtifacts.length > 0 && (() => {
            const producedCount = step.expectedArtifacts.filter(
              (rel) => artifactPresent[rel.replace(/[\\/]+$/, "")],
            ).length;
            return (
            <section aria-label="交付物" className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 px-0.5">
                <h3 className="text-micro font-medium text-l3">
                  交了什么 · {producedCount}/{step.expectedArtifacts.length}
                </h3>
                {step.expectedArtifacts.length > ARTIFACTS_FIRST && (
                  <button
                    type="button"
                    onClick={() => setArtifactsExpanded((v) => !v)}
                    className="text-micro text-l4 transition-colors hover:text-l1"
                  >
                    {artifactsExpanded ? "收起" : `展开全部`}
                  </button>
                )}
              </div>
              <ul className="divide-y divide-hairline/40 overflow-hidden rounded-xl border border-hairline/75 bg-inset/20">
                {(artifactsExpanded
                  ? step.expectedArtifacts
                  : step.expectedArtifacts.slice(0, ARTIFACTS_FIRST)
                ).map((rel) => {
                  const normRel = rel.replace(/[\\/]+$/, "");
                  const { dir, name } = splitRelPath(rel);
                  const exists = Boolean(artifactPresent[normRel]);
                  const resolvedRoot = artifactRoots[normRel] ?? null;
                  return (
                    <li key={rel}>
                      <button
                        type="button"
                        onClick={() => onOpenFile(rel, resolvedRoot)}
                        className="group/file flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-hover"
                        title={exists ? `已产出 · 在右栏预览 ${rel}` : `尚未产出 · ${rel}`}
                      >
                        <span
                          className={`size-1.5 shrink-0 rounded-full ${
                            exists ? "bg-ok-text" : "bg-l4/40"
                          }`}
                          aria-hidden="true"
                        />
                        <FileText
                          size={12}
                          strokeWidth={1.8}
                          className={`shrink-0 transition-colors ${
                            exists
                              ? "text-l3 group-hover/file:text-l1"
                              : "text-l4/60 group-hover/file:text-l3"
                          }`}
                          aria-hidden="true"
                        />
                        <span className="min-w-0 flex-1 truncate font-mono text-micro">
                          {dir && <span className="text-l4">{dir}</span>}
                          <span
                            className={`font-medium ${
                              exists
                                ? "text-l2 group-hover/file:text-l1"
                                : "text-l4 group-hover/file:text-l2"
                            }`}
                          >
                            {name}
                          </span>
                        </span>
                        <ChevronRight
                          size={12}
                          strokeWidth={1.8}
                          className="shrink-0 text-l4 opacity-0 transition-opacity group-hover/file:opacity-100"
                          aria-hidden="true"
                        />
                      </button>
                    </li>
                  );
                })}
                {!artifactsExpanded && step.expectedArtifacts.length > ARTIFACTS_FIRST && (
                  <li>
                    <button
                      type="button"
                      onClick={() => setArtifactsExpanded(true)}
                      className="flex w-full items-center justify-center gap-1 px-2.5 py-1.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
                    >
                      <span>其余 {step.expectedArtifacts.length - ARTIFACTS_FIRST} 份文件</span>
                      <ChevronDown size={11} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                  </li>
                )}
              </ul>
            </section>
            );
          })()}

          {/* 5. 这一步的对话（去掉无运行时右侧 24px 空白占位，标题更完整） */}
          {stepChats.length > 0 && onOpenStepChat && (
            <section aria-label="这一步的对话" className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 px-0.5">
                <h3 className="text-micro font-medium text-l3">
                  这一步的对话 · {stepChats.length}
                </h3>
              </div>
              <div className="overflow-hidden rounded-xl border border-hairline/75 bg-inset/20">
                <ul className="divide-y divide-hairline/40">
                  {stepChats.slice(0, stepChatsShown).map((c) => {
                    const activeDot = c.dot && c.dot !== "idle" ? c.dot : null;
                    return (
                      <li key={c.key}>
                        <button
                          type="button"
                          onClick={() => onOpenStepChat(c.key)}
                          className="flex h-8 w-full items-center gap-2 px-2.5 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
                          title={`${c.fullTitle ?? c.title}${c.updatedAt ? ` · ${absTime(c.updatedAt)}` : ""}`}
                        >
                          <span className="ccode-rail-fade min-w-0 flex-1">{c.title}</span>
                          {c.updatedAt && (
                            <span className="shrink-0 text-micro tabular-nums text-l4">
                              {relTime(c.updatedAt)}
                            </span>
                          )}
                          {activeDot && (
                            <span className="flex shrink-0 items-center justify-center">
                              <RunCaret state={activeDot} />
                            </span>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
                {stepChats.length > stepChatsShown && (
                  <button
                    type="button"
                    onClick={() => setStepChatsShown((n) => n + STEP_CHATS_MORE)}
                    title={`还有 ${stepChats.length - stepChatsShown} 段`}
                    className="flex h-7 w-full items-center justify-center border-t border-hairline/40 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
                  >
                    显示更多
                  </button>
                )}
              </div>
            </section>
          )}

          {/* 6. K5 订阅库检索式清单（单卡分栏切换 WoS / Embase / Scopus，节省 ~240px 高度） */}
          {subscriptionQueries && subscriptionQueries.length > 0 && (
            <RetrievalQueryCard queries={subscriptionQueries} onImportRis={onImportRis} />
          )}

          {/* 7. 任务书与要求（默认折叠成摘要行 + 右上直达「预览草稿」，展开看清洗后的简报与全部已定方向） */}
          {(step.brief.trim() || decidedItems.length > 0) && (
            <section
              aria-label="任务书与已定方向"
              className="overflow-hidden rounded-xl border border-hairline/75 bg-inset/20"
            >
              <div className="flex items-center justify-between gap-2 px-2.5 py-2">
                <button
                  type="button"
                  aria-expanded={briefOpen}
                  onClick={() => setBriefOpen((v) => !v)}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-micro font-medium text-l2 transition-colors hover:text-l1"
                >
                  <ChevronRight
                    size={12}
                    strokeWidth={1.8}
                    className={`shrink-0 text-l4 transition-transform ${briefOpen ? "rotate-90" : ""}`}
                    aria-hidden="true"
                  />
                  <span className="truncate">任务书与要求</span>
                  {decidedItems.length > 0 && (
                    <span className="shrink-0 rounded bg-inset px-1.5 py-px font-normal text-l4">
                      已定 {decidedItems.length} 项
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    onOpenFile(draftText.trim() ? draftRelPath : "TASK.md", projectRoot)
                  }
                  className="shrink-0 text-micro text-l3 transition-colors hover:text-l1 hover:underline"
                >
                  预览草稿
                </button>
              </div>
              {!briefOpen && decidedItems.length > 0 && (
                <p className="truncate px-2.5 pb-2 pl-6 text-micro text-l4">
                  {decidedItems
                    .slice(0, 3)
                    .map((it) => it.value)
                    .join(" · ")}
                  {decidedItems.length > 3 ? ` · +${decidedItems.length - 3}` : ""}
                </p>
              )}
              {briefOpen && (
                <div className="space-y-2 border-t border-hairline/50 px-2.5 py-2.5">
                  {step.brief.trim() && (
                    <div className="rounded-lg bg-canvas/70 px-2.5 py-2">
                      <p className="text-micro leading-5 text-l2">
                        {readableBrief(step.brief.trim())}
                      </p>
                    </div>
                  )}
                  {decidedItems.length > 0 && (
                    <div className="space-y-1.5">
                      <dl className="space-y-1 text-micro">
                        {decidedItems.map((item) => (
                          <div key={item.key} className="flex items-baseline justify-between gap-3">
                            <dt className="shrink-0 text-l4">{item.label}</dt>
                            <dd className="min-w-0 truncate text-right text-l2" title={item.value}>
                              {item.value}
                            </dd>
                          </div>
                        ))}
                      </dl>
                      {onEditDecisions && (step.decisions?.length ?? 0) > 0 && (
                        <button
                          type="button"
                          onClick={onEditDecisions}
                          className="text-micro text-l3 transition-colors hover:text-l1 hover:underline"
                        >
                          调整本步方向决定
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </section>
          )}

          {/* 8. 底部运行信息卡：连接绑定（直达成员页）+ 工作区 + 安静的事实计数 */}
          <section
            aria-label="工作区与连接绑定"
            className="rounded-xl border border-hairline/70 bg-inset/20 px-2.5 py-2 text-micro"
          >
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="shrink-0 text-l4">干活连接</span>
                <button
                  type="button"
                  onClick={onOpenMembersTab}
                  className="group/conn flex min-w-0 items-center gap-1 text-right font-medium text-l2 transition-colors hover:text-l1"
                  title={`去成员页调整绑定（来源：${
                    effectiveSource === "task"
                      ? "单独指定"
                      : effectiveSource === "member"
                        ? "本成员专属"
                        : "跟随项目默认"
                  }）`}
                >
                  <span className="truncate">{launchText(effectiveLaunch, profiles)}</span>
                  <ChevronRight
                    size={11}
                    strokeWidth={1.8}
                    className="shrink-0 text-l4 group-hover/conn:text-l1"
                    aria-hidden="true"
                  />
                </button>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="shrink-0 text-l4">绑定来源</span>
                <span className="truncate text-l3">
                  {effectiveSource === "task"
                    ? "单独指定"
                    : effectiveSource === "member"
                      ? "本成员专属"
                      : "跟随项目默认"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="shrink-0 text-l4">工作区</span>
                <span className="truncate font-mono text-l3">
                  {workspace ? workspace.branch : `未开工（${step.workspaceName}）`}
                </span>
              </div>
            </div>
            {factLine && (
              <p
                aria-label="工位事实计数"
                className="mt-2 border-t border-hairline/50 pt-1.5 text-micro tabular-nums text-l4"
              >
                {factLine}
              </p>
            )}
          </section>
        </div>
      )}
    </aside>
  );
}
