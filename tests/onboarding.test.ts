import assert from "node:assert/strict";
import test from "node:test";
import { shouldSuppressOnboardingNag } from "../src/first-use-discovery.ts";
import {
  DEFAULT_ONBOARDING,
  ONBOARDING_CHAT_STARTERS,
  ONBOARDING_STEPS,
  SAMPLE_PROMPT,
  compatibleGatewaysForAgent,
  completionNotice,
  connectStage,
  decideInitialStatus,
  doneStepIds,
  isStepDone,
  newlyDone,
  officialShortcutLabel,
  onboardingProgress,
  parseOnboarding,
  serializeOnboarding,
  stepTransitionDir,
  tipsNotice,
  type OnboardingFacts,
} from "../src/onboarding.ts";

const blank: OnboardingFacts = {
  installedAgents: [],
  gatewayCount: 0,
  profileCount: 0,
  userSessionCount: 0,
  projectCount: 0,
};

test("步骤表：三步、顺序固定、文案不空", () => {
  assert.deepEqual(
    ONBOARDING_STEPS.map((s) => s.id),
    ["connect", "chat", "project"],
  );
  for (const step of ONBOARDING_STEPS) {
    assert.ok(step.title && step.headline && step.summary, step.id);
  }
});

test("新装：什么都没有，当前步是接上 AI", () => {
  const p = onboardingProgress(blank);
  assert.equal(p.doneCount, 0);
  assert.equal(p.total, 3);
  assert.equal(p.current, "connect");
});

test("完成判定全由数据推导，可以跳着做", () => {
  const p = onboardingProgress({ ...blank, projectCount: 1 });
  assert.deepEqual(doneStepIds(p), ["project"]);
  assert.equal(p.current, "connect");
  assert.equal(isStepDone("connect", { ...blank, installedAgents: ["codex"] }), false);
  assert.equal(isStepDone("connect", { ...blank, profileCount: 1 }), true);
  assert.equal(isStepDone("chat", { ...blank, userSessionCount: 1 }), true);
});

test("接上 AI 一屏的子阶段：没装 → 先装；装了没连 → 选连接方式；有连接 → 做完", () => {
  assert.equal(connectStage(blank), "install");
  assert.equal(connectStage({ ...blank, installedAgents: ["codex"] }), "choose");
  assert.equal(connectStage({ ...blank, installedAgents: ["codex"], profileCount: 1 }), "done");
  // 没装但有连接（比如别处建的）也算接通
  assert.equal(connectStage({ ...blank, profileCount: 1 }), "done");
});

test("newlyDone：只返回两次快照之间新完成的，按步骤顺序", () => {
  assert.deepEqual(newlyDone([], ["connect"]), ["connect"]);
  assert.deepEqual(newlyDone(["connect"], ["connect", "project", "chat"]), ["chat", "project"]);
  assert.deepEqual(newlyDone(["connect"], ["connect"]), []);
});

test("首次判定：已有连接是老用户，引导直接收起；其余当新用户", () => {
  assert.equal(decideInitialStatus(blank), "active");
  assert.equal(decideInitialStatus({ ...blank, installedAgents: ["codex"] }), "active");
  assert.equal(decideInitialStatus({ ...blank, profileCount: 1 }), "dismissed");
});

test("完成提示：首行是结果，后面是下一步；全做完是「上手完成」", () => {
  const n = completionNotice("connect", "chat", { installedLabel: "Claude Code" });
  assert.ok(n.text.startsWith("Claude Code 已接通\n"));
  assert.ok(n.text.includes("新对话"));
  assert.equal(n.tone, "success");
  assert.ok(completionNotice("connect", "chat").text.startsWith("连接已添加\n"));
  assert.ok(completionNotice("chat", "project").text.startsWith("第一段对话开始了\n"));
  const done = completionNotice("project", null);
  assert.ok(done.text.startsWith("上手完成\n"));
  assert.ok(done.text.includes("帮助"));
});

test("一键接入官方账号的按钮文案", () => {
  assert.equal(officialShortcutLabel("Claude Code"), "用 Claude Code 官方账号");
});

test("小提示：终端与标题合成一条，讲过的不再讲，都讲过就不弹", () => {
  const both = tipsNotice({});
  assert.ok(both?.startsWith("两个小提示\n"));
  assert.ok(both?.includes("终端") && both?.includes("命令行") && both?.includes("标题"));
  assert.ok(both?.includes("AI 自动起") && both?.includes("会话自动命名"));
  const onlyNaming = tipsNotice({ terminal: true });
  assert.ok(onlyNaming && !onlyNaming.includes(">_") && onlyNaming.includes("标题"));
  assert.equal(tipsNotice({ terminal: true, naming: true }), null);
});

test("存档：往返一致；损坏、空、未知状态当没判定过", () => {
  const state = { status: "active" as const, welcomed: true, acks: { terminal: true as const } };
  assert.deepEqual(parseOnboarding(serializeOnboarding(state)), state);
  assert.deepEqual(parseOnboarding(null), DEFAULT_ONBOARDING);
  assert.deepEqual(parseOnboarding("{坏了"), DEFAULT_ONBOARDING);
  assert.equal(parseOnboarding(JSON.stringify({ status: "weird" })).status, "unset");
});

test("旧存档（七步时代）：终端 / 标题确认沿用为小提示已知，网关确认与未知键丢弃，不丢状态", () => {
  const old = JSON.stringify({
    status: "active",
    welcomed: true,
    acks: { gateway: true, terminal: true, naming: true, bogus: true },
  });
  assert.deepEqual(parseOnboarding(old), {
    status: "active",
    welcomed: true,
    acks: { terminal: true, naming: true },
  });
});

test("stepTransitionDir：前进为 forward、回退为 backward、同屏为 none", () => {
  assert.equal(stepTransitionDir("connect", "connect"), "none");
  assert.equal(stepTransitionDir("connect", "chat"), "forward");
  assert.equal(stepTransitionDir("connect", "project"), "forward");
  assert.equal(stepTransitionDir("project", "chat"), "backward");
  assert.equal(stepTransitionDir("chat", "connect"), "backward");
});

test("试聊预设：首条与默认试问句一致，每条有名称与正文", () => {
  assert.equal(ONBOARDING_CHAT_STARTERS[0]?.prompt, SAMPLE_PROMPT);
  assert.ok(ONBOARDING_CHAT_STARTERS.length >= 3);
  for (const s of ONBOARDING_CHAT_STARTERS) {
    assert.ok(s.id && s.label && s.prompt.trim().length > 10);
  }
});

test("compatibleGatewaysForAgent：按协议槽匹配未绑定的已有网关，过滤已绑定、Cursor 与非对话模型", () => {
  const gateways = [
    {
      id: "gw-multi",
      name: "智谱 GLM",
      keyHint: "8a2f",
      slots: {
        anthropic: "https://open.bigmodel.cn/api/anthropic",
        openai: "https://open.bigmodel.cn/api/paas/v4",
        responses: "https://open.bigmodel.cn/api/v1",
      },
      models: [
        { id: "glm-5.3", status: "available" },
        { id: "cogview-4", status: "available" },
        { id: "glm-old", status: "stale" },
      ],
    },
    {
      id: "gw-moonshot",
      name: "Moonshot",
      slots: { openai: "https://api.moonshot.cn/v1" },
      models: [{ id: "kimi-k2.5", status: "available" }],
    },
  ];
  const profiles = [{ agent: "claude-code", gatewayId: "gw-multi" }];

  // claude-code 已绑 gw-multi，不再重复推荐；gw-moonshot 无 anthropic 槽，也不出现
  assert.deepEqual(compatibleGatewaysForAgent("claude-code", gateways, profiles), []);

  // codex 走 responses 槽：命中 gw-multi，且过滤掉出图模型 cogview-4 和 stale 模型
  const codexMatches = compatibleGatewaysForAgent("codex", gateways, profiles);
  assert.equal(codexMatches.length, 1);
  assert.equal(codexMatches[0]?.gateway.id, "gw-multi");
  assert.equal(codexMatches[0]?.slot, "responses");
  assert.deepEqual(codexMatches[0]?.models, ["glm-5.3"]);

  // kimi 对 moonshot.cn 自动选 kimi 协议
  const kimiMatches = compatibleGatewaysForAgent("kimi", gateways, profiles);
  assert.equal(kimiMatches.length, 2);
  assert.equal(kimiMatches.find((m) => m.gateway.id === "gw-moonshot")?.protocol, "kimi");

  // cursor 不接第三方网关
  assert.deepEqual(compatibleGatewaysForAgent("cursor", gateways, profiles), []);
});

test("R12 / M13 / V12B：区分已配置、本机可启动、最近成功与未知，覆盖安装错位、卸载、外部历史、认证失败与首条回复中断", async () => {
  const {
    deriveSessionVerificationFacts,
    evaluateConnectionReadiness,
    firstChatModelIndex,
    isProfileAutoDefaultEligible,
  } = await import("../src/chat-model-eligibility.ts");
  const { onboardingProfileReadiness } = await import("../src/onboarding.ts");

  // M09：连接编辑槽首个可对话模型索引——首项为出图时默认启动落到第二项聊天模型，「不能对话」与「默认启动」永不重行
  assert.equal(firstChatModelIndex(["gpt-image-2.5", "gpt-6-astra"]), 1);
  assert.equal(firstChatModelIndex(["text-embedding-3-large", "flux.1-pro"]), -1);

  // 1. 安装 A（claude-code）只配置 B（codex）：已配置但本机不可启动，connect 不算完成
  const installMismatch: OnboardingFacts = {
    installedAgents: ["claude-code"],
    gatewayCount: 1,
    profileCount: 1,
    userSessionCount: 0,
    projectCount: 0,
    profiles: [{ id: "p-cx", agent: "codex", name: "OpenAI", models: ["gpt-5"], hasKey: true }],
    verifiedReplyAtByProfile: {},
  };
  assert.equal(isStepDone("connect", installMismatch), false);
  const rMismatch = onboardingProfileReadiness(installMismatch, installMismatch.profiles![0]!);
  assert.equal(rMismatch.configured, "ready");
  assert.equal(rMismatch.launchable, "no");
  assert.equal(rMismatch.repairAction, "install_cli");
  assert.equal(rMismatch.verification, "unknown");

  // 2. CLI 事后卸载 + 外部历史导入（profileId 为空）：即便历史有输出也不算当前连接可启动或已验证回复
  const snapExt = deriveSessionVerificationFacts([
    { profileId: null, updatedAt: "2026-12-01T10:00:00Z", tokenUsage: { input: 20, output: 180 } },
  ]);
  assert.equal(snapExt.userSessionCount, 1);
  assert.equal(snapExt.externalHistoryCount, 1);
  assert.deepEqual(snapExt.verifiedReplyAtByProfile, {});

  const uninstalledWithExt: OnboardingFacts = {
    installedAgents: [],
    gatewayCount: 1,
    profileCount: 1,
    userSessionCount: snapExt.userSessionCount,
    externalHistoryCount: snapExt.externalHistoryCount,
    projectCount: 1,
    profiles: [{ id: "p-cx", agent: "codex", name: "OpenAI", models: ["gpt-5"], hasKey: true }],
    verifiedReplyAtByProfile: snapExt.verifiedReplyAtByProfile,
  };
  assert.equal(isStepDone("connect", uninstalledWithExt), false);
  assert.equal(isStepDone("chat", uninstalledWithExt), false);
  assert.equal(isStepDone("project", uninstalledWithExt), true);

  // 3. 认证失败（官方账号未登录 & API 探测失败）：不自动选为聊天默认，状态标验证失败
  const officialUnlogged = {
    id: "p-off",
    agent: "claude-code",
    accountType: "official" as const,
    models: [],
  };
  assert.equal(
    isProfileAutoDefaultEligible(officialUnlogged, {
      installedAgentIds: ["claude-code"],
      officialProbe: { "claude-code": "login" },
    }),
    false,
  );
  const rUnlogged = evaluateConnectionReadiness(officialUnlogged, {
    installedAgents: ["claude-code"],
    officialConnected: false,
  });
  assert.equal(rUnlogged.launchable, "no");
  assert.equal(rUnlogged.verification, "failed");
  assert.equal(rUnlogged.repairAction, "login_official");

  // 4. 首条回复中断（Mesa 启动了会话但 output === 0）：保持未知，不算完成首轮真实对话
  const snapInterrupted = deriveSessionVerificationFacts([
    { profileId: "p-cc", updatedAt: "2026-12-17T00:01:00Z", tokenUsage: { input: 64, output: 0 } },
  ]);
  assert.deepEqual(snapInterrupted.interruptedProfileIds, ["p-cc"]);
  assert.deepEqual(snapInterrupted.verifiedReplyAtByProfile, {});

  const interruptedFacts: OnboardingFacts = {
    installedAgents: ["claude-code"],
    gatewayCount: 1,
    profileCount: 1,
    userSessionCount: 1,
    projectCount: 0,
    profiles: [{ id: "p-cc", agent: "claude-code", models: ["claude-sonnet-4"], hasKey: true }],
    verifiedReplyAtByProfile: snapInterrupted.verifiedReplyAtByProfile,
    interruptedProfileIds: snapInterrupted.interruptedProfileIds,
  };
  assert.equal(isStepDone("connect", interruptedFacts), true);
  assert.equal(isStepDone("chat", interruptedFacts), false);
  const rInterrupted = onboardingProfileReadiness(interruptedFacts, interruptedFacts.profiles![0]!);
  assert.equal(rInterrupted.launchable, "yes");
  assert.equal(rInterrupted.verification, "unknown");
  assert.match(rInterrupted.verificationLabel, /中断/);

  // 5. 收到真实回复（output > 0）：最近成功状态变为 replied，chat 完成
  const snapOk = deriveSessionVerificationFacts([
    { profileId: "p-cc", updatedAt: "2026-12-17T00:05:00Z", tokenUsage: { input: 64, output: 128 } },
  ]);
  const verifiedFacts: OnboardingFacts = {
    ...interruptedFacts,
    verifiedReplyAtByProfile: snapOk.verifiedReplyAtByProfile,
    interruptedProfileIds: snapOk.interruptedProfileIds,
  };
  assert.equal(isStepDone("chat", verifiedFacts), true);
  const rVerified = onboardingProfileReadiness(verifiedFacts, verifiedFacts.profiles![0]!);
  assert.equal(rVerified.verification, "replied");
  assert.equal(rVerified.lastSucceededAt, "2026-12-17T00:05:00Z");
});

test("R33 / V33B：跳过连接、拒绝引导与离线状态持久化记住免打扰，不反复弹窗或粘性催促", () => {
  const saved = serializeOnboarding({
    status: "active",
    welcomed: true,
    acks: { skipConnect: true, terminal: true },
  });
  assert.deepEqual(parseOnboarding(saved), {
    status: "active",
    welcomed: true,
    acks: { skipConnect: true, terminal: true },
  });

  // 离线时不自动弹全屏向导拦截本地阅读，也不弹催接账号的粘性提示
  assert.equal(
    shouldSuppressOnboardingNag({
      status: "active",
      welcomed: false,
      isOffline: true,
      trigger: "auto_modal",
    }),
    true,
  );
  // 用户点过「稍后再说 / 跳过这步 / 先打开本地资料」后不再弹催接账号的粘性提示
  assert.equal(
    shouldSuppressOnboardingNag({
      status: "active",
      welcomed: true,
      connectionSkipped: true,
      isOffline: false,
      trigger: "connect_toast",
    }),
    true,
  );
  // 用户点过「不再显示」（dismissed）后彻底静默
  assert.equal(
    shouldSuppressOnboardingNag({
      status: "dismissed",
      welcomed: true,
      connectionSkipped: false,
      isOffline: false,
      trigger: "connect_toast",
    }),
    true,
  );
  // 正常在线新用户首次启动才允许弹一次
  assert.equal(
    shouldSuppressOnboardingNag({
      status: "active",
      welcomed: false,
      connectionSkipped: false,
      isOffline: false,
      trigger: "auto_modal",
    }),
    false,
  );
});
