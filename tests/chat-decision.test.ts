import assert from "node:assert/strict";
import test from "node:test";
import {
  beginDecisionDelivery,
  completeDecisionDelivery,
  connIssueDecision,
  createDecisionDeliveryState,
  grokLoginDecision,
  replyEndsWithQuestion,
  syncDecisionDeliveryKey,
  timeoutDecisionDelivery,
} from "../src/chat-decision.ts";
import type { ConnIssueState } from "../src/pages/TerminalPage.tsx";

function issue(over: Partial<ConnIssueState> = {}): ConnIssueState {
  return {
    kind: "quota",
    status: 429,
    message: "5 小时额度已用完",
    retrying: false,
    sig: "quota|429|5 小时额度已用完",
    profileName: "GLM",
    text: "「GLM」连接的额度用完了",
    detail: "429 5 小时额度已用完",
    alternatives: [],
    ...over,
  };
}

test("连接出问题：同家其他连接逐个成按钮，第一条为推荐，点了换到那条", () => {
  const picked: string[] = [];
  const d = connIssueDecision(
    issue({
      alternatives: [
        { profileId: "zeta", label: "Zeta · glm-5.3" },
        { profileId: "b", label: "B" },
        { profileId: "c", label: "C" },
        { profileId: "d", label: "D" },
      ],
    }),
    "Claude Code",
    { onSwitch: (id) => picked.push(id), onDismiss: () => picked.push("dismiss") },
  );
  assert.equal(d.title, "「GLM」连接的额度用完了");
  assert.equal(d.detail, "429 5 小时额度已用完");
  assert.equal(d.key, "conn:quota|429|5 小时额度已用完");
  const labels = d.options.map((o) => o.label);
  assert.deepEqual(labels, [
    "换到 Zeta · glm-5.3，接着这段对话",
    "换到 B，接着这段对话",
    "换到 C，接着这段对话",
    "先不换",
  ], "最多摆三条，末尾总有「先不换」");
  assert.equal(d.options[0].primary, true);
  d.options[0].onClick();
  d.options[3].onClick();
  assert.deepEqual(picked, ["zeta", "dismiss"]);
  assert.match(d.hint ?? "", /聊过的内容不会丢/);
  // 换连接会停下再接回：带回执 = 点了就锁，免得连点两个连接；「先不换」只是收起，不锁
  assert.equal(d.options[0].receipt, "已换到 Zeta · glm-5.3，正在接回这段对话");
  assert.equal(d.options[3].receipt, undefined);
  assert.equal(grokLoginDecision({ onLogout: () => {}, onDismiss: () => {} }).options[0].receipt, "已退出官方登录，正在接回这段对话");
});

test("连接出问题：没有可换的连接时给「去添加连接」，提示按错误种类给另一条路", () => {
  let opened = false;
  const d = connIssueDecision(issue({ kind: "auth", retrying: true }), "Codex", {
    onSwitch: () => {},
    onDismiss: () => {},
    onOpenProfiles: () => {
      opened = true;
    },
  });
  assert.deepEqual(d.options.map((o) => o.label), ["去添加连接", "先不换"]);
  d.options[0].onClick();
  assert.equal(opened, true);
  assert.match(d.hint ?? "", /还在自己重试/);
  assert.match(d.hint ?? "", /检查这条连接的钥匙/);
  // 没传去连接页的入口：只剩「先不换」
  const bare = connIssueDecision(issue(), "Codex", { onSwitch: () => {}, onDismiss: () => {} });
  assert.deepEqual(bare.options.map((o) => o.label), ["先不换"]);
  assert.match(bare.hint ?? "", /等额度恢复/);
});

test("Grok 卡在续期官方登录上：推荐退出官方登录接着聊，另一个是先不管", () => {
  const picked: string[] = [];
  const d = grokLoginDecision({ onLogout: () => picked.push("logout"), onDismiss: () => picked.push("dismiss") });
  assert.equal(d.key, "grok-login-stuck");
  assert.deepEqual(
    d.options.map((o) => [o.label, Boolean(o.primary)]),
    [
      ["退出官方登录，接着这段对话", true],
      ["先不管", false],
    ],
  );
  d.options.forEach((o) => o.onClick());
  assert.deepEqual(picked, ["logout", "dismiss"]);
});

test("网络不通（官方账号）：先给「去设置出网代理」，同家别的连接是备选、不再抢主按钮", () => {
  const log: string[] = [];
  const d = connIssueDecision(
    issue({ kind: "network", status: null, message: "Reconnecting to x", retrying: true, text: "当前连接连不上服务器", alternatives: [{ profileId: "zeta", label: "Zeta" }] }),
    "Cursor",
    { onSwitch: (id) => log.push(`switch:${id}`), onDismiss: () => {}, onOpenNetwork: () => log.push("network") },
  );
  assert.match(d.hint ?? "", /设置 → 网络.*出网代理/);
  assert.deepEqual(d.options.map((o) => [o.label, Boolean(o.primary)]), [
    ["去设置出网代理", true],
    ["换到 Zeta，接着这段对话", false],
    ["先不换", false],
  ]);
  d.options[0].onClick();
  assert.deepEqual(log, ["network"]);
  // 没有别的连接时不再出「去添加连接」（换连接帮不上网络问题）
  const bare = connIssueDecision(issue({ kind: "network" }), "Cursor", { onSwitch: () => {}, onDismiss: () => {}, onOpenProfiles: () => {}, onOpenNetwork: () => {} });
  assert.deepEqual(bare.options.map((o) => o.label), ["去设置出网代理", "先不换"]);
});

test("replyEndsWithQuestion：回复以问句收尾才算，只是问你一句；之后你回过话、末尾有工具调用都不算（2026-11-06 精读对话误出批准卡）", () => {
  const msg = (role: string, ...blocks: Array<[string, string]>) => ({
    role, timestamp: null, usage: null,
    blocks: blocks.map(([kind, text]) => ({ kind, text, toolName: kind === "tool_use" ? "Read" : null })),
  }) as never;
  const ask = msg("assistant", ["thinking", "…"], ["text", "都读完了。\n\n你读到哪里了，或者想先聊哪部分？"]);
  assert.equal(replyEndsWithQuestion([msg("user", ["text", "开始"]), ask]), true);
  assert.equal(replyEndsWithQuestion([ask, msg("user", ["tool_result", "ok"])]), true, "只有工具回执的 user 行不算你回话");
  assert.equal(replyEndsWithQuestion([ask, msg("user", ["text", "第二页"])]), false);
  assert.equal(replyEndsWithQuestion([msg("assistant", ["text", "要删吗?"], ["tool_use", "{}"])]), false);
  assert.equal(replyEndsWithQuestion([msg("assistant", ["text", "已经写好了。"])]), false);
  assert.equal(replyEndsWithQuestion([]), false);
});

test("R04 V04A/V04B：四态投递状态机防连点、真实确认后送达、超时/切请求丢弃迟到回执", () => {
  const s0 = createDecisionDeliveryState("native-plan:req-1");
  const b1 = beginDecisionDelivery(s0, "已把意见交回去，它在改方案");
  assert.equal(b1.accepted, true);
  assert.equal(b1.next.status, "sending");

  // 发送中重复点击被拦截
  const dup = beginDecisionDelivery(b1.next, "已把意见交回去，它在改方案");
  assert.equal(dup.accepted, false);

  // 投递返回 false：进入 failed，不显示送达回执，且允许用户编辑后重试
  const failed = completeDecisionDelivery(b1.next, "native-plan:req-1", b1.attemptId, false, "通道断开");
  assert.equal(failed.matched, true);
  assert.equal(failed.delivered, false);
  assert.equal(failed.next.status, "failed");
  assert.equal(failed.next.receipt, null);
  assert.match(failed.next.error ?? "", /通道断开/);

  // 重试并发呆超时：随后到达的迟到 true 回执不得伪造已送达
  const b2 = beginDecisionDelivery(failed.next, "已把意见交回去，它在改方案");
  assert.equal(b2.accepted, true);
  const timedOut = timeoutDecisionDelivery(b2.next, "native-plan:req-1", b2.attemptId);
  assert.equal(timedOut.status, "failed");
  assert.match(timedOut.error ?? "", /超时/);
  const lateAfterTimeout = completeDecisionDelivery(timedOut, "native-plan:req-1", b2.attemptId, true);
  assert.equal(lateAfterTimeout.matched, false);
  assert.equal(lateAfterTimeout.delivered, false);
  assert.equal(lateAfterTimeout.next.status, "failed");

  // 发送中途原请求失效切换为 req-2：保留未送达提醒，旧 req-1 迟到确认一律丢弃
  const b3 = beginDecisionDelivery(timedOut, "已把意见交回去，它在改方案");
  const switched = syncDecisionDeliveryKey(b3.next, "native-plan:req-2", true);
  assert.equal(switched.status, "idle");
  assert.match(switched.staleNotice ?? "", /原请求已变化.*不会自动重发/);
  const lateAfterSwitch = completeDecisionDelivery(switched, "native-plan:req-1", b3.attemptId, true);
  assert.equal(lateAfterSwitch.matched, false);
  assert.equal(lateAfterSwitch.delivered, false);

  // 在新请求 req-2 人工确认后真实成功：进入 delivered 并附带单条回执
  const b4 = beginDecisionDelivery(switched, "已把意见交回去，它在改方案");
  const ok = completeDecisionDelivery(b4.next, "native-plan:req-2", b4.attemptId, true);
  assert.equal(ok.matched, true);
  assert.equal(ok.delivered, true);
  assert.equal(ok.next.status, "delivered");
  assert.equal(ok.next.receipt, "已把意见交回去，它在改方案");
});
