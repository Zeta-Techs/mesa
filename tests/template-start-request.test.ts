import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PIPELINE_TEMPLATES, pipelineStepsForTemplate } from "../src/pipeline-presets.ts";
import { appliedTemplateIds, nextSubmission } from "../src/template-flow.ts";
import { consumeTemplateStart, requestTemplateStart, subscribeTemplateStart, topicFromChat } from "../src/template-start-request.ts";

const steps = (id: string, mode: "initial" | "revision" = "initial", round = 1) =>
  pipelineStepsForTemplate(PIPELINE_TEMPLATES.find((t) => t.id === id)!, mode, round);

test("topicFromChat：说清楚了主题才带，找不准给空", () => {
  const said: [string, string][] = [
    ["我想写一篇关于 GLP-1 受体激动剂心血管结局的英文综述", "GLP-1 受体激动剂心血管结局"],
    ["准备写一氧化碳电还原方向的综述", "一氧化碳电还原"],
    ["我的课题是：好氧颗粒污泥的稳定性，先随便聊聊", "好氧颗粒污泥的稳定性"],
    ["帮我做研究生心理健康的论文", "研究生心理健康"],
    ["I want to write a review on single-atom catalysts for HER.", "single-atom catalysts for HER"],
  ];
  for (const [text, topic] of said) assert.equal(topicFromChat([text]), topic, text);
  for (const text of ["我想写一篇综述", "写一篇 SCI 论文要多久", "帮我写毕业论文", "这篇论文讲了什么", "今天先到这"]) {
    assert.equal(topicFromChat([text]), "", text);
  }
  assert.equal(topicFromChat(["那就开始吧", "想写钙钛矿稳定性的综述"]), "钙钛矿稳定性", "最近一句没有就往前找");
});

test("打开请求按项目存、取一次就没，监听能收到", () => {
  let heard = 0;
  const stop = subscribeTemplateStart(() => { heard += 1; });
  requestTemplateStart("C:\\Proj\\A", { templateId: "review", topic: "x" }, true);
  requestTemplateStart("", { templateId: null }, true);
  stop();
  assert.equal(heard, 1);
  assert.equal(consumeTemplateStart("C:/proj/b", true), null);
  assert.equal(consumeTemplateStart("c:/proj/a/", true)?.templateId, "review");
  assert.equal(consumeTemplateStart("C:\\Proj\\A", true), null);
});

test("nextSubmission / appliedTemplateIds：没投过给首投，投过给下一轮返修；投稿返修不会被判成已在流程里", () => {
  const paper = steps("research-paper");
  const submitted = [...paper, ...steps("submission-rebuttal")];
  const round1 = [...submitted, ...steps("submission-rebuttal", "revision", 1)];
  assert.deepEqual(nextSubmission(paper), { mode: "initial", round: 1 });
  assert.deepEqual(nextSubmission(paper, "revision"), { mode: "revision", round: 1 });
  assert.deepEqual(nextSubmission(submitted), { mode: "revision", round: 1 });
  assert.deepEqual(nextSubmission(round1), { mode: "revision", round: 2 });
  assert.deepEqual([...appliedTemplateIds(round1)], ["research-paper"]);
});

test("AI 能递的模板与内置模板一一对应", () => {
  const rust = readFileSync("src-tauri/src/main_chat_action_targets.rs", "utf8");
  const block = rust.slice(rust.indexOf("RESEARCH_TEMPLATES"), rust.indexOf("];"));
  const pairs = [...block.matchAll(/\("([^"]+)", "([^"]+)"\)/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(pairs, PIPELINE_TEMPLATES.map((t) => [t.id, t.name]));
});
