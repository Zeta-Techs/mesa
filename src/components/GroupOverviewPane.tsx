import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, MessageSquare } from "lucide-react";
import {
  type GroupMemberDto,
  type GroupOverviewDto,
  type GroupThreadSummaryDto,
  type GroupTodoItemDto,
  type TodayUsage,
  todayUsageLine,
} from "../project-group";
import { specialistStatusText, type SpecialistTaskDto } from "../p5-group";
import RunCaret from "./RunCaret";
import { compactPrimaryActionClass, ghostActionClass, secondaryActionClass } from "./PageFrame";
import OverviewAside, { type OverviewRightTab } from "./OverviewAside";

export type GroupRightTab = OverviewRightTab;


/**
 * 项目群右栏（对齐 2026-12-01 方案 D 统一右侧栏语法，拍板第 67 条）：
 * - 顶栏动态页签：`概况 [要你角标]` + 按需打开的 `文件 [×]` + 固定右缘收起钮；
 * - 资料卡 / 动作行点开的文件直接在同一个右栏切到「文件」页签，不再外叠 `#ccode-assistant-dock`；
 * - 概况按「要你 / 在做 / 排着 / 在办的线程」四段排，没内容的段不占位（R2）。
 */
export default function GroupOverviewPane({
  overview,
  activeTab,
  previewRelPath,
  onSelectTab,
  onCloseFileTab,
  onCollapse,
  onTodoAction,
  onOpenThread,
  onOpenConsult,
  onOpenStep,
  onOpenMembersTab,
  onOpenMemberTerminal,
  onContinueResume,
  onDismissResumes,
  onResolvePendingOrder,
  onReviewSpecialistTask,
  onRetrySpecialistTask,
  onCompleteSpecialistTask,
  onStopSpecialistTask,
  launchingSpecialistIds,
  delegBusy = false,
  closeoutSection,
  todayUsage = null,
}: {
  overview: GroupOverviewDto;
  /** 本项目今天的用量（附录 C.7）；没用过为 null */
  todayUsage?: TodayUsage | null;
  activeTab: GroupRightTab;
  previewRelPath: string | null;
  onSelectTab: (tab: GroupRightTab) => void;
  onCloseFileTab: () => void;
  onCollapse: () => void;
  onTodoAction: (todo: GroupTodoItemDto) => void;
  onOpenThread: (threadId: string) => void;
  onOpenConsult?: (consultId: string) => void;
  onOpenStep: (stepIndex: number) => void;
  onOpenMembersTab?: () => void;
  onOpenMemberTerminal?: (member: GroupMemberDto) => void;
  onContinueResume?: () => void;
  onDismissResumes?: () => void;
  onResolvePendingOrder?: (orderId: string, approve: boolean) => void;
  onReviewSpecialistTask?: (goalTaskId: string) => void;
  onRetrySpecialistTask?: (task: SpecialistTaskDto) => void;
  onCompleteSpecialistTask?: (task: SpecialistTaskDto) => void;
  onStopSpecialistTask?: (task: SpecialistTaskDto) => void;
  launchingSpecialistIds?: ReadonlySet<string>;
  delegBusy?: boolean;
  /** 已有保存步时的完结文件与收尾折叠区 */
  closeoutSection?: ReactNode;
}) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const workingMembers = overview.members.filter(
    (m) => m.state === "working" || m.state === "open",
  );
  const activeSpecialistTasks = (overview.specialistTasks ?? []).filter(
    (t) => t.status === "active",
  );
  const pendingInboxMembers = overview.members.filter(
    (m) => (m.inboxPendingCount ?? 0) > 0,
  );
  const pendingOrders = overview.pendingOrders ?? [];
  const totalTodoCount =
    overview.todoCount + pendingOrders.length + overview.pendingResumes.length;
  const isFreshTeam =
    overview.members.length > 0 &&
    overview.members.every((m) => m.state === "idle" && !m.saved) &&
    overview.activeThreads.length === 0 &&
    overview.archivedThreads.length === 0 &&
    activeSpecialistTasks.length === 0 &&
    pendingInboxMembers.length === 0;

  // 从在办线程里整理「排着」的步骤（带排队原因）
  const queuedItems: {
    key: string;
    thread: GroupThreadSummaryDto;
    shortName: string;
    avatar: string;
    reason: string;
  }[] = [];
  for (const t of overview.activeThreads) {
    for (const s of t.steps) {
      if (s.status !== "queued") continue;
      queuedItems.push({
        key: `${t.id}:${s.stepName}`,
        thread: t,
        shortName: s.shortName,
        avatar: s.avatar,
        reason: s.queueReason || "等上游保存后接着走",
      });
    }
  }

  return (
    <OverviewAside
      ariaLabel="项目群概况与文件"
      projectRoot={overview.projectRoot}
      todoCount={totalTodoCount}
      activeTab={activeTab}
      previewRelPath={previewRelPath}
      onSelectTab={onSelectTab}
      onCloseFileTab={onCloseFileTab}
      onCollapse={onCollapse}
    >
      {/* 1. 要你（含实时待确认/评审、重启后待续走、清单外待批委派单） */}
      <section aria-label="要你处理" className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="text-micro font-medium text-l3">
            要你{totalTodoCount > 0 ? ` · ${totalTodoCount}` : ""}
          </h3>
        </div>
        {overview.pendingResumes.length > 0 && (
          <div
            aria-label="重启后待续走确认"
            className="ccode-well rounded-lg border border-warn-text/30 px-2.5 py-2"
          >
            <p className="text-xs font-medium text-l1">
              上次离开前有 {overview.pendingResumes.length} 件待接着走
            </p>
            <ul className="mt-1 space-y-0.5 text-micro text-l3">
              {overview.pendingResumes.slice(0, 3).map((r) => (
                <li key={r.key} className="truncate">
                  · {r.summary}
                </li>
              ))}
            </ul>
            <div className="mt-1.5 flex items-center gap-1.5">
              {onContinueResume && (
                <button
                  type="button"
                  onClick={onContinueResume}
                  className={`${secondaryActionClass} !h-6 !px-2 !text-micro`}
                >
                  继续
                </button>
              )}
              {onDismissResumes && (
                <button
                  type="button"
                  onClick={onDismissResumes}
                  className={`${ghostActionClass} !h-6 !px-1.5 !text-micro`}
                >
                  先不
                </button>
              )}
            </div>
          </div>
        )}
        {pendingOrders.length > 0 && (
          <ul aria-label="等你批准的单" className="space-y-1.5">
            {pendingOrders.map((po) => (
              <li
                key={po.id}
                className="ccode-well rounded-lg border border-warn-text/30 px-2.5 py-2 text-xs"
              >
                <p className="font-medium leading-4 text-l1">
                  {po.fromStep} → {po.toStep}：{po.topics.join("；")}
                </p>
                <p className="mt-0.5 line-clamp-2 text-micro text-l2">原因：{po.reason}</p>
                <p className="mt-0.5 text-micro text-l4">{po.gateReason}</p>
                {onResolvePendingOrder && (
                  <div className="mt-1.5 flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={delegBusy}
                      onClick={() => onResolvePendingOrder(po.id, true)}
                      className={`${compactPrimaryActionClass} !h-6 !px-2 !text-micro`}
                    >
                      发出去
                    </button>
                    <button
                      type="button"
                      disabled={delegBusy}
                      onClick={() => onResolvePendingOrder(po.id, false)}
                      className={`${ghostActionClass} !h-6 !px-1.5 !text-micro`}
                    >
                      不用了
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        {overview.todos.length === 0 && pendingOrders.length === 0 && overview.pendingResumes.length === 0 ? (
          <p className="text-xs text-l4">现在没有要你做的</p>
        ) : overview.todos.length > 0 ? (
          <ul className="space-y-1.5">
            {overview.todos.map((todo) => (
              <li
                key={todo.id}
                className="ccode-well flex items-start gap-2 rounded-lg px-2.5 py-2"
              >
                <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border border-field bg-seg-sel text-micro font-medium text-l1">
                  {todo.stepAvatar ?? "你"}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-medium leading-4 text-l1">{todo.title}</p>
                  <p className="mt-0.5 line-clamp-2 text-micro leading-4 text-l3">
                    {todo.detail}
                  </p>
                  <div className="mt-1.5 flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onTodoAction(todo)}
                      className={`${secondaryActionClass} !h-6 !px-2 !text-micro`}
                    >
                      {todo.actionLabel}
                    </button>
                    {todo.threadId && todo.kind !== "resume" && (
                      <button
                        type="button"
                        onClick={() => onOpenThread(todo.threadId!)}
                        className="text-micro text-l3 hover:text-l1 hover:underline"
                      >
                        看线程
                      </button>
                    )}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      {/* 新建未开工项目：右栏展示紧凑「成员与模型」花名册，点成员直达开工、点右上角去调模型 */}
      {isFreshTeam && (
        <section aria-label="成员与模型" className="space-y-2 border-t border-hairline pt-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-micro font-medium text-l3">
              成员与模型 · {overview.members.length}
            </h3>
            {onOpenMembersTab && (
              <button
                type="button"
                onClick={onOpenMembersTab}
                className="text-micro text-l3 transition-colors hover:text-l1 hover:underline"
              >
                调模型
              </button>
            )}
          </div>
          <ul className="space-y-1">
            {overview.members.map((m) => (
              <li key={m.id}>
                <button
                  type="button"
                  onClick={() => onOpenStep(m.stepIndex)}
                  title={`进入第 ${m.stepN} 步「${m.name}」开工或私聊`}
                  className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-hover"
                >
                  <span className="flex size-5 shrink-0 items-center justify-center rounded-full border border-hairline bg-inset/60 text-micro font-medium text-l2">
                    {m.stepN}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-medium text-l1">{m.name}</p>
                    <p
                      className={`truncate text-micro ${
                        m.connectionLabel ? "text-l3" : "text-l4"
                      }`}
                    >
                      {m.connectionLabel ?? "未指定模型"}
                    </p>
                  </div>
                  <ChevronRight
                    size={12}
                    strokeWidth={1.8}
                    className="shrink-0 text-l4"
                    aria-hidden="true"
                  />
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* 2. 在做（含流程负责人 + 流程外专家/助手单路活） */}
      {(workingMembers.length > 0 || activeSpecialistTasks.length > 0) && (
        <section aria-label="正在做的负责人" className="space-y-1.5">
          <h3 className="text-micro font-medium text-l3">
            在做 · {workingMembers.length + activeSpecialistTasks.length}
          </h3>
          {workingMembers.length > 0 && (
            <ul className="space-y-1">
              {workingMembers.map((m) => (
                <li key={m.id}>
                  <button
                    type="button"
                    onClick={() =>
                      m.liveTabId && onOpenMemberTerminal
                        ? onOpenMemberTerminal(m)
                        : onOpenStep(m.stepIndex)
                    }
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-hover"
                  >
                    <span className="flex size-5 shrink-0 items-center justify-center rounded-full border border-hairline bg-inset text-micro font-medium text-l1">
                      {m.avatar}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-medium text-l1">{m.shortName}</p>
                      <p className="truncate text-micro text-l4">
                        {m.connectionLabel ?? m.stateLabel}
                      </p>
                    </div>
                    <RunCaret state="working" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {activeSpecialistTasks.length > 0 && (
            <ul aria-label="流程外的活" className="space-y-1.5">
              {activeSpecialistTasks.map((task) => (
                <li
                  key={task.id}
                  className="ccode-well rounded-lg border border-hairline px-2.5 py-2 text-xs"
                >
                  <p className="font-medium leading-4 text-l1">
                    {task.ownerName} · {task.title}
                  </p>
                  <p className="mt-0.5 line-clamp-2 text-micro leading-4 text-l2">
                    {task.instructions}
                  </p>
                  {task.deliver && (
                    <p className="mt-0.5 truncate font-mono text-micro text-l4" title={task.deliver}>
                      预期交付：{task.deliver}
                    </p>
                  )}
                  <p
                    className={`mt-1 text-micro ${task.launchError ? "text-err-text" : "text-l3"}`}
                  >
                    {specialistStatusText(task)}
                  </p>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1">
                    {task.goalTaskId && !task.launchError && onReviewSpecialistTask && (
                      <button
                        type="button"
                        disabled={delegBusy}
                        onClick={() => onReviewSpecialistTask(task.goalTaskId!)}
                        className={
                          task.goalStatus === "pending_review"
                            ? `${compactPrimaryActionClass} !h-6 !px-2 !text-micro`
                            : `${secondaryActionClass} !h-6 !px-2 !text-micro`
                        }
                      >
                        去验收
                      </button>
                    )}
                    {task.launchError && onRetrySpecialistTask && (
                      <button
                        type="button"
                        disabled={delegBusy || Boolean(launchingSpecialistIds?.has(task.id))}
                        onClick={() => onRetrySpecialistTask(task)}
                        className={`${secondaryActionClass} !h-6 !px-2 !text-micro`}
                      >
                        重试
                      </button>
                    )}
                    {onCompleteSpecialistTask && (
                      <button
                        type="button"
                        disabled={delegBusy}
                        onClick={() => onCompleteSpecialistTask(task)}
                        className={`${secondaryActionClass} !h-6 !px-2 !text-micro`}
                      >
                        标为完成
                      </button>
                    )}
                    {onStopSpecialistTask && (
                      <button
                        type="button"
                        disabled={delegBusy}
                        onClick={() => onStopSpecialistTask(task)}
                        className={`${ghostActionClass} !h-6 !px-1.5 !text-micro`}
                      >
                        停掉
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {/* 3. 排着与待办（线程里排着接力的步骤 + 负责人待办箱积压，点一下直达私聊处理） */}
      {(queuedItems.length > 0 || pendingInboxMembers.length > 0) && (
        <section aria-label="排着待接力的步骤">
          <h3 className="mb-1.5 text-micro font-medium text-l3">
            排着与待办 · {queuedItems.length + pendingInboxMembers.reduce((sum, m) => sum + (m.inboxPendingCount ?? 0), 0)}
          </h3>
          <ul className="space-y-1">
            {pendingInboxMembers.map((m) => (
              <li key={`inbox:${m.id}`}>
                <button
                  type="button"
                  onClick={() => onOpenStep(m.stepIndex)}
                  className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-hover"
                >
                  <span className="flex size-5 shrink-0 items-center justify-center rounded-full border border-hairline bg-inset text-micro font-medium text-l2">
                    {m.avatar}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-medium text-l1">{m.shortName} · 待办箱</p>
                    <p className="truncate text-micro text-l4">
                      {m.inboxPendingCount} 件待办，点此进私聊处理
                    </p>
                  </div>
                </button>
              </li>
            ))}
            {queuedItems.map((q) => (
              <li key={q.key}>
                <button
                  type="button"
                  onClick={() => onOpenThread(q.thread.id)}
                  className="flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-hover"
                >
                  <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border border-hairline bg-inset text-micro text-l3">
                    {q.avatar}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs text-l2">
                      <span className="font-medium text-l1">{q.shortName}</span>
                      <span className="mx-1 text-l4">·</span>
                      <span>{q.thread.title}</span>
                    </p>
                    <p className="truncate text-micro text-l4">排着：{q.reason}</p>
                  </div>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* 4. 在办的线程 */}
      {overview.activeThreads.length > 0 && (
        <section aria-label="在办的线程">
          <h3 className="mb-1.5 text-micro font-medium text-l3">
            在办的线程 · {overview.activeThreads.length}
          </h3>
          <ul className="space-y-1">
            {overview.activeThreads.map((t) => {
              const doneCount = t.steps.filter(
                (s) => s.status === "done" || s.status === "skipped",
              ).length;
              return (
                <li key={t.id}>
                  <button
                    type="button"
                    onClick={() => onOpenThread(t.id)}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-hover"
                  >
                    <span className="min-w-0 flex-1 truncate text-xs text-l1" title={t.title}>
                      {t.title}
                    </span>
                    <span className="shrink-0 text-micro tabular-nums text-l4">
                      {doneCount}/{t.steps.length}
                    </span>
                    <span
                      className={`shrink-0 text-micro ${
                        t.status === "review"
                          ? "text-warn-text"
                          : t.status === "failed"
                            ? "text-err-text"
                            : "text-l3"
                      }`}
                    >
                      {t.statusLabel}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {/* 5. 定时职责动态（如文献雷达命中） */}
      {(overview.scheduleThreads?.length ?? 0) > 0 && (
        <section aria-label="成员定时职责动态" className="space-y-1.5">
          <h3 className="text-micro font-medium text-l3">
            定时职责动态 · {overview.scheduleThreads!.length}
          </h3>
          <ul className="space-y-1.5">
            {overview.scheduleThreads!.map((st) => (
              <li
                key={`${st.scheduleId}:${st.lastRunAt}`}
                className="ccode-well flex items-start gap-2 rounded-lg px-2.5 py-2 text-xs"
              >
                <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-inset text-micro font-medium text-l1">
                  {st.assigneeAvatar}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium text-l1">
                    {st.assigneeName} · {st.scheduleName}
                    {typeof st.newEntries === "number" && st.newEntries > 0
                      ? `（命中 ${st.newEntries} 篇）`
                      : ""}
                  </p>
                  <p className="mt-0.5 line-clamp-2 text-micro text-l3">{st.summary}</p>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* 6. 完结文件与临时副本收尾（有已保存步时出现） */}
      {closeoutSection}
      {/* 今天花了多少：一行小字，不成段（附录 C.7） */}
      {todayUsage && (
        <p
          className="px-0.5 text-micro text-l4"
          title="与用量页同一口径：本项目今天各段对话的用量，各负责人工作区与项目助手都算在内；订阅账号不按量计费"
        >
          {todayUsageLine(todayUsage)}
        </p>
      )}
      {/* 5. 历史记录（已收起线程 + 群里研讨，默认折叠收成一行，不抢占中间聊天视野） */}
      {(overview.archivedThreads.length > 0 || (overview.consultThreads?.length ?? 0) > 0) && (
        <section aria-label="历史记录" className="border-t border-hairline pt-3">
          <button
            type="button"
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen((v) => !v)}
            className="flex w-full items-center gap-1.5 rounded-md px-1 py-1 text-left text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            {historyOpen ? (
              <ChevronDown size={12} strokeWidth={1.8} aria-hidden="true" />
            ) : (
              <ChevronRight size={12} strokeWidth={1.8} aria-hidden="true" />
            )}
            <span className="min-w-0 flex-1 truncate">
              历史记录
              {overview.archivedThreads.length > 0
                ? ` · 线程 ${overview.archivedThreads.length}`
                : ""}
              {(overview.consultThreads?.length ?? 0) > 0
                ? ` · 研讨 ${overview.consultThreads!.length}`
                : ""}
            </span>
          </button>
          {historyOpen && (
            <div className="mt-1.5 space-y-2">
              {(overview.consultThreads?.length ?? 0) > 0 && (
                <ul className="space-y-1">
                  {overview.consultThreads!.map((c) => (
                    <li key={c.id}>
                      <button
                        type="button"
                        onClick={() => onOpenConsult?.(c.id)}
                        className="flex w-full items-start gap-1.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-hover"
                      >
                        <MessageSquare
                          size={12}
                          strokeWidth={1.8}
                          className="mt-0.5 shrink-0 text-l4"
                          aria-hidden="true"
                        />
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-xs text-l2" title={c.title}>
                            {c.title}
                          </p>
                          <p className="truncate text-micro text-l4">
                            研讨 · {c.answeredCount}/{c.memberCount} 位已答
                          </p>
                        </div>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {overview.archivedThreads.length > 0 && (
                <ul className="space-y-1">
                  {overview.archivedThreads.map((t) => (
                    <li key={t.id}>
                      <button
                        type="button"
                        onClick={() => onOpenThread(t.id)}
                        className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-hover"
                      >
                        <span className="min-w-0 flex-1 truncate text-xs text-l3" title={t.title}>
                          {t.title}
                        </span>
                        <span className="shrink-0 text-micro text-l4">{t.statusLabel}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </section>
      )}
    </OverviewAside>
  );
}
