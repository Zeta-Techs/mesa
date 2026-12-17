import test from "node:test";
import assert from "node:assert/strict";
import {
  emptyPricingRow,
  parsePricingFile,
  priceLabel,
  pricingRowProblem,
  resolveDailySpendGuardCommit,
  resolvePricingSaveCompletion,
  serializePricingRows,
  shouldApplyPricingRead,
} from "../src/pricing-rows.ts";

test("老格式 [输入, 输出] 原样往返，_rate 不丢", () => {
  const raw = JSON.stringify({ _rate: 7.1, "kimi-k3": [3, 15] }, null, 2);
  const { rows, rate } = parsePricingFile(raw);
  assert.equal(rate, 7.1);
  assert.deepEqual(rows, [{ ...emptyPricingRow("kimi-k3"), input: "3", output: "15" }]);
  assert.equal(serializePricingRows(rows, rate), raw);
});

test("填了缓存价或人民币的写对象，没填的缓存价不出现", () => {
  const rows = [
    { ...emptyPricingRow("glm-5.3"), currency: "CNY" as const, input: "4", output: "16" },
    { ...emptyPricingRow("relay-a"), input: "2", output: "8", cacheRead: "0.5", cacheWrite: "" },
    { ...emptyPricingRow("  "), input: "1", output: "1" },
  ];
  const obj = JSON.parse(serializePricingRows(rows, null));
  assert.deepEqual(obj, {
    "glm-5.3": { input: 4, output: 16, currency: "CNY" },
    "relay-a": { input: 2, output: 8, cacheRead: 0.5 },
  });
  assert.deepEqual(parsePricingFile(JSON.stringify(obj)).rows[0], { ...rows[0] });
});

test("全空写空串（后端据此删掉自定义价）", () => {
  assert.equal(serializePricingRows([emptyPricingRow()], null), "");
});

test("行内校验：必填两价、缓存价可空，空前缀不报", () => {
  assert.equal(pricingRowProblem(emptyPricingRow()), null);
  assert.ok(pricingRowProblem({ ...emptyPricingRow("m"), input: "1" }));
  assert.ok(pricingRowProblem({ ...emptyPricingRow("m"), input: "1", output: "-2" }));
  assert.ok(pricingRowProblem({ ...emptyPricingRow("m"), input: "1", output: "2", cacheRead: "x" }));
  assert.equal(pricingRowProblem({ ...emptyPricingRow("m"), input: "1", output: "2" }), null);
});

test("价格显示去掉多余的 0", () => {
  assert.equal(priceLabel(3), "3");
  assert.equal(priceLabel(0.125), "0.125");
  assert.equal(priceLabel(1 / 3), "0.3333");
});

test("【R02 · M04】每日花费安全上限纯逻辑：已启用时非法值、0.001 与空值均保留原上限，不误转 0", () => {
  for (const raw of ["", "   ", "-1", "0", "0.001", "0.004", "abc"]) {
    const res = resolveDailySpendGuardCommit({ raw, currentLimit: 10 });
    assert.equal(res.kind, "invalid", `输入 ${JSON.stringify(raw)} 应拒绝并保留原上限`);
    if (res.kind === "invalid") {
      assert.equal(res.revertText, "10");
    }
  }
  assert.deepEqual(resolveDailySpendGuardCommit({ raw: "10.00", currentLimit: 10 }), {
    kind: "noop",
    normalizedText: "10",
  });
  assert.deepEqual(resolveDailySpendGuardCommit({ raw: "25.5", currentLimit: 10 }), {
    kind: "save",
    value: 25.5,
    normalizedText: "25.5",
  });
  assert.deepEqual(resolveDailySpendGuardCommit({ raw: "", currentLimit: null }), {
    kind: "noop",
    normalizedText: "",
  });
});

test("【R02 · M18】自定义定价并发版本判断：旧读请求晚到与保存期间新编辑均不覆盖当前草稿", () => {
  assert.equal(
    shouldApplyPricingRead({
      reqId: 1,
      latestReqId: 1,
      versionAtStart: 0,
      currentVersion: 0,
      isDirty: false,
    }),
    true,
  );
  // 读请求飞行期间用户编辑了草稿（version 0→1，dirty=true）
  assert.equal(
    shouldApplyPricingRead({
      reqId: 1,
      latestReqId: 1,
      versionAtStart: 0,
      currentVersion: 1,
      isDirty: true,
    }),
    false,
  );
  // 双次切页产生新读请求 reqId=2 后，reqId=1 慢返回被丢弃
  assert.equal(
    shouldApplyPricingRead({
      reqId: 1,
      latestReqId: 2,
      versionAtStart: 0,
      currentVersion: 0,
      isDirty: false,
    }),
    false,
  );
  // 保存期间未再改稿 → 清除 dirty；保存期间继续改稿 → 保留 dirty
  assert.deepEqual(resolvePricingSaveCompletion({ submittedVersion: 2, currentVersion: 2 }), {
    clearDirty: true,
  });
  assert.deepEqual(resolvePricingSaveCompletion({ submittedVersion: 2, currentVersion: 3 }), {
    clearDirty: false,
  });
});
