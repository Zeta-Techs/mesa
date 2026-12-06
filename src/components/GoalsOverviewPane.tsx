import type { GoalChip, GoalNeedYou, GoalsOverview } from "../goals-team";
import { todayUsageLine, type TodayUsage } from "../project-group";
import OverviewAside from "./OverviewAside";
import RunCaret from "./RunCaret";
import { secondaryActionClass } from "./PageFrame";

/**
 * 目标页右栏概况（docs/design-team-project-shell.md §4.1）：与项目群同一个外壳、同样的段落样子，
 * 按「要你 / 在做 / 没开始 / 做完」排，没内容的段不占位；末尾一行今天花费。数据全取现有目标记录。
 */
export default function GoalsOverviewPane({
  projectRoot,
  overview,
  todayUsage,
  onCollapse,
  onNeedYou,
  onOpenGoal,
  onOpenAll,
}: {
  projectRoot: string;
  overview: GoalsOverview;
  todayUsage: TodayUsage | null;
  onCollapse: () => void;
  onNeedYou: (item: GoalNeedYou) => void;
  onOpenGoal: (goalId: string) => void;
  onOpenAll: () => void;
}) {
  const row = (c: GoalChip, muted = false) => (
    <li key={c.id}>
      <button
        type="button"
        onClick={() => onOpenGoal(c.id)}
        className="flex w-full items-center gap-2 px-2.5 py-2 text-left transition-colors hover:bg-hover"
        title={`${c.name} · ${c.statusLabel}`}
      >
        <span className={`min-w-0 flex-1 truncate text-xs ${muted ? "text-l3" : "font-medium text-l1"}`}>{c.name}</span>
        {c.caret && <RunCaret state={c.caret} />}
      </button>
    </li>
  );
  const empty =
    overview.needYou.length === 0 &&
    overview.running.length === 0 &&
    overview.notStarted.length === 0 &&
    overview.doneTotal === 0;

  return (
    <OverviewAside
      ariaLabel="目标概况"
      projectRoot={projectRoot}
      todoCount={overview.needYou.length}
      activeTab="overview"
      onSelectTab={() => {}}
      onCollapse={onCollapse}
    >
      {overview.needYou.length > 0 && (
        <section aria-label="要你处理" className="space-y-1.5">
          <h3 className="px-0.5 text-micro font-medium text-l3">
            要你 · {overview.needYou.length}
          </h3>
          <ul className="space-y-1.5">
            {overview.needYou.map((item) => (
              <li
                key={item.id}
                className="flex items-start gap-2 rounded-xl border border-warn-text/25 bg-warn-bg/20 px-2.5 py-2"
              >
                <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border border-field bg-seg-sel text-micro font-medium text-l1">
                  你
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-medium leading-4 text-l1" title={item.title}>
                    {item.title}
                  </p>
                  <p className="mt-0.5 line-clamp-2 text-micro leading-4 text-l3">{item.detail}</p>
                  <div className="mt-1.5">
                    <button
                      type="button"
                      onClick={() => onNeedYou(item)}
                      className={`${secondaryActionClass} !h-6 !px-2 !text-micro`}
                    >
                      {item.actionLabel}
                    </button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {overview.running.length > 0 && (
        <section aria-label="正在做的目标" className="space-y-1.5">
          <h3 className="px-0.5 text-micro font-medium text-l3">在做 · {overview.running.length}</h3>
          <ul className="divide-y divide-hairline/40 overflow-hidden rounded-xl border border-hairline/75 bg-inset/20">
            {overview.running.map((c) => row(c))}
          </ul>
        </section>
      )}

      {overview.notStarted.length > 0 && (
        <section aria-label="还没开始的目标" className="space-y-1.5">
          <h3 className="px-0.5 text-micro font-medium text-l3">没开始 · {overview.notStarted.length}</h3>
          <ul className="divide-y divide-hairline/40 overflow-hidden rounded-xl border border-hairline/75 bg-inset/20">
            {overview.notStarted.map((c) => row(c, true))}
          </ul>
        </section>
      )}

      {overview.doneTotal > 0 && (
        <section aria-label="做完的目标" className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 px-0.5">
            <h3 className="text-micro font-medium text-l3">做完 · {overview.doneTotal}</h3>
            {overview.doneTotal > overview.done.length && (
              <button
                type="button"
                onClick={onOpenAll}
                className="text-micro text-l4 transition-colors hover:text-l1 hover:underline"
              >
                看全部
              </button>
            )}
          </div>
          <ul className="divide-y divide-hairline/40 overflow-hidden rounded-xl border border-hairline/75 bg-inset/20">
            {overview.done.map((c) => row(c, true))}
          </ul>
        </section>
      )}

      {empty && (
        <div className="rounded-xl border border-hairline/70 bg-inset/20 px-3 py-2.5 text-xs leading-5 text-l3">
          还没有目标。在中间说一句要做什么，项目助手起草派活单，点「派出去」就会记成目标开始推进。
        </div>
      )}

      <div className="space-y-1 border-t border-hairline/60 px-0.5 pt-2.5">
        <button type="button" onClick={onOpenAll} className="text-micro text-l3 transition-colors hover:text-l1 hover:underline">
          管理全部目标
        </button>
        {todayUsage && (
          <p
            className="text-micro text-l4"
            title="与用量页同一口径：本项目今天各段对话的用量，目标的运行与项目助手都算在内；订阅账号不按量计费"
          >
            {todayUsageLine(todayUsage)}
          </p>
        )}
      </div>
    </OverviewAside>
  );
}
