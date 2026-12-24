import test from "node:test";
import assert from "node:assert/strict";
import {
  DISCUSS_FOCUS,
  discussFocus,
  discussOpeningPrompt,
  discussReuseKey,
  parseDiscussReuseKey,
} from "../src/discuss-prompt.ts";
import { PIPELINE_TEMPLATES } from "../src/pipeline-presets.ts";

test("开场白：一次一问、定了就记、推断先问、这时不执行，三百来字用户读得完", () => {
  const review = PIPELINE_TEMPLATES.find((t) => t.id === "review")!;
  for (const step of review.steps) {
    const p = discussOpeningPrompt({
      stepName: step.name, relPath: `.ccode/drafts/${step.workspaceName}.md`, workspaceName: step.workspaceName,
      seeds: step.discussionSeeds, topic: "碱性电解水非贵金属催化剂长期稳定性", surface: "main-chat",
    });
    assert.match(p, /一次只问我一个/);
    assert.match(p, /## 已定方向/);
    assert.match(p, /## 待拍板/);
    assert.match(p, /你自己的推断先问我再写/);
    assert.match(p, /只改任务书，不动手做这一步/);
    assert.ok(p.length <= 480, `${step.name} 开场白 ${p.length} 字，超出 480`);
  }
});

test("没定的全局设定与种子并进开场", () => {
  const p = discussOpeningPrompt({
    stepName: "s", relPath: "t.md", workspaceName: "zzz",
    openSettings: ["综述角度：（领域全景 / 聚焦某个子问题）", " "],
    seeds: ["主指标测到什么"],
  });
  assert.match(p, /还没定的也顺便问：综述角度；/);
  assert.match(p, /\.ccode\/project\.toml 的 settings/);
  assert.match(p, /主指标测到什么；这一步的结果拿来做什么/);
  assert.doesNotMatch(discussOpeningPrompt({ stepName: "s", relPath: "t.md" }), /project\.toml/);
});

test("英文综述五步都有专属提问方向", () => {
  const review = PIPELINE_TEMPLATES.find((t) => t.id === "review")!;
  for (const step of review.steps) {
    assert.ok(DISCUSS_FOCUS[step.workspaceName ?? ""], `${step.name} 缺提问方向`);
    assert.ok(discussFocus(step.workspaceName).length >= 3);
  }
});

test("商量对话复用键：拼出来的能拆回项目根与任务书路径（Windows 盘符里的冒号不碍事）；别的键认不出", () => {
  for (const root of ["/Users/me/HER", "C:\\Users\\me\\HER", "/p/a:b"]) {
    const key = discussReuseKey(root, ".ccode/drafts/lit-notes.md");
    assert.deepEqual(parseDiscussReuseKey(key), { projectRoot: root, relPath: ".ccode/drafts/lit-notes.md" });
  }
  assert.equal(parseDiscussReuseKey("assistant-discuss:/p:123"), null);
  assert.equal(parseDiscussReuseKey("discuss:/p/notes.md"), null);
  assert.equal(parseDiscussReuseKey(undefined), null);
});

test("精读前：选了「让 AI 提议列」才把抽取表的列放进提问方向", () => {
  const base = { stepName: "文献精读与笔记", relPath: ".ccode/drafts/lit-notes.md", workspaceName: "lit-notes" };
  assert.match(discussOpeningPrompt({ ...base, projectSettings: ["文献数据抽取表：让 AI 提议列"] }), /提议 6–10 列/);
  assert.doesNotMatch(discussOpeningPrompt({ ...base, projectSettings: ["文献数据抽取表：不需要"] }), /6–10 列/);
});

test("综述大纲商量开场：先读可写点和交接，问中心论点、角度和骨架", () => {
  const p = discussOpeningPrompt({ stepName: "综述大纲", relPath: ".ccode/drafts/outline.md", workspaceName: "outline" });
  assert.match(p, /notes\/angles\.md、notes\/handoff\.md/);
  assert.match(p, /中心论点/);
  assert.match(p, /选哪几个角度/);
  assert.match(p, /骨架/);
});
