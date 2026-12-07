import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatGuestCommentForAi, formatShareRemaining } from "../src/guest-share.ts";

describe("guest-share helpers", () => {
  it("formats remaining share TTL clearly across minutes, hours, days, and expiration", () => {
    const now = Date.parse("2026-12-07T10:00:00Z");
    assert.equal(formatShareRemaining("2026-12-07T09:59:00Z", now), "已过期");
    assert.equal(formatShareRemaining("2026-12-07T10:25:00Z", now), "剩 25 分钟");
    assert.equal(formatShareRemaining("2026-12-07T18:00:00Z", now), "剩 8 小时");
    assert.equal(formatShareRemaining("2026-12-10T10:00:00Z", now), "剩 3 天");
  });

  it("formats guest comments into owner-reviewed AI prompts without auto-executing", () => {
    const msg = formatGuestCommentForAi("电催化综述", {
      author: "张老师",
      refTitle: "manuscript/sec2.md",
      body: "表 2 的对比维度建议补一列过电位。",
    });
    assert.match(msg, /电催化综述/);
    assert.match(msg, /张老师针对「manuscript\/sec2\.md」提出意见/);
    assert.match(msg, /表 2 的对比维度建议补一列过电位/);
  });
});
