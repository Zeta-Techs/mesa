import assert from "node:assert/strict";
import test from "node:test";
import { matchOfficialModelAlias, officialModelLabel } from "../src/official-model-names.ts";

const table = { "claude-code": { opus: "claude-opus-5-5" } };

test("实测过的别名显示完整型号，悬停说明启动传简称", () => {
  const l = officialModelLabel("claude-code", "opus", table);
  assert.equal(l.text, "claude-opus-5-5");
  assert.match(l.tip, /简称 opus/);
  assert.equal(officialModelLabel("claude-code", "default", table).text, "CLI 默认");
  assert.equal(officialModelLabel("gemini", "auto", table).text, "CLI 默认");
  const g = officialModelLabel("gemini", "pro", { gemini: { pro: "gemini-3.1-pro-preview" } });
  assert.equal(g.text, "gemini-3.1-pro-preview");
  assert.match(g.tip, /Google 账号登录时/);
});

test("没测出来的别名、完整名原样显示", () => {
  assert.equal(officialModelLabel("claude-code", "sonnet", table).text, "sonnet");
  assert.equal(officialModelLabel("claude-code", "opus", {}).text, "opus");
  assert.deepEqual(officialModelLabel("codex", "gpt-6-luna", table), { text: "gpt-6-luna", tip: "gpt-6-luna" });
});

test("matchOfficialModelAlias：把会话里的完整型号反查回官方简称，多别名冲突时优先同家族名", () => {
  const aliases = {
    "claude-code": {
      fable: "claude-fable-5-2",
      haiku: "claude-haiku-5-5",
      sonnet: "claude-opus-5-5",
      opus: "claude-opus-5-5",
    },
    gemini: {
      flash: "gemini-3.8-flash",
      "flash-lite": "gemini-3.5-flash-lite",
      pro: "gemini-3.1-pro-preview-customtools",
    },
  };
  const claudeModels = ["fable", "sonnet", "opus", "haiku", "claude-fable-5-2[1m]"];
  // sonnet 与 opus 都指向 claude-opus-5-5 时优先命中 opus
  assert.equal(matchOfficialModelAlias("claude-code", "claude-opus-5-5", claudeModels, aliases), "opus");
  assert.equal(matchOfficialModelAlias("claude-code", "claude-haiku-5-5", claudeModels, aliases), "haiku");
  // 冷启动还没拉到别名表时按家族词兜底
  assert.equal(matchOfficialModelAlias("claude-code", "claude-opus-5-5", claudeModels, {}), "opus");
  assert.equal(
    matchOfficialModelAlias("gemini", "gemini-3.8-flash", ["auto", "pro", "flash", "flash-lite"], aliases),
    "flash",
  );
  assert.equal(
    matchOfficialModelAlias("gemini", "gemini-3.5-flash-lite", ["auto", "pro", "flash", "flash-lite"], {}),
    "flash-lite",
  );
  // 中转非官方型号不乱配
  assert.equal(matchOfficialModelAlias("claude-code", "glm-5.4", claudeModels, aliases), undefined);
});
