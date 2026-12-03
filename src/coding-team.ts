/**
 * 编程团项目页（docs/design-team-project-shell.md §4.1–4.2，2026-12-03 用户「都按推荐定」）的纯逻辑：
 * - 开工单的分支名：项目助手建议的合法就用，否则按标题起一个，人在卡片上还能改；
 * - 车道条与右栏概况：每棵工作树此刻怎样（在做 / 等你确认 / 做完等你看改动 / 闲着），合并冲突单列进「要你」；
 * - 派出去的开工单走到哪了（卡片上那一行、派活回音的阶段）。
 * 全取 coding_overview 与开着的对话，不另记状态；合并、推送、开 PR 只给按钮，不自动做（agent-workbench.md §5.4）。
 * 配 tests/coding-team.test.ts。
 */
import { caretOfAttention, type RunCaretState } from "./run-caret.ts";
import type { DispatchPhase, DispatchTone } from "./assistant-dispatch.ts";

// ===== 开工单的分支名 =====

/** 分支名哪里不对（与 git check-ref-format 的常见规则一致，后端开分支时还会再查一遍）；没问题为 null */
export function branchNameProblem(name: string): string | null {
  const b = name.trim();
  if (!b) return "分支名不能为空";
  if (/\s/.test(b)) return "分支名里不能有空格";
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f~^:?*[\\]/.test(b) || b.includes("..") || b.includes("@{") || b === "@") {
    return "分支名里不能有 .. ~ ^ : ? * [ \\ 这些字符";
  }
  if (/^[-/.]/.test(b) || /[/.]$/.test(b) || b.endsWith(".lock") || b.includes("//") || b.includes("/.")) {
    return "分支名不能以 - / . 开头、以 / . .lock 结尾，也不能有连续的 /";
  }
  return null;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/**
 * 开工单建议的分支名：项目助手给的合法就用；否则取标题里的英文和数字（「修 README 安装步骤」→ work/readme），
 * 标题全是中文时用 work/月日-时分（同一天派好几张也不撞）。
 */
export function suggestOrderBranch(order: { title: string; branch?: string }, now: Date = new Date()): string {
  const given = order.branch?.trim();
  if (given && !branchNameProblem(given)) return given;
  const words = (order.title.match(/[A-Za-z0-9]+/g) ?? []).map((w) => w.toLowerCase()).slice(0, 4);
  const slug = words.join("-").slice(0, 32).replace(/-+$/, "");
  if (slug) return `work/${slug}`;
  return `work/${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}`;
}

// ===== 车道条与概况 =====

/** 一棵工作树里开着的那段 Agent 对话（只认 Agent，不认 shell） */
export interface LaneLive {
  attention: "done" | "working" | "confirm" | null;
}

export interface CodingTreeInput {
  path: string;
  branch: string;
  isPrimary: boolean;
  dirty: boolean;
  ahead: number;
  behind?: number;
  dirtyCount?: number;
}

export type LaneBucket = "need" | "running" | "idle";

export interface CodingLaneItem {
  path: string;
  branch: string;
  /** 车道名（起过名的用名字，否则分支名） */
  name: string;
  bucket: LaneBucket;
  caret: RunCaretState | null;
  /** 一句话状态（条上悬停、概况第二行） */
  statusLabel: string;
  /** 要你处理的那一下：看改动 / 去看看（进这条分支的对话） */
  action: "changes" | "enter" | null;
  actionLabel: string;
}

function changeLine(t: CodingTreeInput, base: string): string {
  const parts: string[] = [];
  if (t.ahead > 0) parts.push(`比 ${base || "基准"} 多 ${t.ahead} 个提交`);
  if (t.dirty) parts.push(t.dirtyCount ? `${t.dirtyCount} 个文件没提交` : "有没提交的改动");
  return parts.join("，");
}

/** 一棵工作树此刻怎样：在做 > 等你确认 > 做完有提交等你看 > 闲着（没提交的改动写在闲着里，不催你） */
export function laneItem(t: CodingTreeInput, name: string, base: string, live: LaneLive | null): CodingLaneItem {
  const changes = changeLine(t, base);
  const common = { path: t.path, branch: t.branch, name: name || t.branch };
  if (live?.attention === "working") {
    return { ...common, bucket: "running", caret: "working", statusLabel: changes ? `在做 · ${changes}` : "在做", action: null, actionLabel: "" };
  }
  if (live?.attention === "confirm") {
    return { ...common, bucket: "need", caret: "confirm", statusLabel: "停在等你确认", action: "enter", actionLabel: "去看看" };
  }
  if (t.ahead > 0) {
    return { ...common, bucket: "need", caret: "unread", statusLabel: `做完等你看改动：${changes}`, action: "changes", actionLabel: "看改动" };
  }
  return {
    ...common,
    bucket: "idle",
    caret: live ? caretOfAttention(live.attention) : null,
    statusLabel: changes || (live ? "对话开着，还没有改动" : "还没有改动"),
    action: null,
    actionLabel: "",
  };
}

const BUCKET_RANK: Record<LaneBucket, number> = { need: 0, running: 1, idle: 2 };

/** 车道条：主仓那份不上条（它是基准的家）；要你的在前、在做的其次、闲着的最后，同档按名字 */
export function codingLaneItems(
  trees: readonly CodingTreeInput[],
  base: string,
  nameOf: (path: string) => string | null | undefined,
  liveOf: (path: string) => LaneLive | null,
): CodingLaneItem[] {
  return trees
    .filter((t) => !t.isPrimary && t.branch)
    .map((t) => laneItem(t, nameOf(t.path) ?? "", base, liveOf(t.path)))
    .sort((a, b) => BUCKET_RANK[a.bucket] - BUCKET_RANK[b.bucket] || a.name.localeCompare(b.name));
}

export interface CodingNeedYou {
  key: string;
  title: string;
  detail: string;
  /** conflict = 去「全部」里处理合并冲突；changes = 看这条分支的改动；enter = 进这条分支的对话 */
  action: "conflict" | "changes" | "enter";
  actionLabel: string;
  path: string | null;
}

export interface CodingOverview {
  needYou: CodingNeedYou[];
  running: CodingLaneItem[];
  idle: CodingLaneItem[];
}

/** 右栏概况：要你（合并冲突、等你确认、做完等你看改动）/ 在做 / 闲着 */
export function codingOverview(items: readonly CodingLaneItem[], merging: { merging: boolean; base: string }): CodingOverview {
  const needYou: CodingNeedYou[] = [];
  if (merging.merging) {
    needYou.push({
      key: "merge-conflict",
      title: `合并到 ${merging.base || "基准"} 有冲突`,
      detail: "还没合完：解决冲突后提交，或者放弃这次合并",
      action: "conflict",
      actionLabel: "去处理",
      path: null,
    });
  }
  for (const it of items) {
    if (it.bucket !== "need" || !it.action) continue;
    needYou.push({ key: it.path, title: it.name, detail: it.statusLabel, action: it.action, actionLabel: it.actionLabel, path: it.path });
  }
  return {
    needYou,
    running: items.filter((it) => it.bucket === "running"),
    idle: items.filter((it) => it.bucket === "idle"),
  };
}

// ===== 派出去的开工单走到哪了 =====

/**
 * 开工单的进展（卡片上「现在：…」、派活回音的阶段）。派出时分支刚从基准拉出、领先 0 个；baseAhead 是派出时已有的领先数。
 * - 在做 / 停在等你确认：看这棵树里开着的对话；
 * - 做完等你看：多了提交（review）；对话这一轮说完了、改动没提交也算（review），对话关了、改动没提交算停下（stopped）；
 * - 已合并：回音补过「做完」以后又不领先了（accepted）；工作树不在了也收尾（accepted），不再跟。
 */
export function codingDispatchStatus(input: {
  tree: { branch: string; ahead: number; dirty: boolean; dirtyCount?: number } | null;
  base: string;
  baseAhead?: number | null;
  live: LaneLive | null;
  /** 回音已经补过「做完等你看」 */
  reviewedBefore: boolean;
}): { text: string; tone: DispatchTone; phase?: DispatchPhase } {
  const { tree, live } = input;
  const base = input.base || "基准";
  if (!tree) return { text: "工作树不在了（多半已合并并清理）", tone: "idle", phase: "accepted" };
  if (live?.attention === "working") return { text: `在做（分支 ${tree.branch}）`, tone: "live" };
  if (live?.attention === "confirm") return { text: "在做，停在等你确认", tone: "wait" };
  const added = tree.ahead - (input.baseAhead ?? 0);
  const uncommitted = tree.dirty ? (tree.dirtyCount ? `${tree.dirtyCount} 个文件` : "有改动") : "";
  if (added > 0) {
    return {
      text: `做完这一轮：分支 ${tree.branch} 比 ${base} 多 ${tree.ahead} 个提交${uncommitted ? `（还有 ${uncommitted}没提交）` : ""}，等你看改动、合并或开 PR`,
      tone: "done",
      phase: "review",
    };
  }
  if (input.reviewedBefore && tree.ahead === 0 && !tree.dirty) {
    return { text: `已合并到 ${base}`, tone: "idle", phase: "accepted" };
  }
  if (uncommitted) {
    if (live?.attention === "done") return { text: `这一轮说完了：${uncommitted}还没提交，等你看改动`, tone: "done", phase: "review" };
    if (live) return { text: `在改：${uncommitted}还没提交`, tone: "live" };
    return { text: `停下了：${uncommitted}还没提交`, tone: "wait", phase: "stopped" };
  }
  return { text: live ? "对话开着，还没有改动" : "对话关了，还没有改动：点「接着做」再开", tone: "idle" };
}
