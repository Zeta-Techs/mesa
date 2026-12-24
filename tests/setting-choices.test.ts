import test from "node:test";
import assert from "node:assert/strict";
import {
  MAIN_CHAT_PRIMARY_STARTERS,
  answerWithFollowUp,
  buildPostApplyInvitation,
  customPlaceholderFor,
  isSettingOptionHidden,
  parseSettingLine,
  partitionMainChatSettings,
  topicPlaceholder,
} from "../src/setting-choices.ts";
import { PIPELINE_TEMPLATES } from "../src/pipeline-presets.ts";

test("短选项画成点选，说明 / 示例照旧输入框", () => {
  assert.deepEqual(parseSettingLine("综述深度：（标准档 / 严格检索档）").options, ["标准档", "严格检索档"]);
  assert.deepEqual(parseSettingLine("去向：（投期刊 / 毕业论文一章 / 课程作业）").options, ["投期刊", "毕业论文一章", "课程作业"]);
  assert.equal(parseSettingLine("目标期刊：（冲高一档 / 求稳妥投；决定字数与格式）").options, null);
  assert.equal(parseSettingLine("学位类型与学校模板：（如 硕士 / 校内 LaTeX 模板）").options, null);
  assert.equal(parseSettingLine("答辩时间：（倒推各章节的截止）").options, null);
  assert.equal(parseSettingLine("答辩时间：（倒推各章节的截止）").q, "答辩时间");
});

test("英文综述：去向排第一，六项都是点选，读者档面向科研综述", () => {
  const review = PIPELINE_TEMPLATES.find((t) => t.id === "review")!;
  const fields = review.projectSettings!.map(parseSettingLine);
  assert.equal(fields.length, 6);
  assert.equal(fields[0].q, "去向");
  for (const f of fields) assert.ok(f.options, `${f.q} 应是点选`);
  const audience = fields.find((f) => f.q === "读者与文风")!;
  assert.deepEqual(audience.options, ["偏同行专家", "跨领域与入门读者"]);
});

test("追问只在命中对应选项且有内容时并进答案", () => {
  assert.equal(answerWithFollowUp("去向", "投期刊", "Chemical Reviews"), "投期刊（目标期刊：Chemical Reviews）");
  assert.equal(answerWithFollowUp("去向", "投期刊", "  "), "投期刊");
  assert.equal(answerWithFollowUp("去向", "课程作业", "Chemical Reviews"), "课程作业");
  assert.equal(
    answerWithFollowUp("综述角度", "聚焦某个子问题", "酸性介质下非贵金属催化剂稳定性"),
    "聚焦某个子问题（具体：酸性介质下非贵金属催化剂稳定性）",
  );
  assert.equal(answerWithFollowUp("综述角度", "聚焦某个子问题", " "), "聚焦某个子问题");
  assert.equal(answerWithFollowUp("综述角度", "领域全景", "x"), "领域全景");
});

test("非期刊去向隐藏目标篇幅的「按期刊要求」", () => {
  assert.equal(isSettingOptionHidden("目标篇幅", "按期刊要求", { 去向: "" }), false);
  assert.equal(isSettingOptionHidden("目标篇幅", "按期刊要求", { 去向: "投期刊" }), false);
  assert.equal(isSettingOptionHidden("目标篇幅", "按期刊要求", { 去向: "毕业论文一章" }), true);
  assert.equal(isSettingOptionHidden("目标篇幅", "按期刊要求", { 去向: "课程作业" }), true);
  assert.equal(isSettingOptionHidden("目标篇幅", "约 4000 词", { 去向: "课程作业" }), false);
});

test("自定义输入框按题给针对性提示，未配置时回落默认提示", () => {
  assert.match(customPlaceholderFor("文献数据抽取表"), /催化剂/);
  assert.match(customPlaceholderFor("综述角度"), /原位表征/);
  assert.equal(customPlaceholderFor("未知题"), "写你自己的答案");
});

test("主对话设定卡分区：首屏四项覆盖内置模板，英文综述锁定英文且折叠其余五项进更多设定", () => {
  assert.deepEqual(
    MAIN_CHAT_PRIMARY_STARTERS.map((s) => ({ label: s.label, badge: s.badge ?? null })),
    [
      { label: "撰写综述", badge: "英文" },
      { label: "研究论文", badge: null },
      { label: "数据分析", badge: null },
      { label: "处理已有稿件", badge: null },
    ],
  );
  const review = PIPELINE_TEMPLATES.find((t) => t.id === "review")!;
  const reviewPart = partitionMainChatSettings(
    review.id,
    review.projectSettings!.map(parseSettingLine),
  );
  assert.equal(reviewPart.fixedEnglish, true);
  assert.equal(reviewPart.purposeIndex, 0);
  assert.equal(reviewPart.languageIndex, -1);
  assert.deepEqual(reviewPart.moreIndices, [1, 2, 3, 4, 5]);

  const paper = PIPELINE_TEMPLATES.find((t) => t.id === "research-paper")!;
  const paperFields = paper.projectSettings!.map(parseSettingLine);
  const paperPart = partitionMainChatSettings(paper.id, paperFields);
  assert.equal(paperPart.fixedEnglish, false);
  assert.equal(paperFields[paperPart.purposeIndex]?.q, "目标期刊");
  assert.equal(paperFields[paperPart.languageIndex]?.q, "语种");
  assert.equal(paperPart.moreIndices.length, 3);
  assert.equal(reviewPart.foldMore && paperPart.foldMore, true);

  // 只剩一两项时不折叠：「数据放在哪」是数据处理最先要答的事
  const data = PIPELINE_TEMPLATES.find((t) => t.id === "data-processing")!;
  const dataFields = data.projectSettings!.map(parseSettingLine);
  const dataPart = partitionMainChatSettings(data.id, dataFields);
  assert.deepEqual(dataPart.moreIndices.map((i) => dataFields[i]?.q), ["数据放在哪", "数据敏感级别"]);
  assert.equal(dataPart.foldMore, false);
  assert.match(topicPlaceholder(data.id), /数据/);
  assert.notEqual(topicPlaceholder("latex-paper"), topicPlaceholder("research-paper"));

  const inviteLit = buildPostApplyInvitation(review.steps[0], "碱性电解水催化剂");
  assert.equal(inviteLit.question, "要先讨论检索范围和筛选标准吗？");
  assert.match(inviteLit.openerPrompt, /碱性电解水催化剂/);
  assert.match(inviteLit.openerPrompt, /检索范围/);
});
