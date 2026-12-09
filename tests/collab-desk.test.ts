import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applySavedPresetToSlots,
  buildDeskBriefingPrompt,
  buildDeskSlotsFromExpertTeam,
  buildManualForwardText,
  buildPaneRoleBriefing,
  buildPresetDeskSlots,
  countAssistantReplies,
  defaultPaneAlias,
  extractLatestAssistantReply,
  formatDeskElapsed,
  formatIncomingDeskMessage,
  sanitizeDeskPaneIds,
  type DeskPaneSnapshot,
  type SavedDeskPreset,
} from "../src/collab-desk.ts";
import { buildRoleTeams } from "../src/expert-teams.ts";
import type { Profile } from "../src/types.ts";

const PANES: DeskPaneSnapshot[] = [
  {
    tabId: "t1",
    alias: "Agy",
    canCommand: true,
    agentId: "agy",
    model: "gemini-3-pro",
    cwd: "/proj",
    branch: "main",
    running: true,
    busy: false,
    awaitingConfirm: false,
    lastReply: "",
  },
  {
    tabId: "t2",
    alias: "Claude",
    canCommand: false,
    agentId: "claude-code",
    model: "claude-opus-4",
    cwd: "/proj",
    branch: "main",
    running: true,
    busy: false,
    awaitingConfirm: false,
    lastReply: "",
  },
  {
    tabId: "t3",
    alias: "Codex",
    canCommand: false,
    agentId: "codex",
    model: "gpt-5.4",
    cwd: "/proj/.wt/codex",
    branch: "desk/codex",
    running: true,
    busy: false,
    awaitingConfirm: false,
    lastReply: "",
  },
];

test("defaultPaneAlias 自动简称并去重", () => {
  assert.equal(defaultPaneAlias("agy", "新对话", []), "Agy");
  assert.equal(defaultPaneAlias("claude-code", "新对话", ["Agy"]), "Claude");
  assert.equal(defaultPaneAlias("claude-code", "新对话", ["Agy", "Claude"]), "Claude-2");
});

test("buildDeskBriefingPrompt 仅给有指挥权的栏位生成跨栏命令指引并区分平台", () => {
  const nonCmd = buildDeskBriefingPrompt({ tabId: "t2", alias: "Claude", canCommand: false }, PANES, "confirm", false);
  assert.equal(nonCmd, "");

  const cmdMac = buildDeskBriefingPrompt({ tabId: "t1", alias: "Agy", canCommand: true }, PANES, "confirm", false, false);
  assert.ok(cmdMac.includes('"$MESA_DESK_TOOL" desk send'));
  assert.ok(cmdMac.includes("「Claude」"));
  assert.ok(cmdMac.includes("「Codex」"));
  assert.ok(cmdMac.includes("分支 desk/codex"));
  assert.ok(!cmdMac.includes("- 「Agy」"));

  const cmdWin = buildDeskBriefingPrompt({ tabId: "t2", alias: "Claude", canCommand: false }, PANES, "auto", true, true);
  assert.ok(cmdWin.includes("& $env:MESA_DESK_TOOL desk send"));
  assert.ok(cmdWin.includes("自动指挥"));
});

test("extractLatestAssistantReply / countAssistantReplies 跳过排队气泡并取最新助手正文", () => {
  const msgs = [
    { role: "user" as const, blocks: [{ kind: "text" as const, text: "问一句" }] },
    { role: "assistant" as const, blocks: [{ kind: "text" as const, text: "第一轮回复" }] },
    { role: "assistant" as const, queued: true, blocks: [{ kind: "text" as const, text: "排队中" }] },
    { role: "assistant" as const, blocks: [{ kind: "text" as const, text: "最新结论" }] },
  ];
  assert.equal(countAssistantReplies(msgs), 2);
  assert.equal(extractLatestAssistantReply(msgs), "最新结论");
});

test("formatIncomingDeskMessage / buildManualForwardText / sanitizeDeskPaneIds / buildPresetDeskSlots", () => {
  const incoming = formatIncomingDeskMessage("Agy", 2, 6, "帮我跑单测");
  assert.ok(incoming.includes("来自同桌「Agy」"));
  assert.ok(incoming.includes("第 2/6 轮"));

  assert.ok(buildManualForwardText("Agy", "方案 A", "review").includes("审阅"));
  assert.ok(buildManualForwardText("Claude", "方案 A", "work").includes("落实修改"));

  const ids = sanitizeDeskPaneIds("t1", ["t2", "t3", "t1", "ghost", "t4", "t5"], new Set(["t1", "t2", "t3", "t4", "t5"]));
  assert.deepEqual(ids, ["t1", "t2", "t3", "t4"]);

  const profiles = [
    { id: "p-agy", agent: "agy", name: "AGY", models: ["gemini-3-pro"] },
    { id: "p-cl", agent: "claude-code", name: "Claude", models: ["claude-opus-4"] },
    { id: "p-cx", agent: "codex", name: "Codex", models: ["gpt-5.4"] },
  ] as Profile[];
  const slots = buildPresetDeskSlots(profiles, 3);
  assert.equal(slots.length, 3);
  assert.equal(slots[0].agentId, "agy");
  assert.equal(slots[0].canCommand, true);
  assert.equal(slots[1].agentId, "claude-code");
  assert.equal(slots[1].permission, "discuss");
  assert.equal(slots[2].agentId, "codex");
  assert.equal(slots[2].isolateWorktree, true);

  assert.equal(formatDeskElapsed(0), "<1s");
  assert.equal(formatDeskElapsed(450), "0.5s");
  assert.equal(formatDeskElapsed(12340), "12.3s");
  assert.equal(formatDeskElapsed(68000), "1m 8s");
});

test("buildDeskSlotsFromExpertTeam / buildPaneRoleBriefing / applySavedPresetToSlots 正确映射专家团与常用桌", () => {
  const profiles = [
    { id: "p-agy", agent: "agy", name: "AGY", models: ["gemini-3-pro"] },
    { id: "p-cl", agent: "claude-code", name: "Claude", models: ["claude-opus-4"] },
    { id: "p-cx", agent: "codex", name: "Codex", models: ["gpt-5.4"] },
  ] as Profile[];
  const devTeam = buildRoleTeams().find((t) => t.id === "role:software-dev")!;
  const slots = buildDeskSlotsFromExpertTeam(devTeam, profiles);
  assert.equal(slots.length, 4);
  assert.equal(slots[0].alias, "架构师");
  assert.equal(slots[0].canCommand, true);
  assert.equal(slots[0].permission, "discuss");
  assert.equal(slots[1].alias, "全栈开发");
  assert.equal(slots[1].isolateWorktree, true);
  assert.equal(slots[2].alias, "代码审查");
  assert.equal(slots[2].permission, "discuss");
  assert.equal(slots[3].alias, "测试把关");
  assert.equal(slots[3].isolateWorktree, true);
  assert.ok(slots[1].roleInstruction && slots[1].roleInstruction.length > 10);

  const roleBrief = buildPaneRoleBriefing("代码审查", "只读查边界");
  assert.ok(roleBrief.includes("代码审查"));
  assert.ok(roleBrief.includes("只读查边界"));
  assert.equal(buildPaneRoleBriefing("代码审查", ""), "");

  // 常用桌还原：旧 profileId 已删除时按 agent 平滑回落
  const preset: SavedDeskPreset = {
    id: "preset-1",
    name: "三巨头",
    mode: "auto",
    allowAllCommand: false,
    savedAt: Date.now(),
    slots: [
      {
        alias: "统筹",
        roleLabel: "主指挥",
        canCommand: true,
        permission: "auto",
        agentId: "agy",
        profileId: "deleted-profile",
        model: "gemini-3-pro",
        isolateWorktree: false,
      },
      {
        alias: "施工",
        roleLabel: "施工",
        canCommand: false,
        permission: "auto",
        agentId: "codex",
        profileId: "p-cx",
        model: "gpt-5.4",
        isolateWorktree: true,
      },
    ],
  };
  const restored = applySavedPresetToSlots(preset, profiles);
  assert.equal(restored.length, 2);
  assert.equal(restored[0].profileId, "p-agy");
  assert.equal(restored[1].profileId, "p-cx");
  assert.equal(restored[1].isolateWorktree, true);
});
