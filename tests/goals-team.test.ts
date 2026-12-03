import test from "node:test";
import assert from "node:assert/strict";
import { goalCaret, goalStripItems, goalsOverview, shortGoalName } from "../src/goals-team.ts";

const goal = (id: string, status: string, updatedAt = "2026-12-03T10:00:00Z", name = `目标${id}`) => ({
  id,
  name,
  description: "",
  status,
  updatedAt,
});

test("目标条：先要你看的，再在跑的、没开始的，做完的只留最近几个", () => {
  const items = goalStripItems(
    [
      goal("a", "completed", "2026-12-01T00:00:00Z"),
      goal("b", "running"),
      goal("c", "pending_review"),
      goal("d", "pending"),
      goal("e", "failed"),
      goal("f", "completed", "2026-12-03T00:00:00Z"),
      goal("g", "completed", "2026-12-02T00:00:00Z"),
      goal("h", "completed", "2026-11-30T00:00:00Z"),
    ],
    3,
  );
  assert.deepEqual(
    items.map((i) => i.id),
    ["c", "e", "b", "d", "f", "g", "a"],
  );
  assert.equal(items[0].caret, "confirm");
  assert.equal(items[2].caret, "working");
  assert.equal(items[3].caret, null);
});

test("光标：在跑呼吸，待验收、失败、停了轮到你，没开始和做完不画", () => {
  assert.equal(goalCaret("running"), "working");
  assert.equal(goalCaret("pending_review"), "confirm");
  assert.equal(goalCaret("stopped"), "confirm");
  assert.equal(goalCaret("pending"), null);
  assert.equal(goalCaret("completed"), null);
});

test("概况：要你收待验收与失败 / 停了，做完只列最近几个但记总数", () => {
  const o = goalsOverview(
    [
      goal("r", "pending_review"),
      goal("x", "failed"),
      goal("s", "stopped"),
      goal("w", "running"),
      goal("n", "pending"),
      ...Array.from({ length: 7 }, (_, i) => goal(`d${i}`, "completed", `2026-12-0${i + 1}T00:00:00Z`)),
    ],
    5,
  );
  assert.deepEqual(
    o.needYou.map((n) => [n.id, n.action, n.actionLabel]),
    [
      ["r", "review", "去验收"],
      ["x", "open", "看看"],
      ["s", "open", "看看"],
    ],
  );
  assert.equal(o.needYou[1].detail, "这一轮出错停下了");
  assert.deepEqual(o.running.map((c) => c.id), ["w"]);
  assert.deepEqual(o.notStarted.map((c) => c.id), ["n"]);
  assert.equal(o.done.length, 5);
  assert.equal(o.done[0].id, "d6");
  assert.equal(o.doneTotal, 7);
});

test("条上名字收短", () => {
  assert.equal(shortGoalName("把 data 里三份问卷汇总成一页报告并附图", 8), "把 data 里…");
  assert.equal(shortGoalName("  周报  "), "周报");
});
