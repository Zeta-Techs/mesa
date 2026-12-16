import assert from "node:assert/strict";
import test from "node:test";
import {
  assistantErrorText,
  basisGuideHeadings,
  classifyQuestion,
  guideAnchor,
  isReviewAsk,
  wantsInspect as wantsInspectFn,
  INSPECT_AGENTS,
  parseAssistantAnswer,
  resolveTurnParts,
  TIER1_ASSISTANT_AGENTS,
} from "../src/project-assistant.ts";

test("动作标记：只认白名单，按钮文字由前端生成，最多三个", () => {
  const { text, actions } = parseAssistantAnswer(
    "第 2 步启动失败，是环境的问题。\n\n[[看这一步:2]] [[设置]] [[去评审:9]] [[删库|x]] [[留话:2|先停一下]] [[报告|启动失败]]",
    3,
  );
  assert.equal(text, "第 2 步启动失败，是环境的问题。");
  assert.deepEqual(
    actions.map((a) => [a.kind, a.step, a.label]),
    [
      ["step", 2, "看第 2 步"],
      ["settings", null, "去设置"],
      ["mail", 2, "给第 2 步留话"],
    ],
    "越界的步骤、不认识的种类丢掉，超过三个不要",
  );
  assert.equal(actions[2].text, "先停一下");
});

test("动作标记：缺内容的不要，同一种只留一个，全角冒号也认", () => {
  const { actions } = parseAssistantAnswer("[[留话:1]] [[商量|方法段怎么写]] [[商量|另一个]] [[看这一步：1]]", 2);
  assert.deepEqual(actions.map((a) => a.kind), ["discuss", "step"]);
});

test("问题分流：怎么用 / 问项目 / 两样都沾 / 打招呼", () => {
  assert.equal(classifyQuestion("如何跟换模型"), "howto");
  assert.equal(classifyQuestion("在哪设置快捷键？"), "howto");
  assert.equal(classifyQuestion("MCP 是什么意思"), "howto");
  assert.equal(classifyQuestion("现在到哪了？"), "project");
  assert.equal(classifyQuestion("哪里出问题了？"), "project");
  assert.equal(classifyQuestion("我下一步该做什么？"), "project");
  assert.equal(classifyQuestion("第 3 步为什么一直保存不进项目？"), "project");
  assert.equal(classifyQuestion("第3步出错了怎么办"), "mixed");
  assert.equal(classifyQuestion("你好"), "chat");
  assert.equal(classifyQuestion("谢谢！"), "chat");
  assert.equal(classifyQuestion("综述写得怎么样"), "project", "问写得怎么样是要看这个项目的产物，不是问怎么用（2026-11-11）");
  assert.equal(classifyQuestion("帮我看看"), "general");
  assert.equal(classifyQuestion("现在几点"), "general", "判不出的不去看项目记录、翻说明书");
  assert.equal(classifyQuestion("你好", true), "project", "带着某次运行进来的一律问项目");
});

test("依据一行：说明书哪几节 + 项目记录；小节能拆出来做链接", () => {
  assert.equal(guideAnchor("8.1 聊天 / 终端"), "81-聊天--终端");
  assert.equal(guideAnchor("9.2 加一条连接（中转 / API 密钥）"), "92-加一条连接中转--api-密钥");
});

test("没问成：超时、找不到 Agent 译成白话，其余照原文", () => {
  assert.match(assistantErrorText("AI 调用超时（120s 没有新输出）。"), /^两分钟没有任何新动静/);
  assert.match(assistantErrorText("AI 调用超时（240s 没有新输出）。无输出"), /^四分钟没有任何新动静/);
  assert.match(assistantErrorText("AI 调用超时（600s）。"), /^答了十分钟还没答完/);
  assert.match(assistantErrorText("未找到 claude（PATH 与常见安装目录均无）"), /找不到/);
  assert.equal(assistantErrorText("Error: something odd"), "something odd");
});

test("resolveTurnParts：优先消费第一档 MCP 结构化提议，缺省无缝回落到文本块解析", () => {
  const tier1 = resolveTurnParts(
    {
      answer: "已核对终稿与投稿清单，建议起草一版审稿回复任务。\n\n[[项目页]]",
      basis: "说明书「3.2 添加项目」 · 项目助手 Agent（只读 + Mesa 工具）",
      proposals: {
        workOrder: {
          target: "goal",
          title: "起草审稿回复",
          task: "整理审稿人意见并写 response letter",
          done: "产出 manuscript/rebuttal.md",
          inputs: ["manuscript/final.md"],
        },
        memories: [{ text: "图表标题统一用英文", source: "README.md" }],
        actions: [
          { kind: "schedule", label: "" },
          { kind: "step", step: 2, label: "" },
          { kind: "step", step: 99, label: "越界步骤应忽略" },
        ],
        guideHeadings: ["8.1 聊天 / 终端", "3.2 添加项目"],
      },
    },
    5,
  );
  assert.equal(tier1.text, "已核对终稿与投稿清单，建议起草一版审稿回复任务。");
  assert.equal(tier1.order?.title, "起草审稿回复");
  assert.deepEqual(tier1.order?.inputs, ["manuscript/final.md"]);
  assert.deepEqual(tier1.rememberItems, [{ text: "图表标题统一用英文", source: "README.md" }]);
  assert.deepEqual(tier1.remembers, ["图表标题统一用英文"]);
  assert.deepEqual(
    tier1.actions.map((a) => [a.kind, a.step, a.text, a.label]),
    [
      ["project", null, "schedule", "去定时任务核对"],
      ["step", 2, "", "看第 2 步"],
    ],
  );
  assert.deepEqual(tier1.guideHeadings, ["8.1 聊天 / 终端", "3.2 添加项目"]);

  // 第二档 / 旧记录：无 proposals 时无缝走文本块解析
  const tier2 = resolveTurnParts(
    {
      answer: "已起草：\n:::派活\n交给：第 2 步\n标题：补两篇近两年文献\n要做：补读最新综述\n怎样算做完：更新 notes/index.json\n:::\n:::记下\n统一用 ACS 引用样式\n:::",
      basis: "说明书「2 工作台」 · 这个项目的记录",
    },
    5,
  );
  assert.equal(tier2.order?.target, "step");
  assert.equal(tier2.order?.step, 2);
  assert.deepEqual(tier2.remembers, ["统一用 ACS 引用样式"]);
  assert.deepEqual(tier2.guideHeadings, ["2 工作台"]);
});

test("提速：寒暄本地回", async () => {
  const { localReply } = await import("../src/project-assistant.ts");
  assert.match(localReply("你好", 15) ?? "", /^你好！/);
  assert.match(localReply("你好", 15, true) ?? "", /项目群/);
  assert.ok(!(localReply("你好", 15, true) ?? "").includes("Mesa 怎么用"));
  assert.match(localReply("你好呀", 8) ?? "", /^早！/);
  assert.match(localReply("hi", 23) ?? "", /这么晚/);
  assert.equal(localReply("谢谢！", 10), "不客气，有事再叫我。");
  assert.equal(localReply("你好，第 3 步为什么出错", 10), null, "带了正事的交给 AI");
  assert.equal(localReply("现在几点", 10), null);
});

// ===== 接活（2026-11-05，docs/design-assistant-intake.md）=====

test("接活分流：交代要做的事归 request；问出错原因仍是查错；上一轮问过一句、起草过单子时接着走", async () => {
  const { classifyQuestion, previousTurnHint, wantsInspect } = await import("../src/project-assistant.ts");
  for (const q of ["帮我把这周的实验记录整理成组会汇报", "整理一下 lab 里的记录", "下周要准备组会", "我需要一份下一轮实验的方案", "画一张剂量响应曲线"]) {
    assert.equal(classifyQuestion(q), "request", q);
  }
  assert.equal(classifyQuestion("帮我看看第 3 步为什么失败"), "project", "带「为什么」「失败」的是查错");
  assert.equal(classifyQuestion("怎么换模型"), "howto");
  const asked = previousTurnHint("先问一句。\n\n:::问\n问题：讲多长时间？\n选项：10 分钟｜20 分钟\n:::");
  assert.deepEqual(asked, { asked: true, drafted: false });
  assert.equal(classifyQuestion("20 分钟", false, asked), "request", "回答上一轮的问题");
  assert.equal(classifyQuestion("好的", false, asked), "chat", "寒暄照旧");
  const drafted = previousTurnHint("单子起好了。\n:::派活\n交给：新目标\n要做：x\n:::");
  assert.equal(classifyQuestion("交付改成 pptx", false, drafted), "request", "接着改单子");
  assert.equal(classifyQuestion("交付改成 pptx", false, previousTurnHint("单子\n:::派活\n交给：新目标\n要做：x\n:::", true)), "general", "派过的不再接着改");
  assert.equal(wantsInspect("帮我整理记录", "request"), true, "起草前只读查看");
});

test("派活单 v2：可省各栏、路径只收项目内相对路径、技能拆名", async () => {
  const { parseWorkOrder, parseOrderPaths } = await import("../src/project-assistant.ts");
  const answer = `准备好了。

:::派活
交给：新目标
标题：11 月第一周组会汇报
要做：把 11-01 到 11-05 的记录整理成 20 分钟组会
依据材料：
- lab/2026-11-01.md（周一）
- \`data/raw/batch3.csv\`
- /etc/passwd
- ../secret
交付物：output/group-meeting/2026-11-06/slides.html
怎样算做完：每页结论有出处
按任务：「组会汇报」
用到的技能：slides-deck、figure-forge
先定下的假设：只讲第三批
要停下来问的：无
:::`;
  const { text, order } = parseWorkOrder(answer, 0);
  assert.equal(text, "准备好了。");
  assert.deepEqual(order!.inputs, ["lab/2026-11-01.md", "data/raw/batch3.csv"], "绝对路径与 .. 去掉，括号说明与反引号去掉");
  assert.equal(order!.deliver, "output/group-meeting/2026-11-06/slides.html");
  assert.equal(order!.basedOn, "组会汇报");
  assert.deepEqual(order!.skills, ["slides-deck", "figure-forge"]);
  assert.equal(order!.assumptions, "只讲第三批");
  assert.equal(order!.mustAsk, undefined, "写「无」等于没写");
  assert.deepEqual(parseOrderPaths("a.csv、C:\\x\\y.csv、~/z、./b/c.md"), ["a.csv", "b/c.md"]);
  const old = parseWorkOrder(":::派活\n交给：第 1 步\n要做：改脚本\n怎样算做完：能跑\n:::", 2).order!;
  assert.equal(old.inputs, undefined, "旧四栏单子照旧解析");
});

test("派活单 v2：正文带依据、假设、做法与科研通则", async () => {
  const { workOrderGoalText, workOrderMessage, RESEARCH_ORDER_RULES } = await import("../src/project-assistant.ts");
  const order = {
    target: "goal" as const,
    step: null,
    title: "周报",
    task: "汇总本周进展",
    done: "数字可重算",
    inputs: ["lab/"],
    assumptions: "写给导师",
  };
  const goal = workOrderGoalText(order, { research: true, method: "按内置任务「进展周报」的做法：\n1. 只写有记录的事" });
  assert.match(goal, /依据材料（先从这些看起）：\n- lab\//);
  assert.match(goal, /先定下的假设（不对就先停下来问我）：写给导师/);
  assert.match(goal, /按内置任务「进展周报」的做法/);
  assert.ok(goal.includes(RESEARCH_ORDER_RULES), "科研项目带通则");
  assert.ok(!workOrderGoalText(order).includes("科研通则"), "非科研不带");
  assert.match(workOrderMessage({ ...order, target: "step", step: 1, basedOn: "我的周报" }), /按「我的周报」的做法来做/);
});

test("问清楚：一次一个问题，选项最多四个", async () => {
  const { parseClarify } = await import("../src/project-assistant.ts");
  const { text, ask } = parseClarify("要先问一句。\n\n:::问\n问题：讲多长时间？\n选项：10 分钟｜20 分钟|30 分钟｜45 分钟｜一小时\n:::");
  assert.equal(text, "要先问一句。");
  assert.deepEqual(ask, { question: "讲多长时间？", options: ["10 分钟", "20 分钟", "30 分钟", "45 分钟"] });
  assert.equal(parseClarify(":::问\n选项：a｜b\n:::").ask, null, "没写问题不要");
  assert.equal(parseClarify("没有问题").ask, null);
});

test("接活干跑实证：同一栏写好几行要累加；动作标记写成 ::: 块也认", async () => {
  const { parseWorkOrder, parseAssistantAnswer } = await import("../src/project-assistant.ts");
  const { order, text } = parseWorkOrder(
    "单子：\n:::派活\n交给：新目标\n要做：做汇报\n依据材料：data/a.csv\n依据材料：lab/b.md\n:::\n\n:::商量|1 µM 那两孔保留还是剔除\n:::",
    0,
  );
  assert.deepEqual(order!.inputs, ["data/a.csv", "lab/b.md"]);
  const parsed = parseAssistantAnswer(text, 0);
  assert.deepEqual(parsed.actions.map((a) => [a.kind, a.text]), [["discuss", "1 µM 那两孔保留还是剔除"]]);
  assert.equal(parsed.text, "单子：", "块原文不露给人");
  assert.match(parseAssistantAnswer(":::不认识\n:::", 0).text, /不认识/, "不认识的块照原文留着");
});

test("三期：派活单「定时」一栏", async () => {
  const { parseWorkOrder } = await import("../src/project-assistant.ts");
  const { order } = parseWorkOrder(":::派活\n交给：新目标\n要做：出周报\n定时：每周五 17:00\n:::", 0);
  assert.equal(order!.schedule, "每周五 17:00");
});

test("话与事实分开：声称自己做了动作的句子换成如实说明，如实的话不动", async () => {
  const { guardClaims, CLAIM_NOTE } = await import("../src/project-assistant.ts");
  const a = guardClaims("好，就当你点了派出去——这个活已经派出去了，你先忙别的。\n\n材料都核对过。我会让它写完先出一份草稿。我已经帮你开工了。");
  assert.equal(a.flagged, true);
  assert.equal(a.text, `${CLAIM_NOTE}\n\n材料都核对过。${CLAIM_NOTE}`, "段落留着，连着两句只留一条说明");
  for (const ok of [
    "你上午派出去的周报停了，点「接着做」就能接着写。",
    "第 2 步的 AI 已经开工了，正在读文献。",
    "我去看了记录。",
    "我不能帮你派出去，要你点单子上的「派出去」。",
    "我不会替你开工，也不会替你点按钮。",
  ]) {
    assert.equal(guardClaims(ok).flagged, false, ok);
  }
  const list = guardClaims("- 我已经帮你派出去。\n- 材料核对过了。");
  assert.equal(list.text, `- ${CLAIM_NOTE}\n- 材料核对过了。`, "保留行首列表符");
});

test("起草项目知识时一次可记多条：最多五块，去重，块前或块内依据行收进 items、不残留正文", async () => {
  const { parseRemember } = await import("../src/project-assistant.ts");
  const blocks = ["引用一律 [@键]", "图上画原始数据点", "引用一律 [@键]", "不用方法 X", "术语 HER 首次写全称", "温度单位用 °C", "多出来的"]
    .map((t, i) => (i % 2 === 0 ? `依据：README.md\n:::记下\n${t}\n:::` : `:::记下\n依据：AGENTS.md\n${t}\n:::`))
    .join("\n\n");
  const r = parseRemember(`从 README 里找到这些：\n\n${blocks}`);
  assert.deepEqual(r.remembers, ["引用一律 [@键]", "图上画原始数据点", "不用方法 X", "术语 HER 首次写全称", "温度单位用 °C"]);
  assert.equal(r.items[0].source, "README.md");
  assert.equal(r.items[1].source, "AGENTS.md");
  assert.equal(r.remember, "引用一律 [@键]");
  assert.equal(r.text, "从 README 里找到这些：");
});

test("问一轮怎么样（2026-11-11 大纲核对）：按问项目走、只读查看；说了要改的按要做事；问 Mesa 里怎么检查的两样都看", () => {
  assert.equal(classifyQuestion("大纲这轮怎么样"), "project");
  assert.equal(classifyQuestion("帮我看看有没有问题"), "project", "原来被「帮我」当成要做事");
  assert.equal(classifyQuestion("第 3 步合不合格"), "project");
  assert.equal(classifyQuestion("核对一下大纲"), "project");
  assert.equal(classifyQuestion("检查一下引用并改掉"), "request");
  assert.equal(classifyQuestion("怎么核对引用"), "mixed");
  assert.equal(classifyQuestion("帮我看看"), "general", "什么都没说的仍判不出");
  assert.equal(wantsInspectFn("大纲这轮怎么样", "project"), true);
  assert.equal(wantsInspectFn("帮我看看有没有问题", "project"), true);
  assert.equal(isReviewAsk("帮我看看"), true, "在评审页只说一句也算，看评审页开着的那一步");
  assert.equal(isReviewAsk("检查一下引用并改掉"), false);
  assert.equal(isReviewAsk("现在到哪了"), false);
});

test("resolveTurnParts：补料单提议越界拦截与正常解析", () => {
  const ok = resolveTurnParts(
    {
      answer: "需要退回文献检索补两篇。",
      proposals: {
        reworkOrder: {
          toStep: 1,
          fromStep: 3,
          topics: ["§3.2 失活机理近三年文献"],
          reason: "大纲覆盖检查缺近三年综述",
          clues: "in-situ XAS",
          scale: 5,
        },
      },
    },
    5,
  );
  assert.equal(ok.rework?.toStep, 1);
  assert.equal(ok.rework?.fromStep, 3);
  assert.equal(ok.rework?.scale, 5);

  const bad = resolveTurnParts(
    {
      answer: "非法退回",
      proposals: {
        reworkOrder: { toStep: 4, fromStep: 2, topics: ["x"], reason: "r" },
      },
    },
    5,
  );
  assert.equal(bad.rework, null);
});

test("动作直达验收与问答文件路径提取：提取项目内相对路径、排除 URL/绝对路径/越界路径", async () => {
  const { extractReferencedPaths } = await import("../src/project-assistant.ts");
  const { actions } = parseAssistantAnswer("做完了。[[项目页|goal:task-88]]", 3);
  assert.deepEqual(actions, [{ kind: "project", step: null, text: "goal:task-88", label: "去验收" }]);

  const paths = extractReferencedPaths(
    "建议核对 `output/review-final.pdf`、`manuscript/review-report.md:12-30`、submission/figure-permissions.md，" +
      "不要带 /etc/passwd、../secret.txt、https://example.com/a.pdf、.ccode/project.toml。",
  );
  assert.deepEqual(paths, [
    "output/review-final.pdf",
    "manuscript/review-report.md",
    "submission/figure-permissions.md",
  ]);
});

test("后续对话分流升级与 @ 文件引用补全", async () => {
  const { extractAtMentionQuery, filterMentionFiles } = await import("../src/project-assistant.ts");
  // 投后与内容核对类提问命中 project，不再掉进 general
  assert.equal(classifyQuestion("稿子里图 5 对应哪几篇文献？"), "project");
  assert.equal(classifyQuestion("目标期刊 EER 对摘要字数要求是什么"), "mixed");
  assert.equal(classifyQuestion("定时任务和文献雷达现在开着吗"), "project");
  assert.equal(classifyQuestion("核查一下 `output/review-final.pdf` 里写了什么"), "project");
  assert.equal(wantsInspectFn("核查一下 `output/review-final.pdf` 里写了什么", "project"), true);
  assert.equal(wantsInspectFn("稿子里图 5 对应哪几篇文献？", "project"), true);
  // @ 引用文件解析（邮箱不误触发）
  assert.equal(extractAtMentionQuery("foo@bar.com", 11), null);
  assert.deepEqual(extractAtMentionQuery("帮我看 @review", 11), { start: 4, end: 11, query: "review" });
  const files = [
    { path: "papers/included.json", modifiedMs: 100 },
    { path: "output/review-final.pdf", modifiedMs: 300 },
    { path: "manuscript/review-final.md", modifiedMs: 200 },
  ];
  assert.deepEqual(
    filterMentionFiles(files, "review").map((f) => f.path),
    ["output/review-final.pdf", "manuscript/review-final.md"],
  );
  assert.deepEqual(
    filterMentionFiles(files, "out pdf").map((f) => f.path),
    ["output/review-final.pdf"],
  );
});

test("历史问答搜索：支持大小写无关与空格分多词联合过滤，覆盖提问、回答和派活标题", async () => {
  const { filterTurnsByQuery } = await import("../src/project-assistant.ts");
  const turns = [
    { question: "审稿意见怎么回？", answer: "用 rebuttal 模板逐条写", dispatched: { title: "审稿意见回复" } },
    { question: "EER 投稿材料差什么？", answer: "还差 Cover Letter 和转载许可", dispatched: null },
    { question: "帮我查 bib 重复", answer: "共发现 2 条重复", dispatched: { title: "核对引文库" } },
  ];
  assert.equal(filterTurnsByQuery(turns, "   ").length, 3);
  assert.deepEqual(
    filterTurnsByQuery(turns, "rebuttal").map((t) => t.question),
    ["审稿意见怎么回？"],
  );
  assert.deepEqual(
    filterTurnsByQuery(turns, "eer cover").map((t) => t.question),
    ["EER 投稿材料差什么？"],
  );
  assert.deepEqual(
    filterTurnsByQuery(turns, "引文库 重复").map((t) => t.question),
    ["帮我查 bib 重复"],
  );
  assert.equal(filterTurnsByQuery(turns, "不存在的词").length, 0);
});

test("第一档真 Agent 持久会话支持 Claude Code / Codex / Kimi Code，且均属于进程级只读查看集合", () => {
  assert.deepEqual([...TIER1_ASSISTANT_AGENTS], ["claude-code", "codex", "kimi"]);
  for (const agent of TIER1_ASSISTANT_AGENTS) {
    assert.ok(INSPECT_AGENTS.includes(agent), `${agent} 必须同时具备只读查看能力`);
  }
});

test("MCP 起草的专家卡与改动卡进到这一轮：记忆类并进「记进项目知识」，其余单独出卡", () => {
  const parts = resolveTurnParts(
    {
      answer: "起草好了，等你点。",
      proposals: {
        proposedExpert: { id: "biostat", name: "生物统计顾问", role: "advisor", summary: "看功效", instructions: "只读审视统计" },
        draftApply: { targetKind: "brief_rule", title: "时态", summary: "统一过去时", content: "- 描述已有文献用一般过去时", step: 4 },
      },
    },
    5,
  );
  assert.equal(parts.expert?.name, "生物统计顾问");
  assert.equal(parts.draftApply?.targetKind, "brief_rule");
  assert.equal(parts.draftApply?.step, 4);

  const memo = resolveTurnParts(
    { answer: "x", proposals: { draftApply: { targetKind: "memory", title: "偏好", summary: "", content: "图一律用英文标注" } } },
    5,
  );
  assert.equal(memo.draftApply, null);
  assert.ok(memo.rememberItems.some((it) => it.text === "图一律用英文标注"));

  const bad = resolveTurnParts(
    { answer: "x", proposals: { draftApply: { targetKind: "rm_rf", title: "t", summary: "", content: "c", step: 9 } } },
    5,
  );
  assert.equal(bad.draftApply, null);

  const settings = resolveTurnParts(
    {
      answer: "已帮你定好全局设定。",
      proposals: {
        settingsApplied: {
          items: [
            { key: "去向", value: "投期刊" },
            { key: " ", value: "忽略空键" },
          ],
          previousSettings: ["去向：待定"],
        },
      },
    },
    5,
  );
  assert.deepEqual(settings.settingsApplied, {
    items: [{ key: "去向", value: "投期刊" }],
    previousSettings: ["去向：待定"],
  });
});

test("R04 V04A：助手动作按规范化动作 ID 幂等去重，且全部动作种类均对应真实处理器", async () => {
  const { readFileSync } = await import("node:fs");
  const { assistantActionId } = await import("../src/project-assistant.ts");
  const handlersSrc = readFileSync("src/assistant-actions.ts", "utf8");

  assert.equal(assistantActionId("schedule", null, ""), "act:project:schedule");
  assert.equal(assistantActionId("project", null, "schedule"), "act:project:schedule");
  assert.equal(assistantActionId("report_mesa_bug", null, "崩溃"), "act:report");

  const resolved = resolveTurnParts(
    {
      answer: "请核对定时任务与目标验收。",
      proposals: {
        actions: [
          { id: "act:project:schedule", kind: "schedule" },
          { id: "act:project:schedule", kind: "project", text: "schedule" },
          { kind: "project", text: "goal:g-42" },
          { kind: "project", text: "goal:g-42" },
          { kind: "report_mesa_bug", text: "点击闪退" },
        ],
      },
    },
    4,
  );
  assert.equal(resolved.actions.length, 3, "等价动作 ID 去重后保留单条");
  for (const kind of [
    "step",
    "review",
    "project",
    "agents",
    "profiles",
    "settings",
    "mail",
    "split",
    "discuss",
    "consult",
    "report",
  ] as const) {
    assert.match(
      handlersSrc,
      new RegExp(`case\\s+"${kind}":`),
      `动作 ${kind} 必须在 runAssistantAction 具备真实 case 处理分支`,
    );
  }
});

test("R26 / V26A：询问昨天进度组装本地事实快照并定位原任务，请原人继续优先复用存活运行且跨端原子领取只产生单动作", async () => {
  const {
    buildFactualProgressSnapshot,
    executeClaimedOriginalContinuation,
    isYesterdayProgressQuery,
    resolveOriginalAssigneeContinuation,
  } = await import("../src/assistant-main-bridge.ts");

  assert.equal(isYesterdayProgressQuery("我昨天做到哪里了？"), true);
  assert.equal(isYesterdayProgressQuery("上次进度停在哪一步"), true);
  assert.equal(isYesterdayProgressQuery("电流密度的定义是什么"), false);

  const snap = buildFactualProgressSnapshot({
    projectRoot: "/proj/her",
    events: [
      {
        id: "ev-1",
        kind: "adoption_receipt",
        title: "已采纳文献检索清单",
        summary: "保存 42 篇纳入记录",
        at: "2026-12-16T18:20:00Z",
        stepIndex: 0,
        stepName: "文献检索",
        sourcePath: "papers/included.json",
      },
      {
        id: "ev-2",
        kind: "step_work",
        title: "结构化精读进行中",
        summary: "已完成前 15 篇条件提取",
        at: "2026-12-16T21:45:00Z",
        stepIndex: 1,
        stepName: "结构化精读",
        worktreePath: "/proj/her-wt-reading",
        sourcePath: "notes/index.json",
      },
    ],
  });
  assert.equal(snap.hasFacts, true);
  assert.equal(snap.returnTarget.focus, "step");
  assert.equal(snap.returnTarget.stepIndex, 1);
  assert.match(snap.returnTarget.buttonLabel, /回到原步骤：结构化精读/);

  // 原负责人运行仍存活 -> 优先复用既有运行（reuse_existing_run），spawnNewRun=false
  const plan = resolveOriginalAssigneeContinuation({
    projectRoot: "/proj/her",
    recipientQuery: "原来那位",
    channel: "desktop",
    candidates: [
      {
        assigneeId: "step-2",
        displayName: "结构化精读",
        kind: "step",
        stepIndex: 1,
        worktreePath: "/proj/her-wt-reading",
        runId: "run-live-77",
        running: true,
        permissionTier: "write_tree",
        profileOnline: true,
        lastActiveAt: "2026-12-16T21:45:00Z",
      },
    ],
  });
  assert.equal(plan.ok, true);
  if (plan.ok) {
    assert.equal(plan.mode, "reuse_existing_run");
    assert.equal(plan.reusedRunId, "run-live-77");
    assert.equal(plan.spawnNewRun, false);
  }

  // 桌面与手机端同时点击「请原人继续」：通过 R32 operationId 原子认领，端间只产生 1 次留话动作
  let claimed = false;
  let resolvedRecord: any = null;
  const mailSent: Array<{ runId: string; text: string }> = [];
  const fakeClaimInvoke = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    if (cmd === "assistant_claim_dispatch") {
      if (!claimed) {
        claimed = true;
        return {
          acquired: true,
          claim: {
            operationId: "dc-r26-001",
            projectRoot: String(args?.projectRoot ?? ""),
            turnAt: String(args?.turnAt ?? ""),
            source: String(args?.source ?? "desktop"),
            state: "claimed",
            claimedAt: "2026-12-17T00:00:00Z",
            updatedAt: "2026-12-17T00:00:00Z",
          },
        } as T;
      }
      return {
        acquired: false,
        claim: {
          operationId: "dc-r26-001",
          projectRoot: String(args?.projectRoot ?? ""),
          turnAt: String(args?.turnAt ?? ""),
          source: "desktop",
          state: resolvedRecord ? "dispatched" : "claimed",
          claimedAt: "2026-12-17T00:00:00Z",
          updatedAt: "2026-12-17T00:00:01Z",
          record: resolvedRecord,
        },
      } as T;
    }
    if (cmd === "assistant_resolve_dispatch_claim") {
      resolvedRecord = args?.record ?? null;
      return {
        operationId: "dc-r26-001",
        projectRoot: String(args?.projectRoot ?? ""),
        turnAt: String(args?.turnAt ?? ""),
        source: "desktop",
        state: "dispatched",
        claimedAt: "2026-12-17T00:00:00Z",
        updatedAt: "2026-12-17T00:00:01Z",
        record: resolvedRecord,
      } as T;
    }
    throw new Error(`unexpected cmd ${cmd}`);
  };

  const baseOrder = {
    target: "step" as const,
    step: 2,
    title: "继续精读后 10 篇",
    task: "继续处理剩余纳入文献",
    done: "更新 notes/index.json",
  };
  const [desktopRes, phoneRes] = await Promise.all([
    executeClaimedOriginalContinuation({
      projectRoot: "/proj/her",
      turnAt: "2026-12-17T00:00:00Z",
      source: "desktop",
      instruction: "继续处理剩余纳入文献",
      plan,
      order: baseOrder,
      invokeFn: fakeClaimInvoke,
      sendMailToExistingRun: async (runId, text) => {
        mailSent.push({ runId, text });
        return { mailId: "mail-1" };
      },
      resumeClosedAssignee: async () => ({}),
    }),
    executeClaimedOriginalContinuation({
      projectRoot: "/proj/her",
      turnAt: "2026-12-17T00:00:00Z",
      source: "phone",
      instruction: "继续处理剩余纳入文献",
      plan,
      order: baseOrder,
      invokeFn: fakeClaimInvoke,
      sendMailToExistingRun: async (runId, text) => {
        mailSent.push({ runId, text });
        return { mailId: "mail-2" };
      },
      resumeClosedAssignee: async () => ({}),
    }),
  ]);
  assert.equal(mailSent.length, 1, "跨端并发触发只产生 1 个动作");
  assert.equal(mailSent[0]!.runId, "run-live-77");
  assert.equal(Number(desktopRes.executedByCaller) + Number(phoneRes.executedByCaller), 1);
});

test("R26 / V26B：退役工具、同名收件人、权限不足、离线或状态未知时只给可执行下一步，绝不广播或虚报开工", async () => {
  const {
    evaluateConvergedActionGate,
    resolveOriginalAssigneeContinuation,
  } = await import("../src/assistant-main-bridge.ts");

  // 1. 退役工具（delegate / run_own / consult_create）
  for (const retired of ["delegate", "run_own", "consult_create"]) {
    const g = evaluateConvergedActionGate(retired, "desktop");
    assert.equal(g.allowed, false);
    assert.equal(g.failureCode, "retired_tool");
    assert.equal(g.claimedStarted, false);
    assert.ok(g.nextStep.length > 8);
  }

  // 2. 同名收件人歧义（两位同名「方法学顾问」）：不广播、不盲猜第一位
  const dup = resolveOriginalAssigneeContinuation({
    projectRoot: "/proj/her",
    recipientQuery: "方法学顾问",
    channel: "desktop",
    candidates: [
      {
        assigneeId: "adv-1",
        displayName: "方法学顾问",
        kind: "advisor",
        runId: "run-adv-1",
        running: true,
        permissionTier: "discuss",
        lastActiveAt: "2026-12-16T20:00:00Z",
      },
      {
        assigneeId: "adv-2",
        displayName: "方法学顾问",
        kind: "advisor",
        runId: "run-adv-2",
        running: true,
        permissionTier: "discuss",
        lastActiveAt: "2026-12-16T19:00:00Z",
      },
    ],
  });
  assert.equal(dup.ok, false);
  if (!dup.ok) {
    assert.equal(dup.failureCode, "ambiguous_recipient");
    assert.equal(dup.launchedRuns, 0);
    assert.equal(dup.claimedStarted, false);
    assert.equal(dup.ambiguousCandidates?.length, 2);
    assert.match(dup.nextStep, /不会群发广播/);
  }

  // 3. 权限不足（手机端触发桌面专属动作 & 只读会话请求写盘）
  const phoneGate = evaluateConvergedActionGate("review", "phone");
  assert.equal(phoneGate.allowed, false);
  assert.equal(phoneGate.failureCode, "insufficient_permission");

  const roWrite = resolveOriginalAssigneeContinuation({
    projectRoot: "/proj/her",
    explicitAssigneeId: "adv-1",
    channel: "desktop",
    requiresWrite: true,
    candidates: [
      {
        assigneeId: "adv-1",
        displayName: "方法学顾问",
        kind: "advisor",
        runId: "run-adv-1",
        running: true,
        permissionTier: "discuss",
        lastActiveAt: "2026-12-16T20:00:00Z",
      },
    ],
  });
  assert.equal(roWrite.ok, false);
  if (!roWrite.ok) {
    assert.equal(roWrite.failureCode, "insufficient_permission");
    assert.equal(roWrite.launchedRuns, 0);
  }

  // 4. 连接离线或配额受阻
  const offline = resolveOriginalAssigneeContinuation({
    projectRoot: "/proj/her",
    explicitAssigneeId: "step-1",
    channel: "desktop",
    candidates: [
      {
        assigneeId: "step-1",
        displayName: "文献检索",
        kind: "step",
        runId: "run-1",
        running: false,
        permissionTier: "write_tree",
        profileOnline: false,
        profileBlockedReason: "登录令牌已过期",
        lastActiveAt: "2026-12-16T18:00:00Z",
      },
    ],
  });
  assert.equal(offline.ok, false);
  if (!offline.ok) {
    assert.equal(offline.failureCode, "connection_offline");
    assert.equal(offline.launchedRuns, 0);
    assert.match(offline.nextStep, /连接管理/);
  }

  // 5. 状态未知（pending_verify）不自动重发
  const unknownState = resolveOriginalAssigneeContinuation({
    projectRoot: "/proj/her",
    explicitAssigneeId: "step-1",
    channel: "desktop",
    previousClaimState: "pending_verify",
    previousOperationId: "dc-unknown-9",
    candidates: [
      {
        assigneeId: "step-1",
        displayName: "文献检索",
        kind: "step",
        runId: "run-1",
        running: true,
        permissionTier: "write_tree",
        lastActiveAt: "2026-12-16T18:00:00Z",
      },
    ],
  });
  assert.equal(unknownState.ok, false);
  if (!unknownState.ok) {
    assert.equal(unknownState.failureCode, "delivery_state_unknown");
    assert.equal(unknownState.launchedRuns, 0);
    assert.match(unknownState.nextStep, /不会自动补发/);
  }
});
