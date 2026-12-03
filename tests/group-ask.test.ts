import assert from "node:assert/strict";
import test from "node:test";
import { groupAskPrompt, groupTranscript, memberContext, mentionLabel, toggleOwner } from "../src/group-ask.ts";
import type { AssistantTurn } from "../src/project-assistant-run.ts";

const turn = (over: Partial<AssistantTurn>): AssistantTurn => ({
  at: "2026-12-03T10:00:00+08:00",
  question: "q",
  answer: "a",
  connection: "",
  ...over,
});

test("群记录摘录：项目助手与成员发言分开写，同一次 @ 几位问题只写一次，派活回音不带", () => {
  const ask = (short: string, answer: string) =>
    turn({
      question: "大家觉得哪里最弱？",
      answer,
      member: { stepIndex: 0, name: `${short}步`, shortName: short, modelLabel: "", how: "text", askId: "ask-1" },
    });
  const text = groupTranscript([
    turn({ question: "现在到哪了", answer: "五步都已保存" }),
    turn({ question: "", answer: "派出去的活做完了", echoOf: "x" }),
    ask("检索", "覆盖面够"),
    ask("精读", "缺 4 篇全文"),
  ]);
  assert.equal(
    text,
    "用户：现在到哪了\n项目助手：五步都已保存\n用户：大家觉得哪里最弱？\n「检索」负责人：覆盖面够\n「精读」负责人：缺 4 篇全文",
  );
  const long = groupTranscript([turn({ answer: "长".repeat(100) })], 6, 40);
  assert.ok(long.startsWith("（更早的略）") && long.length < 60);
});

test("问负责人的那一问：写明身份、同场的人、只读与简短", () => {
  const p = groupAskPrompt("文献精读与笔记", "  哪里最弱？ ", ["检索", "大纲"]);
  assert.match(p, /「文献精读与笔记」这一步的负责人/);
  assert.match(p, /同时被问到的还有：检索、大纲/);
  assert.match(p, /只读/);
  assert.ok(p.endsWith("\n哪里最弱？"));
  assert.ok(!groupAskPrompt("检索", "q", []).includes("同时被问到"));
});

test("兜底材料带这一步的情况与群记录", () => {
  const c = memberContext(
    { name: "检索", workspaceName: "lit-search", stateLabel: "已保存", expectedArtifacts: ["papers/included.md"] },
    "用户：q\n项目助手：a",
  );
  assert.match(c, /步骤：检索（工作区：lit-search）/);
  assert.match(c, /预期产物：papers\/included\.md/);
  assert.match(c, /项目群最近记录：\n用户：q/);
});

test("@ 胶囊与多选：全选写所有负责人，点一位开合并按流程排序", () => {
  const owners = [
    { stepIndex: 0, shortName: "检索" },
    { stepIndex: 1, shortName: "精读" },
    { stepIndex: 2, shortName: "大纲" },
  ];
  assert.equal(mentionLabel([0, 1, 2], owners), "所有负责人");
  assert.equal(mentionLabel([2, 0], owners), "检索、大纲");
  assert.equal(mentionLabel([0], [owners[0]]), "检索", "只有一位时写名字");
  assert.deepEqual(toggleOwner([2], 0), [0, 2]);
  assert.deepEqual(toggleOwner([0, 2], 2), [0]);
});
