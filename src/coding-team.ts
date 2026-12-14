/**
 * 编程团项目页（docs/design-team-project-shell.md §4.1–4.2，2026-12-03 用户「都按推荐定」）的纯逻辑：
 * - 开工单的分支名：项目助手建议的合法就用，否则按标题起一个，人在卡片上还能改；
 * - 车道条与右栏概况：每棵工作树此刻怎样（在做 / 等你确认 / 做完等你看改动 / 闲着），合并冲突单列进「要你」；
 * - 派出去的开工单走到哪了（卡片上那一行、派活回音的阶段）。
 * 全取 coding_overview 与开着的对话，不另记状态；合并、推送、开 PR 只给按钮，不自动做（agent-workbench.md §5.4）。
 * 配 tests/coding-team.test.ts。
 */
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



export interface LaneLive {
  attention: "done" | "working" | "confirm" | null;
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
