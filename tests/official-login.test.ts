import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  agentNeedsTerminalLogin,
  defaultOfficialLoginMethod,
  formatCheckedAgo,
  formatOfficialIdentity,
  officialLoginMethodsFor,
} from "../src/official-login.ts";

describe("official-login helpers", () => {
  it("lists multiple methods for codex and claude-code and marks terminal-only CLIs", () => {
    assert.deepEqual(
      officialLoginMethodsFor("codex").map((m) => m.id),
      ["browser", "device"],
    );
    assert.equal(defaultOfficialLoginMethod("codex"), "browser");
    assert.deepEqual(
      officialLoginMethodsFor("claude-code").map((m) => m.id),
      ["claudeai", "sso"],
    );
    assert.equal(agentNeedsTerminalLogin("codex"), false);
    assert.equal(agentNeedsTerminalLogin("agy"), false);
    assert.equal(agentNeedsTerminalLogin("gemini"), true);
    assert.equal(agentNeedsTerminalLogin("qwen"), true);
    assert.equal(agentNeedsTerminalLogin("codebuddy"), true);
  });

  it("formats relative check timestamps cleanly", () => {
    const now = 1_700_000_000_000;
    assert.equal(formatCheckedAgo(null, now), null);
    assert.equal(formatCheckedAgo(now - 10_000, now), "检查于刚刚");
    assert.equal(formatCheckedAgo(now - 50_000, now), "检查于刚刚", "不满一分钟不写「0 分钟前」");
    assert.equal(formatCheckedAgo(now - 120_000, now), "检查于 2 分钟前");
    assert.equal(formatCheckedAgo(now - 7_200_000, now), "检查于 2 小时前");
    assert.equal(formatCheckedAgo(now - 172_800_000, now), "检查于 2 天前");
  });

  it("formats official identity from email and plan", () => {
    assert.equal(formatOfficialIdentity("a@b.com", "Plus"), "a@b.com · Plus");
    assert.equal(formatOfficialIdentity("a@b.com", null), "a@b.com");
    assert.equal(formatOfficialIdentity(null, "Pro"), "Pro");
    assert.equal(formatOfficialIdentity("", "  "), null);
  });
});
