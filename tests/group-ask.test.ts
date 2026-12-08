import assert from "node:assert/strict";
import test from "node:test";
import {
  detectSingleHandoffTarget,
  formatHandoffHow,
  groupMentionLabel,
  groupTranscript,
  mentionLabel,
  parseHandoffSource,
  toggleExpert,
  toggleOwner,
  type HandoffCandidate,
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

test("群内 @ 支持专家与负责人合选，记录摘录标注专家身份", () => {
  const owners = [
    { stepIndex: 0, shortName: "检索" },
    { stepIndex: 1, shortName: "精读" },
  ];
  const experts = [
    { id: "stat-adv", name: "统计顾问" },
    { id: "editor-adv", name: "大同行主编" },
  ];
  assert.equal(groupMentionLabel([0], owners, ["stat-adv"], experts), "检索、统计顾问");
  assert.equal(groupMentionLabel([], owners, ["stat-adv", "editor-adv"], experts), "统计顾问、大同行主编");
  assert.deepEqual(toggleExpert(["stat-adv"], "editor-adv"), ["stat-adv", "editor-adv"]);
  assert.deepEqual(toggleExpert(["stat-adv", "editor-adv"], "stat-adv"), ["editor-adv"]);
  const text = groupTranscript([
    turn({
      question: "样本量够不够？",
      answer: "建议补效能分析",
      member: {
        stepIndex: 0,
        name: "统计顾问",
        shortName: "统计顾问",
        modelLabel: "直连 · gpt-4o",
        how: "direct",
        askId: "ask-2",
        expertId: "stat-adv",
      },
    }),
  ]);
  assert.equal(text, "用户：样本量够不够？\n「统计顾问」专家：建议补效能分析");
});

test("受控单跳点名识别：按最长名匹配、跳过代码与邮箱、排除自己与已发言成员且只取首位", () => {
  const candidates: HandoffCandidate[] = [
    { key: "owner:0", kind: "owner", shortName: "检索", fullName: "文献检索与筛选", stepIndex: 0 },
    { key: "owner:1", kind: "owner", shortName: "精读", fullName: "文献精读与笔记", stepIndex: 1 },
    { key: "owner:2", kind: "owner", shortName: "大纲", fullName: "综述大纲", stepIndex: 2 },
    { key: "expert:qa", kind: "expert", shortName: "qa", expertId: "qa" },
    { key: "expert:qa-lead", kind: "expert", shortName: "qa-lead", expertId: "qa-lead" },
  ];

  // 忽略代码块、行内代码、邮箱，命中正文里的首个有效 @同事
  const reply = [
    "联系人 test@大纲.com，代码里写 `@精读` 和：",
    "```ts",
    "// @精读 不要命中代码块",
    "```",
    "初筛覆盖了近 5 年主要催化剂体系，@大纲 请确认第 3 节是否单列过渡金属硼化物，@精读 暂不需要。",
  ].join("\n");
  const hit = detectSingleHandoffTarget(reply, candidates, new Set(["owner:0"]));
  assert.ok(hit);
  assert.equal(hit.target.key, "owner:2");
  assert.ok(hit.prompt.includes("@大纲"));

  // 排除已发言成员
  assert.equal(detectSingleHandoffTarget("请 @检索 核对一下", candidates, new Set(["owner:0"])), null);

  // 英文名最长优先且检查词尾边界（@qa-lead 不被 @qa 截断，@qabot 不误命中 @qa）
  const hitLead = detectSingleHandoffTarget("请 @qa-lead 复核边界", candidates, new Set());
  assert.equal(hitLead?.target.key, "expert:qa-lead");
  assert.equal(detectSingleHandoffTarget("联系 @qabot 处理", candidates, new Set()), null);

  // how 标记互转
  const how = formatHandoffHow("检索");
  assert.equal(how, "handoff:检索");
  assert.equal(parseHandoffSource(how), "检索");
  assert.equal(parseHandoffSource("direct"), null);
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
