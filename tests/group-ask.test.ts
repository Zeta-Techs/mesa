import assert from "node:assert/strict";
import test from "node:test";
import {
  groupMentionLabel,
  mentionLabel,
  parseHandoffSource,
  toggleExpert,
  toggleOwner,
} from "../src/group-ask.ts";
import { resolveTurnParts } from "../src/project-assistant.ts";
import type { AssistantTurn } from "../src/project-assistant-run.ts";

const turn = (over: Partial<AssistantTurn>): AssistantTurn => ({
  at: "2026-12-03T10:00:00+08:00",
  question: "q",
  answer: "a",
  connection: "",
  ...over,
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



test("resolveTurnParts 规范解析统筹唤出的 memberVoices（上限 3 条并滤空）", () => {
  const parts = resolveTurnParts(
    {
      answer: "已请两位专家分别看了一眼，建议按下面口径推进。",
      proposals: {
        memberVoices: [
          {
            stepIndex: 0,
            name: "文献检索与筛选",
            shortName: "检索",
            avatar: "检",
            question: "近 5 年高引锚点够吗？",
            reply: "近 5 年已有 32 篇核心文献，建议补 6 篇工业电解槽综述。",
            modelLabel: "直连网关 · claude-sonnet",
          },
          {
            stepIndex: 1,
            name: "文献精读与笔记",
            shortName: "精读",
            avatar: "",
            question: "提取表缺哪列？",
            reply: "   ",
          },
          {
            expertId: "stat-adv",
            name: "统计顾问",
            shortName: "统计顾问",
            avatar: "",
            question: "样本量如何评估？",
            reply: "建议补充异质性检验。",
          },
        ],
      },
    },
    5,
  );
  assert.equal(parts.memberVoices.length, 2);
  assert.equal(parts.memberVoices[0].stepIndex, 0);
  assert.equal(parts.memberVoices[0].shortName, "检索");
  assert.equal(parts.memberVoices[1].expertId, "stat-adv");
  assert.equal(parts.memberVoices[1].avatar, "统");
});
