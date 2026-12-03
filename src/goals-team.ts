/**
 * 办公团（含记过目标的无流程科研）的项目页：顶上目标条 + 中间项目对话 + 右栏概况
 * （docs/design-team-project-shell.md §4.1，2026-12-03 用户「都按推荐定」）。纯逻辑，配 tests/goals-team.test.ts。
 * 只读现有目标记录（task_list），不新增存储。
 */
import type { RunCaretState } from "./run-caret.ts";
import { goalBucket, goalDisplayName, taskStatusLabel, type GoalBucket } from "./project-tasks.ts";

type GoalLike = {
  id: string;
  name: string;
  description?: string | null;
  status: string;
  updatedAt?: string;
};

export interface GoalChip {
  id: string;
  name: string;
  bucket: GoalBucket;
  statusLabel: string;
  /** 运行状态光标：在跑呼吸，轮到你（待验收 / 失败 / 停了）琥珀；没开始、做完不画 */
  caret: RunCaretState | null;
}

/** 目标条排在前面的先要你看：待验收 → 需要处理 → 进行中 → 没开始 → 做完（最近几个） */
const STRIP_ORDER: GoalBucket[] = ["review", "stuck", "running", "open", "done"];

export function goalCaret(status: string): RunCaretState | null {
  const bucket = goalBucket(status);
  if (bucket === "running") return "working";
  if (bucket === "review" || bucket === "stuck") return "confirm";
  return null;
}

function byRecent<T extends GoalLike>(a: T, b: T): number {
  return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
}

/** 条上名字收短：目标名常是一整句，条上只留开头 */
export function shortGoalName(name: string, max = 14): string {
  const clean = name.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

export function goalStripItems<T extends GoalLike>(tasks: readonly T[], doneLimit = 3): GoalChip[] {
  const out: GoalChip[] = [];
  for (const bucket of STRIP_ORDER) {
    let group = tasks.filter((t) => goalBucket(t.status) === bucket).sort(byRecent);
    if (bucket === "done") group = group.slice(0, doneLimit);
    for (const t of group) {
      out.push({
        id: t.id,
        name: goalDisplayName({ name: t.name, description: t.description ?? "" }),
        bucket,
        statusLabel: taskStatusLabel(t.status),
        caret: goalCaret(t.status),
      });
    }
  }
  return out;
}

export interface GoalNeedYou {
  id: string;
  title: string;
  detail: string;
  /** review = 去验收（打开验收面板）；open = 看这个目标（失败 / 停了，在目标详情里重试或接着做） */
  action: "review" | "open";
  actionLabel: string;
}

export interface GoalsOverview {
  needYou: GoalNeedYou[];
  running: GoalChip[];
  notStarted: GoalChip[];
  done: GoalChip[];
  /** 做完的总数（概况只列最近几个） */
  doneTotal: number;
}

export function goalsOverview<T extends GoalLike>(tasks: readonly T[], doneLimit = 5): GoalsOverview {
  const chips = goalStripItems(tasks, Number.MAX_SAFE_INTEGER);
  const needYou: GoalNeedYou[] = [];
  for (const c of chips) {
    if (c.bucket === "review") {
      needYou.push({ id: c.id, title: c.name, detail: "做完了，等你验收", action: "review", actionLabel: "去验收" });
    } else if (c.bucket === "stuck") {
      needYou.push({
        id: c.id,
        title: c.name,
        detail: c.statusLabel === "失败" ? "这一轮出错停下了" : "停下了，还没做完",
        action: "open",
        actionLabel: "看看",
      });
    }
  }
  const done = chips.filter((c) => c.bucket === "done");
  return {
    needYou,
    running: chips.filter((c) => c.bucket === "running"),
    notStarted: chips.filter((c) => c.bucket === "open"),
    done: done.slice(0, doneLimit),
    doneTotal: done.length,
  };
}
