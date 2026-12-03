import { useRef, useState } from "react";
import {
  Briefcase,
  Check,
  ChevronDown,
  FileText,
  FolderOpen,
  FolderTree,
  MoreHorizontal,
  PanelRightClose,
  Play,
  Settings,
  SquareTerminal,
  Users,
  X,
} from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import type { GroupMemberDto } from "../project-group";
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
import { useHumanTasks, RegisterOfferRow } from "./HumanTasksList";
import ProjectFilePreview from "./ProjectFilePreview";
import RunCaret from "./RunCaret";
import type { RunCaretState } from "../run-caret";
import { absTime, relTime } from "../rel-time";
import {
  Checkbox,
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
  updatedAt: string | null;
  dot: RunCaretState | null;
};

/** 先列几段，「显示更多」每次多列几段（同侧栏对话列表的节奏） */
const STEP_CHATS_FIRST = 5;
const STEP_CHATS_MORE = 10;

const LIT_SOURCE_OPTIONS: { id: string; label: string; hint: string }[] = [
  { id: "search", label: "联网检索", hint: "从数据库/接口新检索并筛选" },
  { id: "zotero", label: "Zotero 库", hint: "读取本地 Zotero 已有文库" },
  { id: "folder", label: "本地文件夹", hint: "直接读你放进来的 PDF / 题录" },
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
  onSelectTab,
  onCloseFileTab,
  onCollapse,
  onOpenFile,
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
  onSelectTab: (tab: OwnerRightTab) => void;
  onCloseFileTab: () => void;
  onCollapse: () => void;
  onOpenFile: (relPath: string) => void;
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
}) {
  const [manualOpen, setManualOpen] = useState(false);
  const [stepChatsShown, setStepChatsShown] = useState(STEP_CHATS_FIRST);
  const [litSaving, setLitSaving] = useState(false);
  const asideRef = useRef<HTMLElement>(null);

  const human = useHumanTasks({
    projectPath: projectRoot,
    stepName: step.name,
    containerRef: asideRef,
    onChanged: onRefresh,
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

  const previewBaseRoot = workspace?.worktreePath ?? projectRoot;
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

          {previewRelPath && (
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
                title={previewRelPath}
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

      {activeTab === "file" && previewRelPath ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex items-center gap-2 border-b border-hairline bg-inset/50 px-3 py-1.5">
            <span className="min-w-0 flex-1 truncate font-mono text-micro text-l2" title={previewRelPath}>
              {previewRelPath}
            </span>
          </div>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <ProjectFilePreview
              key={`${previewBaseRoot}:${previewRelPath}`}
              path={absUnderRoot(previewBaseRoot, previewRelPath)}
              root={previewBaseRoot}
              hideFileName
            />
          </div>
        </div>
      ) : (
        <div className="ccode-rail-scroll min-h-0 flex-1 space-y-4 overflow-auto px-3 py-3 text-xs">
          {/* 1. 前置条件（R1：确定文献来源等前置前提放最前） */}
          {step.asksLitSource && (
            <section aria-label="确定文献来源">
              <h3 className="mb-1.5 text-micro font-medium text-l3">前置 · 文献来源</h3>
              <div className="grid grid-cols-3 gap-1 rounded-lg bg-inset p-0.5">
                {LIT_SOURCE_OPTIONS.map((opt) => {
                  const selected = litSource === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={litSaving}
                      title={opt.hint}
                      onClick={() => void pickLitSource(opt.id)}
                      className={`h-6 rounded-md px-1.5 text-micro transition-colors ${
                        selected
                          ? "bg-seg-sel font-medium text-l1"
                          : "text-l3 hover:text-l1"
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {/* 1.5 待办箱（P1b §7.2–7.3：有待办才占位，支持一键同类合轮处理） */}
          {pendingInbox.length > 0 && (
            <section aria-label="负责人待办箱">
              <div className="mb-1.5 flex items-center justify-between gap-2">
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
                          ? "这一步还有待评审的成果，请先保存或退回修改后再开待办轮"
                          : inboxBatch.deferredCount > 0
                            ? `${inboxBatch.label}（其余 ${inboxBatch.deferredCount} 件异类待办留在下一轮，防混改）`
                            : inboxBatch.label
                    }
                    className={`${secondaryActionClass} !h-6 !px-2 !text-micro disabled:opacity-50`}
                  >
                    <Play size={11} strokeWidth={2} className="mr-1" aria-hidden="true" />
                    {runningInbox
                      ? "正在开轮…"
                      : `处理待办（${inboxBatch.items.length} 件）`}
                  </button>
                )}
              </div>
              <ul className="space-y-1.5">
                {pendingInbox.slice(0, 6).map((item) => (
                  <li
                    key={item.id}
                    data-inbox-item={item.id}
                    className="ccode-well rounded-lg px-2.5 py-2 text-micro"
                  >
                    <div className="flex items-center justify-between gap-1.5 text-l4">
                      <span>{inboxSourceLabel(item.source)}</span>
                      <span className="rounded bg-inset px-1 py-px text-l3">
                        {inboxKindLabel(item.kind)}
                      </span>
                    </div>
                    <p className="mt-1 leading-4 text-l1">{item.summary}</p>
                  </li>
                ))}
                {pendingInbox.length > 6 && (
                  <li className="text-micro text-l4">
                    另有 {pendingInbox.length - 6} 件待办排队中
                  </li>
                )}
              </ul>
              {inboxBatch && inboxBatch.deferredCount > 0 && (
                <p className="mt-1 text-micro text-l4">
                  {inboxBatch.experimentSingleOnly
                    ? "实验步每次只处理 1 件，不自动合轮。"
                    : `本轮先合并同类 ${inboxBatch.items.length} 件，其余 ${inboxBatch.deferredCount} 件留作下一轮。`}
                </p>
              )}
            </section>
          )}

          {/* 2. 要你 */}
          <section aria-label="工位待你处理">
            <h3 className="mb-1.5 text-micro font-medium text-l3">
              要你{todoCount > 0 ? ` · ${todoCount}` : ""}
            </h3>
            {todoCount === 0 && (human.states ?? []).length === 0 ? (
              <p className="text-xs text-l4">这一步目前没有要你拍板或补交的事项</p>
            ) : (
              <div className="space-y-1.5">
                {(member.state === "review" || member.state === "conflict") && member.workspaceId && (
                  <div className="ccode-well flex items-center justify-between gap-2 rounded-lg px-2.5 py-2">
                    <span className="text-xs font-medium text-l1">
                      {member.state === "conflict" ? "合并前有冲突待解决" : "成果已交回，等你审"}
                    </span>
                    <button
                      type="button"
                      onClick={onOpenReview}
                      className={`${secondaryActionClass} !h-6 !px-2 !text-micro`}
                    >
                      {member.state === "conflict" ? "去处理" : "去评审"}
                    </button>
                  </div>
                )}
                {member.helpOpen > 0 && (
                  <div className="ccode-well flex items-center justify-between gap-2 rounded-lg px-2.5 py-2">
                    <span className="text-xs text-l1">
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
                  <div className="ccode-well rounded-lg px-2.5 py-2 text-micro text-l2">
                    还有 <strong className="font-medium text-l1">{unanswered.length}</strong> 项前置决定未拍板，可在左侧决策卡一键选定。
                  </div>
                )}
                {(human.states ?? []).length > 0 && (
                  <ul className="space-y-1" aria-label="人工事项清单">
                    {(human.states ?? []).map((item) => (
                      <li
                        key={item.title}
                        data-human-task={item.title}
                        className={`flex items-start gap-2 rounded-lg border px-2.5 py-1.5 ${
                          human.dropHover === item.title
                            ? "border-cta-bd bg-hover"
                            : "border-hairline bg-canvas"
                        }`}
                      >
                        <Checkbox
                          checked={item.done}
                          disabled={human.busyTitle === item.title}
                          onChange={(checked) => void human.toggle(item, checked)}
                          className="mt-0.5"
                        />
                        <div className="min-w-0 flex-1">
                          <p
                            className={`text-xs leading-4 ${
                              item.done ? "text-l4 line-through" : "text-l1"
                            }`}
                          >
                            {item.title}
                            {item.optional && (
                              <span className="ml-1 text-micro text-l4">可选</span>
                            )}
                          </p>
                          {item.target && !item.done && (
                            <button
                              type="button"
                              onClick={() => void human.pickFile(item.title)}
                              className="mt-1 text-micro text-cta hover:underline"
                            >
                              导入文件 → {item.target}
                            </button>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
                {human.registerOffer && (
                  <RegisterOfferRow
                    destRels={human.registerOffer.destRels}
                    onRegister={() => void human.registerOffered()}
                    onDismiss={human.dismissRegisterOffer}
                  />
                )}
              </div>
            )}
          </section>

          {/* 3. 在做 */}
          {isRunning && (
            <section aria-label="正在执行">
              <h3 className="mb-1.5 text-micro font-medium text-l3">在做</h3>
              <div className="ccode-well flex items-center justify-between gap-2 rounded-lg px-2.5 py-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <RunCaret state={member.state === "confirm" ? "confirm" : "working"} />
                  <span className="truncate text-xs font-medium text-l1">
                    {member.state === "confirm" ? "等你确认终端操作" : "正在干活"}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={onOpenTerminal}
                    className={`${inlineActionClass} !h-6 !px-2 !text-micro`}
                  >
                    看终端
                  </button>
                  {onStopRunning && (
                    <button
                      type="button"
                      onClick={onStopRunning}
                      className={`${ghostActionClass} !h-6 !px-1.5 !text-micro`}
                    >
                      停下
                    </button>
                  )}
                </div>
              </div>
            </section>
          )}

          {/* 4. 交了什么（点文件原地切本栏「文件」页签） */}
          {step.expectedArtifacts.length > 0 && (
            <section aria-label="交付物">
              <h3 className="mb-1.5 text-micro font-medium text-l3">
                交了什么 · {step.expectedArtifacts.length}
              </h3>
              <ul className="space-y-1">
                {step.expectedArtifacts.map((rel) => (
                  <li key={rel}>
                    <button
                      type="button"
                      onClick={() => onOpenFile(rel)}
                      className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
                      title={`在右栏预览 ${rel}`}
                    >
                      <FileText size={12} strokeWidth={1.8} className="shrink-0 text-l4" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate font-mono text-micro">{rel}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {/* 4.5 这一步的对话：带流程的项目侧栏不按步骤列对话（§22.2），这一步以前的对话从这里点开 */}
          {stepChats.length > 0 && onOpenStepChat && (
            <section aria-label="这一步的对话">
              <h3 className="mb-1.5 text-micro font-medium text-l3">这一步的对话</h3>
              <ul className="space-y-0.5">
                {stepChats.slice(0, stepChatsShown).map((c) => (
                  <li key={c.key}>
                    <button
                      type="button"
                      onClick={() => onOpenStepChat(c.key)}
                      className="flex h-7 w-full items-center gap-1.5 rounded-md pl-2 pr-0.5 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
                      title={`${c.title}${c.updatedAt ? ` · ${absTime(c.updatedAt)}` : ""}`}
                    >
                      <span className="ccode-rail-fade min-w-0 flex-1">{c.title}</span>
                      {c.updatedAt && <span className="shrink-0 text-micro text-l4">{relTime(c.updatedAt)}</span>}
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center">
                        {c.dot && c.dot !== "idle" && <RunCaret state={c.dot} />}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
              {stepChats.length > stepChatsShown && (
                <button
                  type="button"
                  onClick={() => setStepChatsShown((n) => n + STEP_CHATS_MORE)}
                  title={`还有 ${stepChats.length - stepChatsShown} 段`}
                  className="flex h-6 items-center rounded-md pl-2 pr-2 text-left text-micro text-l3 hover:bg-hover hover:text-l1"
                >
                  显示更多
                </button>
              )}
            </section>
          )}

          {/* 5. 任务书与长期要求（含 K6 已定方向总表） */}
          <section aria-label="任务书与已定方向">
            <div className="mb-1.5 flex items-center justify-between">
              <h3 className="text-micro font-medium text-l3">任务书与要求</h3>
              <button
                type="button"
                onClick={() => onOpenFile(draftText.trim() ? draftRelPath : "TASK.md")}
                className="text-micro text-l3 hover:text-l1 hover:underline"
              >
                预览草稿
              </button>
            </div>
            {step.brief.trim() && (
              <div className="rounded-lg bg-inset/50 px-2.5 py-2">
                <p className="line-clamp-4 text-micro leading-5 text-l2">
                  {step.brief.trim()}
                </p>
              </div>
            )}
            {decidedItems.length > 0 && (
              <ul className="mt-2 space-y-1">
                {decidedItems.slice(0, 6).map((item) => (
                  <li
                    key={item.key}
                    className="flex items-start gap-1.5 text-micro text-l3"
                  >
                    <Check size={11} strokeWidth={2} className="mt-0.5 shrink-0 text-ok-text" aria-hidden="true" />
                    <span className="min-w-0 flex-1">
                      <span className="text-l4">{item.label}：</span>
                      <span className="text-l2">{item.value}</span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* 5.5 K5 订阅库检索式清单（检索步专用） */}
          {subscriptionQueries && subscriptionQueries.length > 0 && (
            <RetrievalQueryCard queries={subscriptionQueries} onImportRis={onImportRis} />
          )}

          {/* 6. 工作区与成员绑定 */}
          <section aria-label="工作区与连接绑定" className="border-t border-hairline pt-3">
            <div className="space-y-1.5 text-micro text-l3">
              {factLine && (
                <p aria-label="工位事实计数" className="rounded-md bg-inset/60 px-2 py-1 text-l2">
                  {factLine}
                </p>
              )}
              <div className="flex items-center justify-between gap-2">
                <span>当前连接</span>
                <button
                  type="button"
                  onClick={onOpenMembersTab}
                  className="truncate font-medium text-l2 hover:text-l1 hover:underline"
                  title="去成员页调整这一步和子任务的连接绑定"
                >
                  {launchText(effectiveLaunch, profiles)}
                </button>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span>来源</span>
                <span className="text-l4">
                  {effectiveSource === "task"
                    ? "本成员子任务覆写"
                    : effectiveSource === "member"
                      ? "本成员专属"
                      : "跟随项目默认"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span>工作区</span>
                <span className="truncate font-mono text-l4">
                  {workspace ? workspace.branch : `未开工（${step.workspaceName}）`}
                </span>
              </div>
              {member.staleUpstream && (
                <p className="rounded bg-warn-bg/60 px-2 py-1 text-warn-text">
                  上游「{member.staleUpstream}」有新保存，建议跟进更新
                </p>
              )}
            </div>
          </section>

          {/* 7. ⋯ 我自己来（保留全部既有手动动作，绝不丢功能） */}
          <section aria-label="手动操作" className="border-t border-hairline pt-2.5">
            <button
              type="button"
              aria-expanded={manualOpen}
              onClick={() => setManualOpen((v) => !v)}
              className="flex w-full items-center justify-between rounded-md px-1.5 py-1 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
            >
              <span className="inline-flex items-center gap-1.5">
                <MoreHorizontal size={13} strokeWidth={1.8} aria-hidden="true" />
                <span>我自己来</span>
              </span>
              <ChevronDown
                size={12}
                strokeWidth={1.8}
                className={`transition-transform ${manualOpen ? "rotate-180" : ""}`}
                aria-hidden="true"
              />
            </button>
            {manualOpen && (
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {!workspace ? (
                  <button type="button" onClick={onOpenKickoff} className={inlineActionClass}>
                    <Play size={12} strokeWidth={1.8} className="mr-1" aria-hidden="true" />
                    弹层开工
                  </button>
                ) : (
                  <>
                    <button type="button" onClick={onContinueStep} className={inlineActionClass}>
                      继续这一步
                    </button>
                    <button type="button" onClick={onFreshRound} className={inlineActionClass}>
                      新开一轮
                    </button>
                  </>
                )}
                <button type="button" onClick={onOpenTerminal} className={inlineActionClass}>
                  <SquareTerminal size={12} strokeWidth={1.8} className="mr-1" aria-hidden="true" />
                  打开终端
                </button>
                <button type="button" onClick={onOpenConsult} className={inlineActionClass}>
                  <Users size={12} strokeWidth={1.8} className="mr-1" aria-hidden="true" />
                  请大家研讨
                </button>
                {workspace && (
                  <button
                    type="button"
                    onClick={() =>
                      void invoke("reveal_in_file_manager", { path: workspace.worktreePath }).catch(
                        () => {},
                      )
                    }
                    className={inlineActionClass}
                  >
                    <FolderOpen size={12} strokeWidth={1.8} className="mr-1" aria-hidden="true" />
                    打开文件夹
                  </button>
                )}
                {onRequestChrome && (
                  <>
                    <button
                      type="button"
                      onClick={() => onRequestChrome("editor")}
                      className={inlineActionClass}
                    >
                      编辑流程
                    </button>
                    <button
                      type="button"
                      onClick={() => onRequestChrome("settings")}
                      className={inlineActionClass}
                    >
                      <Settings size={12} strokeWidth={1.8} className="mr-1" aria-hidden="true" />
                      项目设置
                    </button>
                  </>
                )}
                <button type="button" onClick={onClearDm} className={ghostActionClass}>
                  清空私聊问答
                </button>
              </div>
            )}
          </section>
        </div>
      )}
    </aside>
  );
}
