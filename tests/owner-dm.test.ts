import assert from "node:assert/strict";
import test from "node:test";
import {
  applyPlanToTaskDraft,
  buildDecidedSummary,
  buildDmTimelineSections,
  buildOwnerAsideFallbackTranscript,
  buildStepDiscussOpeningQuestion,
  cleanRunReplyBody,
  consecutiveAdvisorTurns,
  dedupeRunCardDisplay,
  formatHistoricalCost,
  formatRunPreviewSnippet,
  ownerDmHowLabel,
  parseOwnerAsideReply,
  parseOwnerComposerInput,
  type OwnerDmEntryDto,
  type OwnerDmRunSegmentDto,
} from "../src/owner-dm.ts";
import type { GroupMemberDto } from "../src/project-group.ts";
import type { ProjectConfigDto, ProjectStepDto } from "../src/types.ts";

function mkMember(idx: number, name: string, shortName: string, ws: string): GroupMemberDto {
  return {
    id: `step:${ws}`,
    stepIndex: idx,
    stepN: idx + 1,
    name,
    shortName,
    avatar: shortName[0],
    workspaceName: ws,
    stepKind: "other",
    kindGroup: "lit",
    state: "idle",
    stateLabel: "",
    saved: false,
    archived: false,
    checksPassed: 0,
    checksBlocked: 0,
    checksNeedsHuman: 0,
    helpOpen: 0,
    humanDone: 0,
    humanTotal: 0,
    expectedArtifacts: [],
    hasUncommitted: false,
    ahead: 0,
  };
}

test("K6 buildDecidedSummary merges project settings and step decisions while ignoring placeholders", () => {
  const cfg = {
    settings: [
      "目标期刊：Nature Reviews Microbiology",
      "目标字数：（填目标字数，如 8000 词）",
      "引用格式：Nature",
    ],
  };
  const step = {
    decisions: [
      { q: "时间范围", options: ["近5年", "近10年"] },
      { q: "是否含预印本", options: ["不含", "包含"] },
    ],
  };
  const draft = `# 任务书草稿\n\n## 已定方向\n\n- 时间范围：近5年\n- 补充要求：优先临床对照研究\n`;
  const res = buildDecidedSummary(cfg, step, draft);

  assert.equal(res.items.length, 4);
  assert.deepEqual(
    res.items.map((i) => [i.source, i.label, i.value]),
    [
      ["project", "目标期刊", "Nature Reviews Microbiology"],
      ["project", "引用格式", "Nature"],
      ["step", "时间范围", "近5年"],
      ["draft", "补充要求", "优先临床对照研究"],
    ],
  );
  assert.equal(res.unanswered.length, 1);
  assert.equal(res.unanswered[0].q, "是否含预印本");
});

test("parseOwnerComposerInput distinguishes /开工, /停下, @其他成员 and normal read-only question", () => {
  const members = [
    mkMember(0, "文献检索与筛选", "检索", "lit-search"),
    mkMember(1, "文献精读与笔记", "精读", "lit-notes"),
    mkMember(2, "综述大纲", "大纲", "outline"),
  ];

  assert.deepEqual(parseOwnerComposerInput("   ", members, 0), { kind: "empty" });
  assert.deepEqual(parseOwnerComposerInput("/开工 补 15 篇", members, 0), {
    kind: "kickoff",
    note: "补 15 篇",
  });
  assert.deepEqual(parseOwnerComposerInput("/停下", members, 0), { kind: "stop" });

  const mention = parseOwnerComposerInput("@精读 这些筛选标准精读够用吗", members, 0);
  assert.equal(mention.kind, "mention");
  if (mention.kind === "mention") {
    assert.equal(mention.target.shortName, "精读");
    assert.equal(mention.question, "这些筛选标准精读够用吗");
  }

  // @自己不算拉其他成员
  const selfMention = parseOwnerComposerInput("@检索 自己问自己", members, 0);
  assert.equal(selfMention.kind, "ask");
});

test("buildDmTimelineSections stitches pre-kickoff Q&A and run rounds in chronological order", () => {
  const entries: OwnerDmEntryDto[] = [
    {
      id: "e1",
      at: "2026-12-02T09:00:00Z",
      kind: "qa",
      actorName: "检索",
      question: "检索式够不够？",
      text: "建议补上 microbiome 同义词",
    },
    {
      id: "e2",
      at: "2026-12-02T10:30:00Z",
      kind: "advisor",
      actorName: "精读",
      question: "这些篇数够吗？",
      text: "18 篇核心临床研究足够支撑 4.3 节",
    },
  ];
  const runs: OwnerDmRunSegmentDto[] = [
    {
      runId: "r1",
      agent: "claude-code",
      agentLabel: "Claude Code",
      createdAt: "2026-12-02T10:00:00Z",
      status: "done",
      roundLabel: "第 1 轮 · 干活",
      resumedSession: false,
    },
    {
      runId: "r2",
      agent: "claude-code",
      agentLabel: "Claude Code",
      createdAt: "2026-12-02T11:00:00Z",
      status: "done",
      roundLabel: "第 2 轮 · 补料",
      resumedSession: true,
    },
  ];

  const sections = buildDmTimelineSections(entries, runs);
  assert.equal(sections.length, 3);
  assert.equal(sections[0].heading, "开工前商量");
  assert.equal(sections[0].items.length, 1);
  assert.equal(sections[1].heading, "第 1 轮 · 干活");
  assert.equal(sections[1].sublabel, "新开会话，从任务书读起");
  assert.equal(sections[1].items.length, 2); // run r1 + advisor e2
  assert.equal(sections[2].heading, "第 2 轮 · 补料");
  assert.equal(sections[2].sublabel, "接着上一轮的对话");
});

test("formatHistoricalCost, ownerDmHowLabel and consecutiveAdvisorTurns behave accurately", () => {
  assert.equal(formatHistoricalCost(null, 0), null);
  assert.equal(formatHistoricalCost(0, 2), null);
  assert.equal(formatHistoricalCost(0.004, 2), "历史同类约 <$0.01 / 轮（近 2 轮）");
  assert.equal(formatHistoricalCost(0.184, 3), "历史同类约 $0.18 / 轮（近 3 轮）");

  assert.equal(ownerDmHowLabel("fork"), "分叉只读");
  assert.equal(ownerDmHowLabel("copy"), "只读记忆");
  assert.equal(ownerDmHowLabel("delegate"), "只读代答");
  assert.equal(ownerDmHowLabel("text"), "按记录回答");
  assert.equal(ownerDmHowLabel("unknown"), null);

  const mk = (kind: OwnerDmEntryDto["kind"], i: number): OwnerDmEntryDto => ({
    id: `id-${i}`,
    at: `2026-12-02T10:0${i}:00Z`,
    kind,
    actorName: "精读",
    text: "ok",
  });
  assert.equal(
    consecutiveAdvisorTurns([mk("qa", 0), mk("advisor", 1), mk("advisor", 2), mk("advisor", 3), mk("advisor", 4)]),
    4,
  );
  assert.equal(consecutiveAdvisorTurns([mk("advisor", 1), mk("qa", 2)]), 0);
});

test("buildOwnerAsideFallbackTranscript includes step brief, draft and recent Q&A", () => {
  const step = {
    name: "文献检索与筛选",
    workspaceName: "lit-search",
    brief: "执行系统文献检索并输出筛选清单",
    expectedArtifacts: ["papers/included.md"],
    skills: ["lit-search"],
    run: [],
  } as unknown as ProjectStepDto;
  const cfg = { topic: "肠道菌群英文综述", settings: [] } as unknown as ProjectConfigDto;
  const text = buildOwnerAsideFallbackTranscript({
    step,
    cfg,
    draftText: "## 已定方向\n- 时间范围：近5年",
    recentEntries: [
      { id: "1", at: "t", kind: "qa", actorName: "检索", question: "查哪几个库？", text: "PubMed + Web of Science" },
    ],
  });
  assert.match(text, /肠道菌群英文综述/);
  assert.match(text, /执行系统文献检索/);
  assert.match(text, /时间范围：近5年/);
  assert.match(text, /PubMed \+ Web of Science/);
});

test("parseOwnerAsideReply extracts PROPOSE_TASK and KICKOFF_READY markers and strips raw tags", () => {
  const withProposal =
    '我建议先补充近三年的随机对照试验。\n\n[[PROPOSE_TASK:{"title":"补检近三年 RCT","task":"在 PubMed 检索 2024-2026 RCT","doneCriteria":"更新 screening.md 并去重"}]]';
  const r1 = parseOwnerAsideReply(withProposal);
  assert.equal(r1.cleanText, "我建议先补充近三年的随机对照试验。");
  assert.deepEqual(r1.proposedTask, {
    title: "补检近三年 RCT",
    task: "在 PubMed 检索 2024-2026 RCT",
    doneCriteria: "更新 screening.md 并去重",
  });
  assert.equal(r1.kickoffReady, null);

  const withKickoff =
    '前置条件已经齐了，可以开始。\n[[KICKOFF_READY:{"summary":"按已定检索范围启动文献检索"}]]';
  const r2 = parseOwnerAsideReply(withKickoff);
  assert.equal(r2.cleanText, "前置条件已经齐了，可以开始。");
  assert.deepEqual(r2.kickoffReady, { summary: "按已定检索范围启动文献检索" });
  assert.equal(r2.proposedTask, null);

  const malformed = "这里有坏格式 [[PROPOSE_TASK:{not json}]] 不应崩溃";
  const r3 = parseOwnerAsideReply(malformed);
  assert.equal(r3.proposedTask, null);
  assert.match(r3.cleanText, /不应崩溃/);

  const withDraftPlan =
    '这是整理好的第 1 步执行方案。\n\n[[DRAFT_PLAN:{"summary":"限定近 5 年高区硼化物 HER 文献","decisions":[{"q":"时间范围","answer":"近 5 年"}],"additions":"- 重点保留电化学过电位与 Tafel 斜率\\n- 排除纯理论无实验验证文章"}]]';
  const r4 = parseOwnerAsideReply(withDraftPlan);
  assert.equal(r4.cleanText, "这是整理好的第 1 步执行方案。");
  assert.deepEqual(r4.draftPlan, {
    summary: "限定近 5 年高区硼化物 HER 文献",
    decisions: [{ q: "时间范围", answer: "近 5 年" }],
    additions: "- 重点保留电化学过电位与 Tafel 斜率\n- 排除纯理论无实验验证文章",
  });
});

test("buildStepDiscussOpeningQuestion 与 applyPlanToTaskDraft：开场商量带待拍板项，写草稿幂等覆盖同名段", () => {
  const q = buildStepDiscussOpeningQuestion({
    topic: "硼化物综述析氢",
    step: { name: "文献检索与筛选", brief: "检索并筛选", expectedArtifacts: ["papers/included.json"] },
    unanswered: [{ q: "时间范围：（近 5 年 / 近 10 年）", options: ["近 5 年", "近 10 年"] }],
  });
  assert.match(q, /硼化物综述析氢/);
  assert.match(q, /文献检索与筛选/);
  assert.match(q, /1\. 时间范围/);

  const first = applyPlanToTaskDraft("", {
    stepName: "文献检索与筛选",
    decisions: [{ q: "时间范围", answer: "近 5 年" }],
    sectionTitle: "商定方案",
    additions: "- 检索 WoS + Scopus",
  });
  assert.match(first, /## 已定方向/);
  assert.match(first, /时间范围/);
  assert.match(first, /## 商定方案\n\n- 检索 WoS \+ Scopus/);

  const second = applyPlanToTaskDraft(`${first}\n## 其他说明\n\n保留这段`, {
    sectionTitle: "商定方案",
    additions: "- 改为 WoS + PubMed",
  });
  assert.equal(second.match(/## 商定方案/g)?.length, 1, "再次写入同名段应覆盖而非重复追加");
  assert.match(second, /改为 WoS \+ PubMed/);
  assert.match(second, /## 其他说明\n\n保留这段/, "不影响草稿中其他段落");
});

test("cleanRunReplyBody and formatRunPreviewSnippet sanitize truncated markdown snippets", () => {
  const raw1 =
    "(前面省略) ...y quotes --coverage` **58 / 58 通过**（0 拦下、0 待判、0 漏覆盖）。\n\n### 余下人工收尾事项（供您在流程线操作）\n...";
  const body1 = cleanRunReplyBody(raw1);
  assert.ok(!body1.includes("(前面省略)"), "应去掉生硬的前面省略前缀");
  assert.match(body1, /\*\*58 \/ 58 通过\*\*/);
  assert.ok(!body1.endsWith("..."), "应去掉末尾孤立省略号行");

  const preview1 = formatRunPreviewSnippet(raw1);
  assert.ok(!preview1.includes("**"), "折叠摘要不应露出原始粗体符号");
  assert.ok(!preview1.includes("###"), "折叠摘要不应露出原始标题符号");
  assert.ok(!preview1.includes("`"), "折叠摘要不应露出原始反引号");
  assert.match(preview1, /58 \/ 58 通过/);
  assert.match(preview1, /余下人工收尾事项/);

  const raw2 = "(前面省略) ...的统计规则**: 建议在 `SKILL.md` 与 Mesa 脚本中拆开。";
  const preview2 = formatRunPreviewSnippet(raw2);
  assert.ok(!preview2.includes("**"));
  assert.ok(!preview2.includes("`"));
  assert.match(preview2, /的统计规则.*建议在 SKILL\.md 与 Mesa 脚本中拆开/);
});

test("dedupeRunCardDisplay collapses duplicate snippet & cumulative cost on continued sessions", () => {
  const mkRun = (id: string, label: string, over: Partial<OwnerDmRunSegmentDto>): OwnerDmRunSegmentDto => ({
    runId: id,
    agent: "codex",
    agentLabel: "Codex",
    createdAt: "2026-12-06T10:00:00Z",
    status: "done",
    roundLabel: label,
    sessionId: "sess-1",
    costUsd: 3.21,
    lastReplySnippet: "同一段最终结尾回答。",
    resumedSession: false,
    ...over,
  });
  const map = dedupeRunCardDisplay([
    mkRun("r1", "第 1 轮 · 干活", {}),
    mkRun("r2", "第 2 轮 · 干活", { resumedSession: true }),
    mkRun("r3", "第 3 轮 · 补料", { sessionId: "sess-2", costUsd: 0.73, lastReplySnippet: "新会话结尾。" }),
  ]);
  assert.deepEqual(map.get("r1"), {
    continuedInRoundLabel: "第 2 轮 · 干活",
    hideDuplicateSnippet: true,
    hideDuplicateCost: true,
  });
  assert.equal(map.get("r2"), undefined, "最新一轮保留完整结尾与累计费用");
  assert.equal(map.get("r3"), undefined, "不同会话不合并");
});
