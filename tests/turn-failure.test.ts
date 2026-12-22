import assert from "node:assert/strict";
import test from "node:test";
import { describeTurnFailure } from "../src/turn-failure.ts";

test("网关错误 JSON 只取那句话，中文原句照用，原文留着", () => {
  const raw = '{"error":{"code":"invalid_request","message":"该模型始终思考，不能关闭思考。"}}';
  assert.deepEqual(describeTurnFailure(raw), { text: "该模型始终思考，不能关闭思考", raw });
  const nested = JSON.stringify({ error: { message: JSON.stringify({ message: "参数不对" }) } });
  assert.equal(describeTurnFailure(nested).text, "参数不对");
});

test("常见英文错误换成中文原因和下一步", () => {
  const cases: [string, RegExp][] = [
    ["Quota exceeded. Check your plan and billing details.", /额度用完/],
    ['API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Slow down"}}', /限流/],
    ["unexpected status 401 Unauthorized: bad token", /密钥/],
    ['{"error":{"message":"The model `x` does not exist","code":"model_not_found"}}', /没有所选的模型/],
    ["request failed: connect ECONNREFUSED 127.0.0.1:7890", /连不上服务器/],
    ['{"error":{"message":"upstream overloaded"},"status":503}', /稍后重试/],
  ];
  for (const [raw, want] of cases) {
    const view = describeTurnFailure(raw);
    assert.match(view.text, want, raw);
    assert.equal(view.raw, raw);
  }
});

test("认不出的英文不直接摆出来；没给原因、JSON 被截断也有话说", () => {
  assert.deepEqual(describeTurnFailure("Segment 7 misaligned"), { text: "Agent 报了一个错误", raw: "Segment 7 misaligned" });
  assert.equal(describeTurnFailure(null).raw, null);
  assert.match(describeTurnFailure("").text, /没有给出原因/);
  assert.equal(describeTurnFailure('{"error":{"message":"上下文太长，请').text, "上下文太长，请");
  assert.deepEqual(describeTurnFailure("模型正在维护。"), { text: "模型正在维护", raw: null });
});
