import test from "node:test";
import assert from "node:assert/strict";
import {
  branchNameProblem,
  codingDispatchStatus,
  codingLaneItems,
  codingOverview,
  laneItem,
  suggestOrderBranch,
} from "../src/coding-team.ts";
import { parseWorkOrder, workOrderBranchMessage } from "../src/project-assistant.ts";
import { echoText } from "../src/assistant-echo.ts";

test("分支名：常见不合法写法给一句人话，合法的放行", () => {
  assert.equal(branchNameProblem("fix/readme-install"), null);
  assert.equal(branchNameProblem("work/修安装"), null);
  assert.equal(branchNameProblem(""), "分支名不能为空");
  assert.equal(branchNameProblem("fix readme"), "分支名里不能有空格");
  assert.match(branchNameProblem("a..b") ?? "", /不能有/);
  assert.match(branchNameProblem("feat:x") ?? "", /不能有/);
  assert.match(branchNameProblem("-x") ?? "", /开头/);
  assert.match(branchNameProblem("x/") ?? "", /结尾/);
  assert.match(branchNameProblem("x.lock") ?? "", /结尾/);
  assert.match(branchNameProblem("a//b") ?? "", /连续/);
});

test("开工单建议的分支名：项目助手给的合法就用，否则取标题英文词，全中文用月日-时分", () => {
  const at = new Date(2026, 11, 4, 9, 5);
  assert.equal(suggestOrderBranch({ title: "随便", branch: "fix/readme-install" }, at), "fix/readme-install");
  assert.equal(suggestOrderBranch({ title: "修 README 的安装步骤", branch: "bad name" }, at), "work/readme");
  assert.equal(suggestOrderBranch({ title: "Add CI cache for Rust build steps" }, at), "work/add-ci-cache-for");
  assert.equal(suggestOrderBranch({ title: "把首页改好看" }, at), "work/1204-0905");
});

const tree = (path: string, branch: string, extra: Partial<{ isPrimary: boolean; dirty: boolean; ahead: number; dirtyCount: number }> = {}) => ({
  path,
  branch,
  isPrimary: false,
  dirty: false,
  ahead: 0,
  ...extra,
});

test("车道：在做 > 等你确认 > 有提交等你看 > 闲着；主仓不上条", () => {
  const live: Record<string, { attention: "done" | "working" | "confirm" | null }> = {
    "/wt/a": { attention: "working" },
    "/wt/b": { attention: "confirm" },
    "/wt/d": { attention: "done" },
  };
  const items = codingLaneItems(
    [
      tree("/repo", "main", { isPrimary: true }),
      tree("/wt/a", "feat/a", { ahead: 1 }),
      tree("/wt/b", "feat/b"),
      tree("/wt/c", "feat/c", { ahead: 2, dirty: true, dirtyCount: 3 }),
      tree("/wt/d", "feat/d", { dirty: true, dirtyCount: 1 }),
      tree("/wt/e", "feat/e"),
    ],
    "main",
    (p) => (p === "/wt/c" ? "修安装步骤" : null),
    (p) => live[p] ?? null,
  );
  assert.deepEqual(
    items.map((i) => [i.branch, i.bucket, i.caret]),
    [
      ["feat/b", "need", "confirm"],
      ["feat/c", "need", "unread"],
      ["feat/a", "running", "working"],
      ["feat/d", "idle", "idle"],
      ["feat/e", "idle", null],
    ],
  );
  const c = items.find((i) => i.branch === "feat/c")!;
  assert.equal(c.name, "修安装步骤");
  assert.equal(c.statusLabel, "做完等你看改动：比 main 多 2 个提交，3 个文件没提交");
  assert.equal(c.action, "changes");
  assert.equal(items.find((i) => i.branch === "feat/d")!.statusLabel, "1 个文件没提交");
  assert.equal(laneItem(tree("/wt/x", "x"), "", "main", null).statusLabel, "还没有改动");
});

test("概况：合并冲突排在要你最前，再是等你确认、等你看改动", () => {
  const items = codingLaneItems(
    [tree("/wt/b", "feat/b"), tree("/wt/c", "feat/c", { ahead: 1 }), tree("/wt/a", "feat/a")],
    "main",
    () => null,
    (p) => (p === "/wt/b" ? { attention: "confirm" } : p === "/wt/a" ? { attention: "working" } : null),
  );
  const o = codingOverview(items, { merging: true, base: "main" });
  assert.deepEqual(
    o.needYou.map((n) => [n.action, n.actionLabel]),
    [
      ["conflict", "去处理"],
      ["enter", "去看看"],
      ["changes", "看改动"],
    ],
  );
  assert.equal(o.needYou[0].title, "合并到 main 有冲突");
  assert.deepEqual(o.running.map((i) => i.branch), ["feat/a"]);
  assert.equal(o.idle.length, 0);
});

test("开工单进展：在做 / 等确认 / 有提交等你看 / 说完了没提交 / 关了没提交 / 已合并 / 工作树没了", () => {
  const t = (ahead: number, dirty = false, dirtyCount?: number) => ({ branch: "work/readme", ahead, dirty, dirtyCount });
  const base = { base: "main", baseAhead: 0, reviewedBefore: false };
  assert.deepEqual(codingDispatchStatus({ ...base, tree: t(0), live: { attention: "working" } }), { text: "在做（分支 work/readme）", tone: "live" });
  assert.equal(codingDispatchStatus({ ...base, tree: t(0), live: { attention: "confirm" } }).tone, "wait");
  const review = codingDispatchStatus({ ...base, tree: t(2, true, 1), live: { attention: "done" } });
  assert.equal(review.phase, "review");
  assert.equal(review.text, "做完这一轮：分支 work/readme 比 main 多 2 个提交（还有 1 个文件没提交），等你看改动、合并或开 PR");
  assert.equal(codingDispatchStatus({ ...base, tree: t(0, true, 2), live: { attention: "done" } }).phase, "review");
  assert.equal(codingDispatchStatus({ ...base, tree: t(0, true, 2), live: { attention: null } }).phase, undefined);
  const stopped = codingDispatchStatus({ ...base, tree: t(0, true, 2), live: null });
  assert.equal(stopped.phase, "stopped");
  assert.equal(stopped.text, "停下了：2 个文件还没提交");
  assert.deepEqual(codingDispatchStatus({ ...base, reviewedBefore: true, tree: t(0), live: null }), {
    text: "已合并到 main",
    tone: "idle",
    phase: "accepted",
  });
  assert.equal(codingDispatchStatus({ ...base, tree: t(0), live: null }).phase, undefined, "没提交过也没改动：不算合并");
  assert.equal(codingDispatchStatus({ ...base, tree: null, live: null }).phase, "accepted");
  // 派出时已有的领先提交不算这件活做完
  assert.equal(codingDispatchStatus({ ...base, baseAhead: 2, tree: t(2), live: null }).phase, undefined);
});

test("编程开工单：「交给：新分支」认成新目标去处，带上建议分支名；首句写明分支、基准与不自己合并", () => {
  const { order } = parseWorkOrder(
    "好的。\n:::派活\n交给：新分支\n标题：修 README 安装步骤\n要做：把安装一节改成 npm ci\n分支：`fix/readme-install`\n怎样算做完：README 里的命令能照着跑通\n:::",
    0,
  );
  assert.ok(order);
  assert.equal(order.target, "goal");
  assert.equal(order.branch, "fix/readme-install");
  const msg = workOrderBranchMessage(order, { branch: "fix/readme-install", base: "main" });
  assert.match(msg, /要做：把安装一节改成 npm ci/);
  assert.match(msg, /怎样算做完：README 里的命令能照着跑通/);
  assert.match(msg, /分支 fix\/readme-install 的独立工作树里（从 main 拉出）/);
  assert.match(msg, /不要自己合并、推送或开 PR/);
});

test("编程开工单的回音：做完说去单子上看改动、合并，停了说接着做，已合并不说话", () => {
  const rec = { target: "goal", step: null, title: "修 README", mode: "branch", taskId: null };
  assert.match(echoText(rec, "review"), /派出去的「修 README」做完这一轮了.*看改动、合并到基准或开 PR/);
  assert.match(echoText(rec, "stopped"), /改动还没提交.*「接着做」/);
  assert.equal(echoText(rec, "accepted"), "");
});
