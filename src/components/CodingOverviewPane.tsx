import type { CodingLaneItem, CodingNeedYou, CodingOverview } from "../coding-team";
import { todayUsageLine, type TodayUsage } from "../project-group";
import OverviewAside from "./OverviewAside";
import RunCaret from "./RunCaret";
import { secondaryActionClass } from "./PageFrame";

/**
 * 编程页右栏概况（docs/design-team-project-shell.md §4.1）：与项目群、目标页同一个外壳和段落样子，
 * 按「要你 / 在做 / 闲着」排，没内容的段不占位；末尾一行基准分支与今天花费。数据全取 coding_overview 与开着的对话。
 */
export default function CodingOverviewPane({
  projectRoot,
  baseBranch,
  overview,
  todayUsage,
  onCollapse,
  onNeedYou,
  onOpenLane,
  onOpenAll,
}: {
  projectRoot: string;
  baseBranch: string;
  overview: CodingOverview;
  todayUsage: TodayUsage | null;
  onCollapse: () => void;
  onNeedYou: (item: CodingNeedYou) => void;
  onOpenLane: (item: CodingLaneItem) => void;
  onOpenAll: () => void;
}) {
  const row = (it: CodingLaneItem, muted = false) => (
    <li key={it.path}>
      <button
        type="button"
        onClick={() => onOpenLane(it)}
        className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-hover"
        title={`${it.name} · ${it.branch}\n${it.statusLabel}\n点击进这条分支的对话`}
      >
        <span className="min-w-0 flex-1">
          <span className={`block truncate text-xs ${muted ? "text-l3" : "font-medium text-l1"}`}>{it.name}</span>
          <span className="block truncate text-micro text-l4">{it.statusLabel}</span>
        </span>
        {it.caret && <RunCaret state={it.caret} />}
      </button>
    </li>
  );
  const empty = overview.needYou.length === 0 && overview.running.length === 0 && overview.idle.length === 0;

  return (
    <OverviewAside
      ariaLabel="编程概况"
      projectRoot={projectRoot}
      todoCount={overview.needYou.length}
      activeTab="overview"
      onSelectTab={() => {}}
      onCollapse={onCollapse}
    >
      <section aria-label="要你处理">
        <h3 className="mb-1.5 text-micro font-medium text-l3">
          要你{overview.needYou.length > 0 ? ` · ${overview.needYou.length}` : ""}
        </h3>
        {overview.needYou.length === 0 ? (
          <p className="text-xs text-l4">现在没有要你做的</p>
        ) : (
          <ul className="space-y-1.5">
            {overview.needYou.map((item) => (
              <li key={item.key} className="ccode-well flex items-start gap-2 rounded-lg px-2.5 py-2">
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
        )}
      </section>

      {overview.running.length > 0 && (
        <section aria-label="正在做的分支">
          <h3 className="mb-1.5 text-micro font-medium text-l3">在做 · {overview.running.length}</h3>
          <ul className="space-y-1">{overview.running.map((it) => row(it))}</ul>
        </section>
      )}

      {overview.idle.length > 0 && (
        <section aria-label="闲着的分支">
          <h3 className="mb-1.5 text-micro font-medium text-l3">闲着 · {overview.idle.length}</h3>
          <ul className="space-y-1">{overview.idle.map((it) => row(it, true))}</ul>
        </section>
      )}

      {empty && (
        <p className="text-xs text-l4">
          还没有分支在做。在中间说一句要改什么，项目助手起草开工单，你点「开分支开工」就从 {baseBranch || "基准"} 开一条分支来做。
        </p>
      )}

      <div className="space-y-1 px-0.5">
        <button type="button" onClick={onOpenAll} className="text-micro text-l3 hover:text-l1 hover:underline">
          看全部分支与工作树
        </button>
        {todayUsage && (
          <p
            className="text-micro text-l4"
            title="与用量页同一口径：本项目今天各段对话的用量，各条分支的对话与项目助手都算在内；订阅账号不按量计费"
          >
            {todayUsageLine(todayUsage)}
          </p>
        )}
      </div>
    </OverviewAside>
  );
}
