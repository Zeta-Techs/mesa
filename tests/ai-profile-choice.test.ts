import assert from "node:assert/strict";
import test from "node:test";
import {
  DIRECT_API_AGENT_ID,
  aiGatewayChoices,
  aiProfileChoices,
  directGatewaySlotProfiles,
  parseAiProfileChoice,
  selectedAiProfileChoice,
} from "../src/ai-profile-choice.ts";

const glm = {
  id: "p-glm",
  name: "GLM",
  agent: "claude-code",
  models: ["glm-5.3", "glm-5.3-flashx"],
};

test("同一配置的每个模型各占一条", () => {
  const choices = aiProfileChoices([
    glm,
    { id: "p-empty", name: "", agent: "codex", models: [] },
  ]);
  assert.deepEqual(
    choices.map((c) => c.label),
    ["GLM（claude-code · glm-5.3）", "GLM（claude-code · glm-5.3-flashx）", "（codex）"],
  );
  assert.equal(choices[1].profileId, "p-glm");
  assert.equal(choices[1].model, "glm-5.3-flashx");
  assert.deepEqual(parseAiProfileChoice(choices[1].value), {
    profileId: "p-glm",
    model: "glm-5.3-flashx",
  });
  assert.deepEqual(parseAiProfileChoice(""), { profileId: "", model: "" });
});

test("已存模型还在就选中它，不在就落回第一个", () => {
  assert.equal(
    selectedAiProfileChoice("p-glm", "glm-5.3-flashx", [glm]),
    aiProfileChoices([glm])[1].value,
  );
  assert.equal(
    selectedAiProfileChoice("p-glm", "gone", [glm]),
    aiProfileChoices([glm])[0].value,
  );
  assert.equal(selectedAiProfileChoice("", "glm-5.3", [glm]), "");
  assert.equal(selectedAiProfileChoice(null, null, []), "");
});

test("配置列表还没到时保留已存选择", () => {
  const value = selectedAiProfileChoice("p-glm", "glm-5.3-flashx", []);
  assert.deepEqual(parseAiProfileChoice(value), {
    profileId: "p-glm",
    model: "glm-5.3-flashx",
  });
});

test("选项里的 Agent 写展示名而不是内部 id", () => {
  const choices = aiProfileChoices([glm], (id) => (id === "claude-code" ? "Claude Code" : id));
  assert.equal(choices[0].label, "GLM（Claude Code · glm-5.3）");
  assert.equal(aiProfileChoices([glm])[0].label, "GLM（claude-code · glm-5.3）", "不传映射原样显示 id");
});

test("直连网关下拉过滤编程套餐与非对话模型并生成 gw: 前缀选项", () => {
  const choices = aiGatewayChoices([
    {
      id: "gw-open",
      name: "OneAPI",
      slots: { openai: "https://relay.example.com/v1" },
      models: [
        { id: "gpt-4o-mini", status: "available" },
        { id: "gpt-image-1", status: "available" },
        { id: "old-model", status: "stale" },
      ],
    },
    {
      id: "gw-plan",
      name: "智谱套餐",
      slots: { anthropic: "https://open.bigmodel.cn/api/coding/paas/v4" },
      models: [{ id: "glm-5.3", status: "available" }],
    },
    {
      id: "gw-empty",
      name: "空槽位",
      slots: {},
      models: [{ id: "gpt-4o", status: "available" }],
    },
  ]);
  assert.equal(choices.length, 1);
  assert.equal(choices[0].profileId, "gw:gw-open");
  assert.equal(choices[0].model, "gpt-4o-mini");
  assert.equal(choices[0].label, "OneAPI（直连 · gpt-4o-mini）");
  assert.ok(choices[0].group?.includes("直连网关"));

  assert.equal(
    selectedAiProfileChoice("gw:gw-open", "gpt-4o-mini", [glm], [
      {
        id: "gw-open",
        name: "OneAPI",
        slots: { openai: "https://relay.example.com/v1" },
        models: [{ id: "gpt-4o-mini", status: "available" }],
      },
    ]),
    choices[0].value,
  );
  // 网关列表尚未加载时保留已存值
  assert.deepEqual(
    parseAiProfileChoice(selectedAiProfileChoice("gw:gw-open", "gpt-4o-mini", [glm], [])),
    { profileId: "gw:gw-open", model: "gpt-4o-mini" },
  );
});

test("directGatewaySlotProfiles 生成只读槽位可用的直连网关候选", () => {
  const slots = directGatewaySlotProfiles([
    {
      id: "gw-open",
      name: "OneAPI",
      slots: { openai: "https://relay.example.com/v1" },
      models: [
        { id: "gpt-4o-mini", status: "available" },
        { id: "gpt-image-1", status: "available" },
        { id: "claude-sonnet-4-6", status: "available" },
      ],
    },
    {
      id: "gw-coding",
      name: "编程套餐",
      slots: { anthropic: "https://open.bigmodel.cn/api/coding/paas/v4" },
      models: [{ id: "glm-5.3", status: "available" }],
    },
  ]);
  assert.equal(slots.length, 1);
  assert.equal(slots[0].id, "gw:gw-open");
  assert.equal(slots[0].agent, DIRECT_API_AGENT_ID);
  assert.equal(slots[0].name, "OneAPI");
  assert.deepEqual(slots[0].models, ["gpt-4o-mini", "claude-sonnet-4-6"]);
});
