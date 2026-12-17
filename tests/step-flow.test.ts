import assert from "node:assert/strict";
import test from "node:test";
import {
  buildStepFlow,
  demoReadPaperResource,
  deriveStepStatus,
  discussChatLabel,
  doiFromToFetchUrl,
  isEndnoteTaskTitle,
  isPaywallTaskTitle,
  isToFetchSkipped,
  missingToFetchCount,
  parseToFetchItems,
  resolvePaywallStepTarget,
  resolvePendingConfirmStepTarget,
  reviewActionVisible,
  pickDiscussResume,
  stepStatusToRunStatus,
  stripOptionalTitlePrefix,
  recalledToFetchDone,
  rememberToFetchDone,
  toFetchItemKey,
  toFetchPaperRel,
  toFetchSavedCount,
  toFetchSkippedCount,
} from "../src/step-flow.ts";
import type { HumanTaskStateDto, ProjectStepDto, WorkspaceDto, WorkspaceHealthDto } from "../src/types.ts";

function ht(partial: Partial<HumanTaskStateDto>): HumanTaskStateDto {
  return {
    step: "检索筛选",
    title: "事项",
    guidance: "",
    target: "",
    timing: "during",
    detected: false,
    manual: false,
    explicitCancel: false,
    done: false,
    ...partial,
  };
}

function step(partial: Partial<ProjectStepDto>): ProjectStepDto {
  return {
    name: "检索筛选",
    workspaceName: "lit",
    brief: "",
    expectedArtifacts: [],
    skills: [],
    run: [],
    ...partial,
  };
}

test("节点顺序：种子 → before → agent → during → after → 评审", () => {
  const flow = buildStepFlow({
    step: step({ discussionSeeds: ["角度怎么收？"] }),
    states: [
      ht({ title: "补文献", timing: "before" }),
      ht({ title: "补检索词", timing: "during" }),
      ht({ title: "下载付费", timing: "after" }),
    ],
    hasDraft: false,
    runStatus: "pending",
  });
  assert.deepEqual(
    flow.nodes.map((n) => `${n.kind}:${n.label}`),
    [
      "discuss:先定几件事",
      "human:补文献",
      "agent:AI 干活",
      "human:补检索词",
      "human:下载付费",
      "review:你核对后，保存进项目",
    ],
  );
  // 当前节点 = 第一个未完成（种子未聊）
  assert.equal(flow.currentKey, "discuss");
});

test("无决策项/种子的步骤：不生成 discuss 节点（v3.89）", () => {
  const states = [ht({ title: "补文献", timing: "before", done: true })];
  const flow = buildStepFlow({
    step: step({}),
    states,
    hasDraft: false,
    runStatus: "active",
  });
  // 没东西要定就不占流程线一格——只剩一个「跟 AI 商量」按钮的空节点
  // 白占位置还让人以为漏了什么（用户实测反馈「有点空」）
  assert.deepEqual(
    flow.nodes.map((n) => n.kind),
    ["human", "agent", "review"],
  );
  assert.equal(flow.currentKey, "agent", "before 事项已完成、agent 进行中 → 当前是 Agent 节点");
});

test("Blender/库交付沉到可选区，不挡在步骤工作前面", () => {
  const extra = buildStepFlow({
    step: step({}),
    states: [],
    hasDraft: false,
    runStatus: "pending",
    toolAsks: [{ key: "illustration", label: "结构 / 装置示意" }, { key: "libraryExport", label: "文献库交付" }],
  });
  assert.equal(extra.nodes[0]?.kind, "agent");
  assert.deepEqual(extra.nodes.filter((n) => n.section === "optional").map((n) => n.key), ["tool:illustration", "tool:libraryExport"]);
  assert.equal(extra.currentKey, "agent");
  const carrier = buildStepFlow({
    step: step({}),
    states: [],
    hasDraft: false,
    runStatus: "pending",
    toolAsks: [{ key: "manuscript", label: "稿件载体" }],
  });
  assert.equal(carrier.nodes[0]?.key, "tool:manuscript");
  assert.equal(carrier.nodes[0]?.section, "main");
  assert.equal(carrier.currentKey, "agent");
});

test("去评审：待评审必给；进行中只在出字时藏，回合结束仍给", () => {
  assert.equal(reviewActionVisible("pending"), false);
  assert.equal(reviewActionVisible("active"), true);
  assert.equal(reviewActionVisible("active", true), false);
  assert.equal(reviewActionVisible("review"), true);
  assert.equal(reviewActionVisible("review", true), true);
  assert.equal(reviewActionVisible("done"), false);
});

test("对话开着但 AI 说完了：当前节点落到保存进项目；还在干活时仍停在 AI 那行", () => {
  const idle = buildStepFlow({ step: step({}), states: [], hasDraft: true, runStatus: "active", agentIdle: true });
  assert.equal(idle.nodes.find((n) => n.kind === "agent")?.done, true);
  assert.equal(idle.currentKey, "review");
  const busy = buildStepFlow({ step: step({}), states: [], hasDraft: true, runStatus: "active", agentIdle: false });
  assert.equal(busy.currentKey, "agent");
});

test("runStatus 映射：review/done 都算 Agent 节点完成；评审节点只在 done 完成", () => {
  const review = buildStepFlow({
    step: step({}),
    states: [],
    hasDraft: true,
    runStatus: "review",
  });
  assert.equal(review.nodes.find((n) => n.kind === "agent")?.done, true);
  assert.equal(review.nodes.find((n) => n.kind === "review")?.done, false);
  assert.equal(review.currentKey, "review");
  const done = buildStepFlow({
    step: step({}),
    states: [],
    hasDraft: true,
    runStatus: "done",
  });
  assert.equal(done.currentKey, null, "全部完成时无当前节点");
});

test("确定文献来源：默认检索开工后算交代过，当前不再钉在这一行（2026-10-17 用户截图）", () => {
  const lit = step({ asksLitSource: true });
  const before = buildStepFlow({ step: lit, states: [], hasDraft: false, runStatus: "pending", litSource: "" });
  assert.equal(before.currentKey, "input", "还没开工、来源没交代：先问来源");
  for (const runStatus of ["active", "review", "done"] as const) {
    const flow = buildStepFlow({ step: lit, states: [], hasDraft: false, runStatus, litSource: "search" });
    assert.equal(flow.nodes.find((n) => n.key === "input")?.done, true, runStatus);
  }
  const review = buildStepFlow({ step: lit, states: [], hasDraft: false, runStatus: "review", litSource: "" });
  assert.equal(review.currentKey, "review", "AI 交付后当前是去评审，不是来源");
  const picked = buildStepFlow({ step: lit, states: [], hasDraft: false, runStatus: "pending", litSource: "zotero" });
  assert.equal(picked.currentKey, "agent");
});

test("after 事项未完成时卡在 after 节点（评审之前）", () => {
  const flow = buildStepFlow({
    step: step({}),
    states: [ht({ title: "下载付费", timing: "after" })],
    hasDraft: true,
    runStatus: "review",
  });
  assert.equal(flow.currentKey, "human:下载付费");
});

test("同步到文献库开工前就列出，不挡开工、不靠项目设置；保存后提示同一个库同步一次", () => {
  const pending = buildStepFlow({
    step: step({}),
    states: [],
    hasDraft: false,
    runStatus: "pending",
    endnoteExport: true,
  });
  const early = pending.nodes.find((n) => n.key === "endnote-export");
  assert.equal(early?.section, "optional");
  assert.equal(early?.skipCurrent, true);
  const done = buildStepFlow({
    step: step({}),
    states: [],
    hasDraft: true,
    runStatus: "done",
    endnoteExport: true,
  });
  const endnote = done.nodes.find((n) => n.key === "endnote-export");
  assert.equal(endnote?.label, "同步到文献库");
  assert.equal(endnote?.section, "optional");
  assert.match(endnote?.hint ?? "", /同一个库同步一次/);
  assert.ok(
    done.nodes.findIndex((n) => n.kind === "review") <
      done.nodes.findIndex((n) => n.key === endnote?.key),
  );
});

test("继续精读笔记不靠「同步到文献库」（2026-11-10 同步挪到初稿），开工前也列出，不挡开工", () => {
  const pending = buildStepFlow({
    step: step({ skills: ["lit-notes"] }),
    states: [],
    hasDraft: false,
    runStatus: "pending",
    continueNotes: true,
  });
  assert.equal(pending.nodes.some((n) => n.key === "endnote-export"), false);
  assert.equal(pending.nodes.find((n) => n.key === "continue-notes")?.section, "optional");
  const done = buildStepFlow({
    step: step({ skills: ["lit-notes"] }),
    states: [],
    hasDraft: true,
    runStatus: "done",
    continueNotes: true,
  });
  const keys = done.nodes.filter((n) => n.section === "optional").map((n) => n.key);
  assert.equal(keys[0], "continue-notes");
  assert.equal(done.nodes.find((n) => n.key === "continue-notes")?.skipCurrent, true);
});

test("可选 after 事项进主干但不抢「当前节点」（v3.97）", () => {
  const flow = buildStepFlow({
    step: step({}),
    states: [ht({ title: "下载付费", timing: "after", optional: true })],
    hasDraft: true,
    runStatus: "review",
  });
  // 进主干：出现在评审之前（用户拍板：可选项不该沉到分隔线下像不存在）
  const kinds = flow.nodes.map((n) => `${n.kind}:${n.section}`);
  assert.deepEqual(kinds, [
    "agent:main",
    "human:main",
    "review:main",
  ]);
  // 但它不做也能跑完——当前节点跳过它直奔评审
  assert.equal(flow.currentKey, "review");
});

test("可选事项标题去掉「（可选）」前缀，分区已经标明", () => {
  assert.equal(stripOptionalTitlePrefix("（可选）配置学术检索 MCP"), "配置学术检索 MCP");
  const flow = buildStepFlow({
    step: step({}),
    states: [
      ht({
        title: "（可选）配置学术检索 MCP",
        timing: "before",
        optional: true,
      }),
    ],
    hasDraft: false,
    runStatus: "pending",
  });
  const node = flow.nodes.find((n) => n.kind === "human");
  assert.equal(node?.section, "optional");
  assert.equal(node?.label, "配置学术检索 MCP");
});

test("决策项未拍板完：discuss 节点不算完成，即使草稿已存在", () => {
  const s = step({
    discussionSeeds: [],
    decisions: [
      { q: "综述角度怎么收", options: ["领域全景铺开", "聚焦子问题"] },
      { q: "纳入标准定多严", options: ["只要顶刊", "含预印本"] },
    ],
  });
  // 只答了一条：草稿已存在，但还剩 1 件没拍板
  const partial = buildStepFlow({
    step: s,
    states: [],
    hasDraft: true,
    runStatus: "pending",
    pendingDecisions: 1,
  });
  const d1 = partial.nodes.find((n) => n.key === "discuss")!;
  assert.equal(d1.done, false, "还有没答的题就不该打勾");
  assert.match(d1.label, /还有 1 件/);
  assert.equal(partial.currentKey, "discuss", "当前节点应停在定方向");

  // 全部拍板完
  const all = buildStepFlow({
    step: s,
    states: [],
    hasDraft: true,
    runStatus: "pending",
    pendingDecisions: 0,
  });
  assert.equal(all.nodes.find((n) => n.key === "discuss")!.done, true);
  assert.equal(all.currentKey, "agent", "定方向做完，当前节点推进到 agent");
});

test("开工后：先定几件事与稿件载体收成完成，当前不停在它们上面（2026-11-13 步骤卡统一设计稿）", () => {
  const s = step({
    discussionSeeds: [],
    decisions: [{ q: "综述角度怎么收", options: ["领域全景铺开", "聚焦子问题"] }],
  });
  const flow = buildStepFlow({
    step: s,
    states: [],
    hasDraft: true,
    runStatus: "active",
    pendingDecisions: 1,
    toolAsks: [{ key: "manuscript", label: "稿件载体" }],
  });
  const d = flow.nodes.find((n) => n.key === "discuss")!;
  assert.equal(d.done, true, "开工即算定过，没定的由 AI 在对话里问");
  assert.equal(d.label, "先定几件事");
  assert.equal(flow.nodes.find((n) => n.key === "tool:manuscript")!.done, true);
  assert.equal(flow.currentKey, "agent");
});

test("只有决策项、没有讨论种子：discuss 节点照常出现", () => {
  const flow = buildStepFlow({
    step: step({
      discussionSeeds: [],
      decisions: [{ q: "算力怎么排", options: ["本机跑", "上集群"] }],
    }),
    states: [],
    hasDraft: false,
    runStatus: "pending",
    pendingDecisions: 1,
  });
  assert.ok(flow.nodes.some((n) => n.key === "discuss"));
});

test("EndNote 交差事项按标题识别", () => {
  assert.equal(isEndnoteTaskTitle("导入到 EndNote"), true);
  assert.equal(isPaywallTaskTitle("导入到 EndNote"), false);
});

test("既无决策项也无种子：不生成 discuss 节点，当前直接落 agent（v3.89）", () => {
  const flow = buildStepFlow({
    step: step({ discussionSeeds: [], decisions: [] }),
    states: [],
    hasDraft: false,
    runStatus: "pending",
  });
  assert.equal(
    flow.nodes.find((n) => n.key === "discuss"),
    undefined,
    "没东西要定就不生成该节点（想法区改挂 Agent 节点，见 StepFlow.tsx hasDiscussNode）",
  );
  assert.equal(flow.currentKey, "agent");
});

test("有种子但无决策项：discuss 节点仍在（种子就是要聊的东西）", () => {
  const flow = buildStepFlow({
    step: step({ discussionSeeds: ["范式锚点：借哪篇的结构？"], decisions: [] }),
    states: [],
    hasDraft: false,
    runStatus: "pending",
  });
  assert.ok(
    flow.nodes.find((n) => n.key === "discuss"),
    "配了种子 = 模板认为这一步有东西要商量",
  );
});

const paper = { type: "paper", path: "papers/demo.pdf" };
const demoSteps = [
  step({ name: "文献检索与筛选", seedComplete: true, skills: ["lit-search"] }),
  step({ name: "文献精读与笔记", skills: ["lit-notes"] }),
];

test("开读这一篇：普通模板即使有 PDF 也不出按钮", () => {
  const templateSteps = [
    step({ name: "文献检索与筛选", skills: ["lit-search"] }),
    step({ name: "文献精读与笔记", skills: ["lit-notes"] }),
  ];
  assert.equal(
    demoReadPaperResource({
      steps: templateSteps,
      focusStepName: "文献精读与笔记",
      resources: [paper],
    }),
    undefined,
  );
  assert.equal(
    demoReadPaperResource({
      steps: templateSteps,
      focusStepName: "文献检索与筛选",
      resources: [paper],
    }),
    undefined,
  );
});

test("开读这一篇：示例课题只在精读步且已有 PDF 时才出", () => {
  assert.equal(
    demoReadPaperResource({
      steps: demoSteps,
      focusStepName: "文献检索与筛选",
      resources: [paper],
    }),
    undefined,
  );
  assert.equal(
    demoReadPaperResource({
      steps: demoSteps,
      focusStepName: "文献精读与笔记",
      resources: [{ type: "paper", path: "papers/notes.md" }],
    }),
    undefined,
  );
  assert.equal(
    demoReadPaperResource({
      steps: demoSteps,
      focusStepName: "文献精读与笔记",
      resources: [paper],
    }),
    paper,
  );
});

test("商量入口：能接回上次会话才叫继续讨论", () => {
  assert.equal(discussChatLabel(false), "跟 AI 商量一下");
  assert.equal(discussChatLabel(true), "继续讨论");
  const old = {
    agent: "codex",
    sessionId: "s-old",
    stepName: "文献检索与筛选",
    archived: false,
    internal: false,
    live: false,
    updatedAt: "2026-09-01T00:00:00Z",
  };
  const newer = {
    ...old,
    sessionId: "s-new",
    updatedAt: "2026-09-14T00:00:00Z",
  };
  assert.equal(pickDiscussResume([old, newer], "文献检索与筛选")?.sessionId, "s-new");
  assert.equal(
    pickDiscussResume([{ ...newer, live: true }, old], "文献检索与筛选")?.sessionId,
    "s-new",
  );
  assert.equal(pickDiscussResume([{ ...newer, archived: true }], "文献检索与筛选"), null);
  assert.equal(pickDiscussResume([{ ...newer, internal: true }], "文献检索与筛选"), null);
});

test("付费墙任务判定与待获取清单计数", () => {
  assert.equal(isPaywallTaskTitle("下载付费墙文献全文"), true);
  assert.equal(isPaywallTaskTitle("配置学术检索 MCP"), false);
  // 列表条目计数：markdown 列表行算，标题/说明/空行不算
  const md = [
    "# 待获取清单",
    "",
    "以下文献缺全文：",
    "- Paper A (doi:10.1/x)",
    "- Paper B",
    "1. Paper C",
    "",
    "说明文字一行",
  ].join("\n");
});

test("parseToFetchItems：编号条目行解析（标题 — DOI，✓ 记已补齐）", () => {
  const md = [
    "# 待获取清单",
    "",
    "以下文献缺全文，补齐后编号后打 ✓：",
    "1. Deep Learning for Materials — 10.1002/adma.202304268",
    "2. ✓ Graph Neural Networks Survey — 10.1109/TPAMI.1",
    "3. 无链接的条目",
    "4. 落地链接条目 — https://www.sciencedirect.com/science/article/pii/X",
    "- 不是编号行的列表条目",
  ].join("\n");
  const items = parseToFetchItems(md);
  assert.equal(items.length, 5);
  assert.deepEqual(items[0], {
    line: 4,
    title: "Deep Learning for Materials",
    url: "10.1002/adma.202304268",
    done: false,
    venue: "",
  });
  assert.equal(items[1].done, true);
  assert.equal(items[1].title, "Graph Neural Networks Survey");
  assert.equal(items[2].url, "");
  assert.equal(items[3].url, "https://www.sciencedirect.com/science/article/pii/X");
  // 旧列表符号行：无链接也保留（url 空占位）
  assert.equal(items[4].title, "不是编号行的列表条目");
  assert.equal(items[4].url, "");
  assert.equal(parseToFetchItems("").length, 0);
  // 单段条目（没有 — 分隔）：标题即全文，url 留空不误吞
  const single = parseToFetchItems("1. Just A Title");
  assert.equal(single[0].title, "Just A Title");
  assert.equal(single[0].url, "");
});

test("parseToFetchItems：旧格式裸行（无编号无符号）也出条目，说明文字不误收", () => {
  const md = [
    "# 待获取全文",
    "",
    "以下为已纳入但项目资源未见对应 PDF 的文献；开放获取自动下载结果见 papers/screening.md。",
    "",
    "Scalable synthesis of ferroelectric HfO2 films — 10.1002/adfm.202300001",
    "",
    "1Tb/Si composite thin films — 10.1063/5.0123456",
    "有破折号的说明行 — 但尾巴不是链接",
  ].join("\n");
  const items = parseToFetchItems(md);
  // 两行裸条目认出；说明行/无链接尾巴的行不收
  assert.equal(items.length, 2);
  assert.equal(items[0].title, "Scalable synthesis of ferroelectric HfO2 films");
  assert.equal(items[0].url, "10.1002/adfm.202300001");
  assert.equal(items[1].line, 7);
  // 标题内含「 — 」：最后一段才当链接，其余归标题
  const titled = parseToFetchItems("A study — of two parts — 10.1002/x.1");
  assert.equal(titled[0].title, "A study — of two parts");
  assert.equal(titled[0].url, "10.1002/x.1");
});

test("parseToFetchItems：DOI 后面的刊名和标记不吞进链接", () => {
  const line =
    "1. Boride review — 10.1002/adfm.201906481 — Advanced Functional Materials〔缩写：Adv. Funct. Mater.〕〔OA〕";
  const [item] = parseToFetchItems(line);
  assert.equal(item.url, "10.1002/adfm.201906481");
  assert.equal(item.venue, "Advanced Functional Materials");
  assert.equal(item.title, "Boride review");
  const marked = parseToFetchItems("2. [已补] Paper — https://doi.org/10.1016/j.cej.2021.1 — 全文 papers/a.pdf");
  assert.equal(marked[0].url, "https://doi.org/10.1016/j.cej.2021.1");
  const checkbox = parseToFetchItems(
    "1. [ ] Novel 2D Material of MBenes — 10.1002/smll.202405870 — Small",
  );
  assert.equal(checkbox[0].title, "Novel 2D Material of MBenes");
  assert.equal(checkbox[0].done, false);
  assert.equal(checkbox[0].url, "10.1002/smll.202405870");
  assert.equal(checkbox[0].venue, "Small");
});

test("missingToFetchCount：折起态计数去掉已勾与已存（2026-09-17 审计）", () => {
  // ✓ 紧跟编号（parseToFetchItems 的口径：`N. ✓ 标题`）
  const md = [
    "1. ✓ Paper One — 10.1/a",
    "2. Paper Two — 10.1/b",
    "3. Paper Three — 10.1/c",
    "4. ✓ Paper Four — 10.1/d",
  ].join("\n");
  // 都没对照 papers/：缺 2（两条已勾 ✓ 不算）
  assert.equal(missingToFetchCount(md, {}), 2);
  // 行 2 已对照上 papers/（to_fetch_progress 的行号映射）：只缺行 3
  assert.equal(missingToFetchCount(md, { 2: "Paper Two.pdf" }), 1);
  // 全部处理完：0
  assert.equal(
    missingToFetchCount(md, { 2: "Paper Two.pdf", 3: "Paper Three.pdf" }),
    0,
  );
  assert.equal(missingToFetchCount("", {}), 0);
});

test("toFetchSavedCount：已勾与对照 papers/ 都算已存", () => {
  const items = parseToFetchItems(
    ["1. ✓ Paper One — 10.1/a", "2. Paper Two — 10.1/b", "3. Paper Three — 10.1/c"].join(
      "\n",
    ),
  );
  assert.equal(toFetchSavedCount(items, {}), 1);
  assert.equal(toFetchSavedCount(items, { 2: "Paper Two.pdf" }), 2);
  assert.equal(toFetchSavedCount([], {}), 0);
});

test("rememberToFetchDone：切走再回来第一帧能拿到已存对照", () => {
  rememberToFetchDone("/p", { 2: "Paper Two.pdf", 5: "Paper Five.pdf" });
  assert.deepEqual(recalledToFetchDone("/p"), {
    2: "Paper Two.pdf",
    5: "Paper Five.pdf",
  });
  assert.deepEqual(recalledToFetchDone("/other"), {});
  const a = recalledToFetchDone("/p");
  a[2] = "mutated.pdf";
  assert.equal(recalledToFetchDone("/p")[2], "Paper Two.pdf");
});

test("toFetchPaperRel：只取文件名落到 papers/", () => {
  assert.equal(toFetchPaperRel("Paper Two.pdf"), "papers/Paper Two.pdf");
  assert.equal(toFetchPaperRel("sub/Paper Two.pdf"), "papers/Paper Two.pdf");
  assert.equal(toFetchPaperRel("C:\\\\tmp\\\\Paper Two.pdf"), "papers/Paper Two.pdf");
  assert.equal(toFetchPaperRel("  "), "");
  assert.equal(toFetchPaperRel(""), "");
});

test("doiFromToFetchUrl：裸 DOI、doi.org、无 DOI", () => {
  assert.equal(doiFromToFetchUrl("10.1021/abc"), "10.1021/abc");
  assert.equal(doiFromToFetchUrl("doi:10.1021/ABC."), "10.1021/abc");
  assert.equal(doiFromToFetchUrl("https://doi.org/10.1021/abc"), "10.1021/abc");
  assert.equal(doiFromToFetchUrl("https://example.com/article"), null);
  assert.equal(doiFromToFetchUrl(""), null);
});

test("parseToFetchItems：「[已补 …]」前缀记已补齐、标题不带它；分隔线后的线索段不算待获取", () => {
  const md = [
    "# 待获取清单",
    "",
    "1. A Bismuth-Based Protective Layer — https://doi.org/10.1021/acsenergylett.1c01243",
    "2. [已补 2026-09-24] An artificial interphase — https://doi.org/10.1016/j.cej.2021.130751 — 全文 papers/x.pdf",
    "3. [已补·全文已在项目根 2026-09-24] A practical perspective — 10.1039/D2EE04121A",
    "",
    "---",
    "",
    "## 精读中发现的待跟进引用",
    "- Zhang J. et al., Energy Environ. Sci. 2023 — 界面钝化起源",
    "- Gao T. et al., ACS AMI 2018 — XPS 证据",
  ].join("\n");
  const items = parseToFetchItems(md);
  assert.equal(items.length, 3);
  assert.equal(items[1].title, "An artificial interphase");
  assert.equal(items[1].done, true);
  assert.equal(items[2].title, "A practical perspective");
  assert.equal(items[2].done, true);
  assert.equal(items[0].done, false);
  // 条目开始前的分隔线不截断
  assert.equal(parseToFetchItems("说明\n\n---\n\n1. T — 10.1/x\n").length, 1);
});

test("parseToFetchItems：开头「某天新加：第 x–y 篇」点到的篇带 addedOn，说明行本身不算条目", () => {
  const text = [
    "# 待获取全文",
    "",
    "已纳入、还没有全文的 3 篇。",
    "",
    "2026-11-10 新加：第 3–4、6 篇。",
    "",
    "1. ✓ Alpha — 10.1/a",
    "3. Gamma — 10.1/c",
    "4. Delta — 10.1/d",
    "5. Epsilon — 10.1/e",
    "6. Zeta — 10.1/f",
  ].join("\n");
  const items = parseToFetchItems(text);
  assert.equal(items.length, 5);
  assert.deepEqual(items.map((i) => i.addedOn ?? null), [null, "2026-11-10", "2026-11-10", null, "2026-11-10"]);
});

test("保存后才用得上的收尾标 afterSave，单独归进「保存后可做」；普通可选事项不标", () => {
  const flow = buildStepFlow({
    step: step({ skills: ["lit-notes"] }),
    states: [ht({ title: "（可选）补一份清单", optional: true })],
    hasDraft: true,
    runStatus: "done",
    continueNotes: true,
    endnoteExport: true,
  });
  assert.equal(flow.nodes.find((n) => n.key === "continue-notes")?.afterSave, true);
  assert.equal(flow.nodes.find((n) => n.key === "endnote-export")?.afterSave, true);
  const plain = flow.nodes.filter((n) => n.section === "optional" && n.kind === "human" && n.human);
  assert.ok(plain.every((n) => !n.afterSave));
});

test("pickDiscussResume：只认项目根商量会话，跳过带 workspace 的工作树执行会话", async () => {
  const { pickDiscussResume } = await import("../src/step-flow.ts");
  const list = [
    {
      sessionId: "exec-1",
      agent: "claude",
      stepName: "文献检索与筛选",
      workspace: "lit-search",
      updatedAt: "2026-11-16T03:00:00Z",
    },
    {
      sessionId: "disc-1",
      agent: "claude",
      stepName: "文献检索与筛选",
      workspace: null,
      updatedAt: "2026-11-16T01:00:00Z",
    },
  ];
  assert.equal(pickDiscussResume(list, "文献检索与筛选")?.sessionId, "disc-1");
  assert.equal(pickDiscussResume([list[0]], "文献检索与筛选"), null);
});

test("待获取清单跳过/仅摘要：支持本机跳过集与 [跳过]/[仅摘要] 前缀，且后补到 PDF 自动按已存算", () => {
  const md = [
    "1. Mega Review — 10.1021/acs.chemrev.3c00005",
    "2. [仅摘要] Old Paper — 10.1000/old",
    "3. Core HER Paper — 10.1002/smll.202408571",
  ].join("\n");
  const items = parseToFetchItems(md);
  assert.equal(items.length, 3);
  assert.equal(items[1].skipped, true);
  assert.equal(items[1].title, "Old Paper");
  // 未传 skippedKeys 时，第 2 条因前缀已跳过，还缺 2 篇
  assert.equal(missingToFetchCount(md, {}), 2);
  assert.equal(toFetchSkippedCount(items, {}), 1);
  // 跳过第 1 条（按 DOI 键）
  const skipped = new Set([toFetchItemKey(items[0])]);
  assert.equal(isToFetchSkipped(items[0], skipped), true);
  assert.equal(missingToFetchCount(md, {}, skipped), 1);
  assert.equal(toFetchSkippedCount(items, {}, skipped), 2);
  // 后来如果第 1 条的 PDF 落进了 papers/，自动算已存，不再算跳过
  assert.equal(toFetchSkippedCount(items, { 1: "Mega Review.pdf" }, skipped), 1);
  assert.equal(missingToFetchCount(md, { 1: "Mega Review.pdf" }, skipped), 1);
});

test("deriveStepStatus / resolvePendingConfirmStepTarget：项目页与聊天页共用同一推导，区分未保存与已保存的 commitToProject 和 dataWs", () => {
  const searchStep: ProjectStepDto = {
    name: "文献检索与筛选",
    workspaceName: "lit-search",
    prompt: "检索并筛选",
    humanTasks: [{ title: "核对待确认篇目", timing: "after" }],
  };
  const baseWs: WorkspaceDto = {
    id: "ws-1",
    repoPath: "/proj/a",
    repoName: "A",
    name: "lit-search",
    branch: "mesa/lit-search",
    worktreePath: "/proj/a/.worktrees/lit-search",
    baseBranch: "main",
    portBase: 18000,
    status: "active",
    createdAt: "2026-12-14T00:00:00Z",
    archivedAt: null,
    mergedAt: null,
    staleUpstream: null,
    setupResult: null,
  };
  const cleanHealth: WorkspaceHealthDto = {
    uncommitted: false,
    ahead: 0,
    behind: 0,
    conflict: false,
    conflictFiles: [],
    mainOffBase: false,
    mainDirty: false,
    staleBase: false,
    readyToMerge: false,
  };

  // 1. 活跃未合入（ahead > 0 待评审）：runStatus = "review"，commitToProject = false，dataWs 指向活跃副本
  const activeTarget = resolvePendingConfirmStepTarget({
    projectRoot: "/proj/a",
    steps: [searchStep],
    workspaces: [baseWs],
    health: { "ws-1": { ...cleanHealth, ahead: 1, readyToMerge: true } },
  });
  assert.equal(activeTarget?.runStatus, "review");
  assert.equal(activeTarget?.commitToProject, false);
  assert.equal(activeTarget?.dataWs?.worktreePath, baseWs.worktreePath);
  assert.equal(activeTarget?.pendingTaskTitle, "核对待确认篇目");

  // 2. 已保存保留副本（status=active, mergedAt!=null, ahead=0, uncommitted=false）：runStatus = "done"，commitToProject = true，dataWs = undefined
  const savedKeepWs: WorkspaceDto = { ...baseWs, mergedAt: "2026-12-14T09:00:00Z" };
  const savedKeepTarget = resolvePendingConfirmStepTarget({
    projectRoot: "/proj/a",
    steps: [searchStep],
    workspaces: [savedKeepWs],
    health: { "ws-1": cleanHealth },
  });
  assert.equal(savedKeepTarget?.runStatus, "done");
  assert.equal(savedKeepTarget?.commitToProject, true);
  assert.equal(savedKeepTarget?.dataWs, undefined);

  // 3. 已保存保留副本里开启新一轮且产生了新改动（uncommitted=true）：回到 active，commitToProject = false，dataWs 重新指向该活跃副本
  const newRoundTarget = resolvePendingConfirmStepTarget({
    projectRoot: "/proj/a",
    steps: [searchStep],
    workspaces: [savedKeepWs],
    health: { "ws-1": { ...cleanHealth, uncommitted: true } },
  });
  assert.equal(newRoundTarget?.runStatus, "active");
  assert.equal(newRoundTarget?.commitToProject, false);
  assert.equal(newRoundTarget?.dataWs?.id, "ws-1");

  // 4. 已保存并归档（status=archived, mergedAt!=null）：runStatus = "done"，commitToProject = true，dataWs = undefined
  const savedArchivedWs: WorkspaceDto = {
    ...baseWs,
    status: "archived",
    mergedAt: "2026-12-14T10:00:00Z",
    archivedAt: "2026-12-14T10:05:00Z",
  };
  const savedArchivedTarget = resolvePendingConfirmStepTarget({
    projectRoot: "/proj/a",
    steps: [searchStep],
    workspaces: [savedArchivedWs],
    health: {},
  });
  assert.equal(savedArchivedTarget?.runStatus, "done");
  assert.equal(savedArchivedTarget?.commitToProject, true);
  assert.equal(savedArchivedTarget?.dataWs, undefined);

  // 5. 归档未采纳（status=archived, mergedAt=null）：runStatus = "pending"，commitToProject = false，dataWs = undefined
  const archivedUnadoptedWs: WorkspaceDto = {
    ...baseWs,
    status: "archived",
    mergedAt: null,
    archivedAt: "2026-12-14T11:00:00Z",
  };
  const unadoptedSt = deriveStepStatus(searchStep, [archivedUnadoptedWs], {});
  assert.equal(stepStatusToRunStatus(unadoptedSt.key), "pending");
  const unadoptedTarget = resolvePendingConfirmStepTarget({
    projectRoot: "/proj/a",
    steps: [searchStep],
    workspaces: [archivedUnadoptedWs],
    health: {},
  });
  assert.equal(unadoptedTarget?.runStatus, "pending");
  assert.equal(unadoptedTarget?.commitToProject, false);
  assert.equal(unadoptedTarget?.dataWs, undefined);
});

test("resolvePaywallStepTarget：定位待获取全文检索步并按未保存/已保存派生与 StepFlow 一致的 dataWs 和 commitToProject", () => {
  const searchStep: ProjectStepDto = {
    name: "文献检索与筛选",
    workspaceName: "lit-search",
    prompt: "检索并筛选",
    humanTasks: [{ title: "下载付费墙文献全文", timing: "after" }],
  };
  const notesStep: ProjectStepDto = {
    name: "文献精读与笔记",
    workspaceName: "lit-notes",
    prompt: "精读",
  };
  const baseWs: WorkspaceDto = {
    id: "ws-paywall",
    repoPath: "/proj/a",
    repoName: "A",
    name: "lit-search",
    branch: "mesa/lit-search",
    worktreePath: "/proj/a/.worktrees/lit-search",
    baseBranch: "main",
    portBase: 18000,
    status: "active",
    createdAt: "2026-12-14T00:00:00Z",
    archivedAt: null,
    mergedAt: null,
    staleUpstream: null,
    setupResult: null,
  };
  const cleanHealth: WorkspaceHealthDto = {
    uncommitted: false,
    ahead: 0,
    behind: 0,
    conflict: false,
    conflictFiles: [],
    mainOffBase: false,
    mainDirty: false,
    staleBase: false,
    readyToMerge: false,
  };

  const activeTarget = resolvePaywallStepTarget({
    projectRoot: "/proj/a",
    steps: [notesStep, searchStep],
    workspaces: [baseWs],
    health: { "ws-paywall": { ...cleanHealth, ahead: 1, readyToMerge: true } },
  });
  assert.equal(activeTarget?.stepName, "文献检索与筛选");
  assert.equal(activeTarget?.runStatus, "review");
  assert.equal(activeTarget?.commitToProject, false);
  assert.equal(activeTarget?.dataWs?.worktreePath, baseWs.worktreePath);
  assert.equal(activeTarget?.paywallTaskTitle, "下载付费墙文献全文");

  const savedWs: WorkspaceDto = { ...baseWs, mergedAt: "2026-12-14T10:00:00Z" };
  const savedTarget = resolvePaywallStepTarget({
    projectRoot: "/proj/a",
    steps: [notesStep, searchStep],
    workspaces: [savedWs],
    health: { "ws-paywall": cleanHealth },
  });
  assert.equal(savedTarget?.runStatus, "done");
  assert.equal(savedTarget?.commitToProject, true);
  assert.equal(savedTarget?.dataWs, undefined);

  assert.equal(
    resolvePaywallStepTarget({
      projectRoot: "/proj/a",
      steps: [notesStep],
      workspaces: [],
      health: {},
    }),
    null,
  );
});
