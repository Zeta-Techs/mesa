import assert from "node:assert/strict";
import test from "node:test";
import {
  buildGuidanceCard,
  buildLazyReceiptCard,
  decideSessionContinuity,
  formatHandoffBrief,
  resolveProjectEntryRoute,
  resolveProjectRoot,
} from "../src/workspace-flow.ts";

test("唯一工作空间路由：科研/编程/目标项目统一进入运行页且主对话默认 ask 档", () => {
  const r1 = resolveProjectEntryRoute({ workMode: "research" });
  assert.equal(r1.page, "terminal");
  assert.equal(r1.permissionMode, "ask");
  assert.equal(r1.pinMainConversation, true);
  assert.equal(r1.workKind, "research");

  assert.equal(resolveProjectEntryRoute({ workMode: "coding" }).workKind, "coding");
  assert.equal(resolveProjectEntryRoute({ workMode: "office" }).workKind, "office");
});

test("引导卡与 0-token 惰性回执卡：科研项目包含 Zotero 与签字台入口且回执零消耗", () => {
  const card = buildGuidanceCard({ name: "镁硫综述", workMode: "research" }, 0);
  assert.ok(card.actions.some((a) => a.id === "import_zotero"));
  assert.ok(card.actions.some((a) => a.id === "open_signoff"));

  const receipt = buildLazyReceiptCard({
    runId: "run-42",
    title: "文献检索完成",
    deliverables: ["papers/included.json", "papers/to-fetch.md"],
  });
  assert.equal(receipt.zeroToken, true);
  assert.equal(receipt.deliverableCount, 2);
  assert.equal(receipt.signoffReady, true);
});

test("智能续聊与新开判断 + 书面交接单格式化", () => {
  assert.equal(
    decideSessionContinuity({ turnCount: 4, stageChanged: false, hasHandoffPacket: false }).recommend,
    "resume",
  );
  const swap = decideSessionContinuity({ turnCount: 28, stageChanged: false, hasHandoffPacket: false });
  assert.equal(swap.recommend, "new_session");
  assert.equal(swap.needsHandoffPacket, true);

  const stageSwap = decideSessionContinuity({ turnCount: 3, stageChanged: true, hasHandoffPacket: true });
  assert.equal(stageSwap.recommend, "new_session");
  assert.equal(stageSwap.needsHandoffPacket, false);

  const brief = formatHandoffBrief({
    target: "阶段0A压测",
    goal: "核实截断能并产出 summary.json",
    redLines: ["仅写 03_DFT预计算/"],
  });
  assert.ok(brief.includes("禁止短轮询"));
  assert.ok(brief.includes("仅写 03_DFT预计算/"));
});

test("项目根解析支持步骤工作树、Windows 路径方言和嵌套项目", () => {
  const workspaces = [{ repoPath: "C:/Lab", worktreePath: "D:/Steps/Extract" }];
  assert.equal(resolveProjectRoot("d:\\steps\\extract\\papers", [], workspaces, true), "C:/Lab");
  assert.equal(resolveProjectRoot("C:/Lab/Study/notes", ["C:/Lab", "C:/Lab/Study"], workspaces, true), "C:/Lab/Study");
  assert.equal(resolveProjectRoot("D:/Steps/Extract-old", [], workspaces, true), null);
});
