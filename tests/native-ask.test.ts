import assert from "node:assert/strict";
import test from "node:test";
import { applyNativeAsk, initialNativeAsk, nativeAskForm, parseNativeQuestions } from "../src/native-ask.ts";

const color = {
  question: "红、绿、蓝三种颜色里，你更喜欢哪一种？",
  header: "颜色",
  multiSelect: false,
  options: [
    { label: "红", description: "选择红色" },
    { label: "绿", description: "选择绿色" },
    { label: "蓝", description: "选择蓝色" },
  ],
};
const fruit = {
  question: "下面这些水果你平时会吃哪些？",
  header: "水果",
  multiSelect: true,
  options: [{ label: "苹果" }, { label: "香蕉" }, { label: "葡萄" }],
};

test("原生提问表单：AskUserQuestion 的题目原样认出，认不出的跳过", () => {
  const qs = parseNativeQuestions([color, { header: "空" }, "坏的", fruit]);
  assert.equal(qs.length, 2);
  assert.equal(qs[0].options[1].label, "绿");
  assert.equal(qs[1].multiSelect, true);
  assert.equal(qs[1].options[0].description, null);
  assert.deepEqual(parseNativeQuestions(null), []);
});

test("只有一道单选题：选了就交，答案按题目原文作键", () => {
  const qs = parseNativeQuestions([color]);
  const st = initialNativeAsk(qs);
  const form = nativeAskForm(qs, st);
  assert.equal(form.kind, "question");
  assert.ok(form.kind === "question" && form.options.every((o) => o.checked === null));
  const r = applyNativeAsk(qs, st, { kind: "pick", index: 1 });
  assert.deepEqual(r.result, { kind: "submit", answers: { [color.question]: "绿" } });
  // 自己写答案同样一写就交
  const r2 = applyNativeAsk(qs, st, { kind: "text", text: "紫色" });
  assert.deepEqual(r2.result, { kind: "submit", answers: { [color.question]: "紫色" } });
});

test("多题 + 多选：勾选不交，选好到下一题，确认页提交；多选答案按勾选顺序连起来", () => {
  const qs = parseNativeQuestions([color, fruit]);
  let st = initialNativeAsk(qs);
  let r = applyNativeAsk(qs, st, { kind: "pick", index: 2 });
  assert.equal(r.result, null, "多题时选了先到下一题");
  st = r.state;
  assert.equal(st.current, 1);
  st = applyNativeAsk(qs, st, { kind: "pick", index: 1 }).state;
  st = applyNativeAsk(qs, st, { kind: "pick", index: 0 }).state;
  st = applyNativeAsk(qs, st, { kind: "pick", index: 1 }).state; // 取消香蕉
  st = applyNativeAsk(qs, st, { kind: "pick", index: 1 }).state; // 再勾上
  const form = nativeAskForm(qs, st);
  assert.ok(form.kind === "question" && form.options[0].checked === true && form.rows.some((x) => x.kind === "submit"));
  st = applyNativeAsk(qs, st, { kind: "submit" }).state;
  const review = nativeAskForm(qs, st);
  assert.equal(review.kind, "review");
  assert.ok(review.kind === "review" && review.warning === null && review.answers[1].answer === "苹果, 香蕉");
  r = applyNativeAsk(qs, st, { kind: "confirm" });
  assert.deepEqual(r.result, { kind: "submit", answers: { [color.question]: "蓝", [fruit.question]: "苹果, 香蕉" } });
});

test("确认页提示没答完的题；整组不答 / 先聊聊 = 取消", () => {
  const qs = parseNativeQuestions([color, fruit]);
  const st = { ...initialNativeAsk(qs), current: 2 };
  const review = nativeAskForm(qs, st);
  assert.ok(review.kind === "review" && review.warning === "还有题没答");
  assert.deepEqual(applyNativeAsk(qs, st, { kind: "cancel" }).result, { kind: "cancel" });
  assert.deepEqual(applyNativeAsk(qs, initialNativeAsk(qs), { kind: "chat" }).result, { kind: "cancel" });
  assert.equal(applyNativeAsk(qs, st, { kind: "tab", index: 0 }).state.current, 0, "能切回去改");
});

test("Codex requestUserInput：按 question.id 作键，支持纯选择题（isOther=false）、无预设选项与敏感输入掩码", () => {
  const qs = parseNativeQuestions([
    {
      id: "fmt_choice",
      header: "输出格式",
      question: "周报希望输出什么格式？",
      isOther: false,
      isSecret: false,
      options: [
        { label: "Markdown", description: "适合 Git / 飞书粘贴" },
        { label: "HTML", description: "带样式邮件正文" },
      ],
    },
    {
      id: "webhook_secret",
      header: "密钥",
      question: "请输入推送密钥",
      isOther: false,
      isSecret: true,
      options: null,
    },
  ]);
  assert.equal(qs.length, 2);
  assert.equal(qs[0].id, "fmt_choice");
  assert.equal(qs[0].allowFree, false, "带预设选项且 isOther=false 禁止自由输入");
  assert.equal(qs[1].id, "webhook_secret");
  assert.equal(qs[1].allowFree, true, "无预设选项时即使 isOther=false 也要允许输入");
  assert.equal(qs[1].secret, true);

  let st = initialNativeAsk(qs);
  const f0 = nativeAskForm(qs, st);
  assert.equal(f0.kind, "question");
  assert.equal(f0.allowFree, false);
  assert.ok(!f0.rows.some((r) => r.kind === "free"), "纯选择题不含 free 行");
  // 纯选择题忽略自由文本输入
  const ignored = applyNativeAsk(qs, st, { kind: "text", text: "随便写" });
  assert.equal(ignored.result, null);
  assert.equal(ignored.state.current, 0);
  // 选中第一题进入第二题
  st = applyNativeAsk(qs, st, { kind: "pick", index: 0 }).state;
  assert.equal(st.current, 1);
  const f1 = nativeAskForm(qs, st);
  assert.equal(f1.kind, "question");
  assert.equal(f1.allowFree, true);
  assert.equal(f1.secret, true);
  assert.ok(f1.rows.some((r) => r.kind === "free"));
  // 输入敏感内容进入确认页
  st = applyNativeAsk(qs, st, { kind: "text", text: "sec_9988" }).state;
  assert.equal(st.current, 2);
  const review = nativeAskForm(qs, st);
  assert.equal(review.kind, "review");
  assert.equal(review.answers[0].answer, "Markdown");
  assert.equal(review.answers[1].answer, "••••••", "确认页对敏感输入做掩码展示");
  // 提交时仍以原始 id 与明文值回传给后端
  const done = applyNativeAsk(qs, st, { kind: "confirm" });
  assert.deepEqual(done.result, {
    kind: "submit",
    answers: { fmt_choice: "Markdown", webhook_secret: "sec_9988" },
  });
});
