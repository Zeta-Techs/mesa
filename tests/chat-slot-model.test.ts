import assert from "node:assert/strict";
import test from "node:test";
import {
  applySlotBindingUpdate,
  eligibleSlotProfiles,
  formatSlotChipLabel,
  pickPreferredProfileForAgent,
  slotAgentCapability,
} from "../src/chat-slot-model.ts";
import { projectAssistantLaunch } from "../src/project-agents.ts";

test("slotAgentCapability distinguishes assistant tiers and owner-discuss readonly tiers", () => {
  assert.equal(slotAgentCapability("assistant", "claude-code").short, "只读 Agent");
  assert.equal(slotAgentCapability("assistant", "codex").tone, "ok");
  assert.equal(slotAgentCapability("assistant", "kimi").short, "只读 Agent");
  assert.equal(slotAgentCapability("assistant", "grok").short, "只读查文件");
  assert.equal(slotAgentCapability("assistant", "gemini").short, "仅看记录");
  assert.equal(slotAgentCapability("assistant", "gemini").tone, "warn");
  assert.equal(slotAgentCapability("assistant", null).short, "跟随 AI 功能");

  assert.equal(slotAgentCapability("owner-discuss", "claude-code").short, "可读文件");
  assert.equal(slotAgentCapability("owner-discuss", "grok").short, "可读文件");
  assert.equal(slotAgentCapability("owner-discuss", "gemini").short, "按记录答");
  assert.equal(slotAgentCapability("owner-discuss", null).short, "默认只读");
});

test("eligibleSlotProfiles filters hidden profiles unless currently bound", () => {
  const profiles = [
    { id: "p1", agent: "claude-code", name: "主力", models: ["claude-sonnet-4-6"] },
    { id: "p2", agent: "codex", name: "停用但已绑", models: ["gpt-5.4"] },
    { id: "p3", agent: "gemini", name: "停用未绑", models: ["gemini-2.5-pro"] },
  ];
  const visible = eligibleSlotProfiles(profiles, ["p2", "p3"], "p2");
  assert.deepEqual(
    visible.map((p) => p.id),
    ["p1", "p2"],
  );
  assert.equal(
    pickPreferredProfileForAgent(profiles, "claude-code", { "claude-code": "p1" })?.id,
    "p1",
  );
});

test("formatSlotChipLabel formats official aliases, default model, and effort suffix", () => {
  assert.equal(
    formatSlotChipLabel({
      agentId: "claude-code",
      agentLabel: "Claude Code",
      model: "glm-5.3-flash",
      effort: "high",
    }),
    "glm-5.3-flash · high",
  );
  assert.equal(
    formatSlotChipLabel({
      agentId: "claude-code",
      agentLabel: "Claude Code",
      model: "default",
      effort: null,
    }),
    "CLI 默认",
  );
  assert.equal(
    formatSlotChipLabel({
      agentId: null,
      agentLabel: null,
      model: null,
      effort: null,
      fallbackText: "跟随项目默认",
    }),
    "跟随项目默认",
  );
});

test("applySlotBindingUpdate sets and clears slot bindings cleanly", () => {
  const base = {
    path: "/proj/demo",
    taskBindings: { chat: { profile: "p1", model: "m1" } },
  };
  const bound = applySlotBindingUpdate(base, "assistant", {
    profileId: "p2",
    model: "gpt-5.4",
    effort: "medium",
  });
  assert.deepEqual(bound.taskBindings, {
    chat: { profile: "p1", model: "m1" },
    assistant: { profile: "p2", model: "gpt-5.4", effort: "medium" },
  });
  const cleared = applySlotBindingUpdate(bound, "assistant", null);
  assert.deepEqual(cleared.taskBindings, {
    chat: { profile: "p1", model: "m1" },
  });
});

test("projectAssistantLaunch inherits effort from assistant binding or project default presets", () => {
  const profiles = [
    { id: "p-cc", agent: "claude-code", models: ["claude-sonnet-4-6"] },
    { id: "p-cx", agent: "codex", models: ["gpt-5.4"] },
  ];
  const withBoundEffort = projectAssistantLaunch(profiles, {
    defaultAgent: "claude-code",
    defaultProfiles: { "claude-code": "p-cc" },
    defaultPresets: { codex: { effort: "low" } },
    taskBindings: { assistant: { profile: "p-cx", model: "gpt-5.4", effort: "high" } },
  });
  assert.deepEqual(withBoundEffort, {
    agentId: "codex",
    profileId: "p-cx",
    model: "gpt-5.4",
    effort: "high",
    bound: true,
  });

  const inheritedPreset = projectAssistantLaunch(profiles, {
    defaultAgent: "codex",
    defaultProfiles: { codex: "p-cx" },
    defaultPresets: { codex: { effort: "medium", permissionTier: "auto" } },
    taskBindings: {},
  });
  assert.equal(inheritedPreset?.effort, "medium");
  assert.equal(inheritedPreset?.bound, false);
});
