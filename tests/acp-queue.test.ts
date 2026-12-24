import assert from "node:assert/strict";
import test from "node:test";
import {
  cancelEditAcpPrompt,
  clearSendingNowAcpPrompt,
  commitEditAcpPrompt,
  decideAcpQueueOnTurnEnd,
  emptyAcpQueue,
  enqueueAcpPrompt,
  pauseAcpQueue,
  popAcpPromptNow,
  rebuildAcpPayload,
  requestSendNowAcpPrompt,
  restoreFailedAcpDispatch,
  splitEditableAcpPayload,
  startEditAcpPrompt,
  supportsMesaQueue,
  supportsMesaQueueSteer,
  withdrawAcpPrompt,
  canDrainBoundAcpQueue,
  claimSingleAcpQueueDispatch,
  hasPendingAcpQueue,
  hydrateBoundAcpQueue,
  persistBoundAcpQueue,
  promoteAcpQueueBindingToSession,
  releaseFailedAcpQueueDispatch,
  type AcpQueueOwner,
} from "../src/acp-queue.ts";
import {
  salvageUnrecoverableQueueToDraft,
  sameSessionLinkReport,
  type SessionReportComparable,
} from "../src/session-tree-queue.ts";
import { readComposerDraft, type StorageLike } from "../src/composer-drafts.ts";

test("正常入队与完成回合：按 FIFO 顺序逐条自动出队，队空复位", () => {
  let q = emptyAcpQueue();
  q = enqueueAcpPrompt(q, "  第一句  ", 100, "q1");
  q = enqueueAcpPrompt(q, "第二句", 200, "q2");
  q = enqueueAcpPrompt(q, "   ", 300, "q-blank");
  assert.deepEqual(q.items.map((x) => [x.id, x.text]), [
    ["q1", "第一句"],
    ["q2", "第二句"],
  ]);

  const r1 = decideAcpQueueOnTurnEnd(q, "completed");
  assert.equal(r1.dispatch?.id, "q1");
  assert.deepEqual(r1.nextState.items.map((x) => x.id), ["q2"]);

  const r2 = decideAcpQueueOnTurnEnd(r1.nextState, "completed");
  assert.equal(r2.dispatch?.id, "q2");
  assert.deepEqual(r2.nextState, emptyAcpQueue());
});

test("普通停止（cancelled）与回合失败（failed）：暂停自动续发、消息原样保留，手动发送后恢复自动续发", () => {
  let q = emptyAcpQueue();
  q = enqueueAcpPrompt(q, "第一句", 100, "q1");
  q = enqueueAcpPrompt(q, "第二句", 200, "q2");

  const stopped = decideAcpQueueOnTurnEnd(q, "cancelled");
  assert.equal(stopped.dispatch, null);
  assert.equal(stopped.nextState.paused, true);
  assert.deepEqual(stopped.nextState.items.map((x) => x.id), ["q1", "q2"]);

  const failed = decideAcpQueueOnTurnEnd(q, "failed");
  assert.equal(failed.dispatch, null);
  assert.equal(failed.nextState.paused, true);

  // 暂停态即使收到 completed 也不擅自续发
  const stillPaused = decideAcpQueueOnTurnEnd(stopped.nextState, "completed");
  assert.equal(stillPaused.dispatch, null);
  assert.equal(stillPaused.nextState.paused, true);

  // 用户手动点「发送」发出第 1 条后，解除 paused，第 2 条恢复自动续发
  const manual = popAcpPromptNow(stopped.nextState, "q1");
  assert.equal(manual.item?.id, "q1");
  assert.equal(manual.nextState.paused, false);
  const nextAuto = decideAcpQueueOnTurnEnd(manual.nextState, "completed");
  assert.equal(nextAuto.dispatch?.id, "q2");
});

test("「立即发送」：标记 sendingNowId 后，无论是 cancelled 还是刚好自然 completed 都立刻发出目标条；撤回可中止插队", () => {
  let q = emptyAcpQueue();
  q = enqueueAcpPrompt(q, "第一句", 100, "q1");
  q = enqueueAcpPrompt(q, "第二句", 200, "q2");

  const armed = requestSendNowAcpPrompt(q, "q1");
  assert.equal(armed.sendingNowId, "q1");
  assert.equal(armed.paused, false);

  // 1. 收到 session/cancel 引起的 cancelled → 立刻发出 q1，q2 留队
  const onCancelled = decideAcpQueueOnTurnEnd(armed, "cancelled");
  assert.equal(onCancelled.dispatch?.id, "q1");
  assert.equal(onCancelled.nextState.sendingNowId, null);
  assert.deepEqual(onCancelled.nextState.items.map((x) => x.id), ["q2"]);

  // 2. cancel 还没到但本轮刚好自然 completed → 同样立刻发出 q1
  const onCompleted = decideAcpQueueOnTurnEnd(armed, "completed");
  assert.equal(onCompleted.dispatch?.id, "q1");
  assert.equal(onCompleted.nextState.sendingNowId, null);

  // 3. 本轮 failed → 不强发，清 sendingNowId 并暂停让用户看错误
  const onFailed = decideAcpQueueOnTurnEnd(armed, "failed");
  assert.equal(onFailed.dispatch, null);
  assert.equal(onFailed.nextState.sendingNowId, null);
  assert.equal(onFailed.nextState.paused, true);

  // 4. 等 cancel 期间用户点了撤回 → 删掉 q1 并清 sendingNowId，后续 cancelled 到来时不再误发 q2
  const withdrawn = withdrawAcpPrompt(armed, "q1");
  assert.equal(withdrawn.sendingNowId, null);
  const afterWithdrawCancel = decideAcpQueueOnTurnEnd(withdrawn, "cancelled");
  assert.equal(afterWithdrawCancel.dispatch, null);
  assert.equal(afterWithdrawCancel.nextState.paused, true);
  assert.deepEqual(afterWithdrawCancel.nextState.items.map((x) => x.id), ["q2"]);

  // 5. 超时/cancel 失败可清掉 sendingNowId
  assert.equal(clearSendingNowAcpPrompt(armed).sendingNowId, null);
});

test("原地编辑：不改排队顺序；编辑队首途中回合结束会暂缓自动发出，取消编辑转暂停不误发", () => {
  let q = emptyAcpQueue();
  q = enqueueAcpPrompt(q, "第一句", 100, "q1");
  q = enqueueAcpPrompt(q, "第二句", 200, "q2");

  q = startEditAcpPrompt(q, "q1");
  assert.equal(q.editingId, "q1");

  // 编辑 q1 期间当前轮结束：暂缓自动发出，避免把旧文案发出去
  const held = decideAcpQueueOnTurnEnd(q, "completed");
  assert.equal(held.dispatch, null);
  assert.equal(held.nextState.editingId, "q1");
  assert.equal(held.nextState.paused, false);

  // 取消编辑时若回合已空闲（turnOpen=false），自动置 paused 防止 Esc 误触续发
  const cancelledIdle = cancelEditAcpPrompt(held.nextState, false);
  assert.equal(cancelledIdle.editingId, null);
  assert.equal(cancelledIdle.paused, true);

  // 仍在运行中取消编辑则保持不暂停
  const cancelledBusy = cancelEditAcpPrompt(q, true);
  assert.equal(cancelledBusy.editingId, null);
  assert.equal(cancelledBusy.paused, false);

  // 保存编辑：文本更新、顺序不变（仍是 [q1, q2]）
  const committed = commitEditAcpPrompt(q, "q1", "修改后的第一句");
  assert.equal(committed.editingId, null);
  assert.deepEqual(committed.items.map((x) => [x.id, x.text]), [
    ["q1", "修改后的第一句"],
    ["q2", "第二句"],
  ]);
  // 空白内容不覆盖
  const blank = commitEditAcpPrompt(q, "q1", "   ");
  assert.equal(blank.items[0].text, "第一句");
});

test("发送失败回退与切模式/断连暂停：消息放回队首且绝不丢失", () => {
  let q = emptyAcpQueue();
  q = enqueueAcpPrompt(q, "第一句", 100, "q1");
  q = enqueueAcpPrompt(q, "第二句", 200, "q2");

  const { nextState, dispatch } = decideAcpQueueOnTurnEnd(q, "completed");
  assert.ok(dispatch);
  const restored = restoreFailedAcpDispatch(nextState, dispatch);
  assert.equal(restored.paused, true);
  assert.deepEqual(restored.items.map((x) => x.id), ["q1", "q2"]);

  // suppressAutoDrain（如等待切到终端模式）：不自动续发，暂停保留
  const suppressed = decideAcpQueueOnTurnEnd(q, "completed", { suppressAutoDrain: true });
  assert.equal(suppressed.dispatch, null);
  assert.equal(suppressed.nextState.paused, true);

  // 断连暂停
  const paused = pauseAcpQueue(requestSendNowAcpPrompt(q, "q1"));
  assert.equal(paused.paused, true);
  assert.equal(paused.sendingNowId, null);
  assert.equal(paused.items.length, 2);
});

test("原地编辑拆分与还原：保留出图抬头、图片/文档路径及改图前缀与示意图元数据行", () => {
  const raw = [
    "使用 image-gen 技能改图（出图模型 imagen-3，用 $MESA_IMAGE_TOOL 出图工具）：",
    "把标题改成蓝色",
    "标注图：/tmp/marked.png",
    "原图：/work/figures/arch/arch.png",
    "图纸：/work/figures/arch/figure.json",
    "可编辑文件：/work/figures/arch/arch.pptx",
    "/work/docs/paper.pdf",
  ].join("\n");

  const parts = splitEditableAcpPayload(raw);
  assert.match(parts.headLine ?? "", /^使用 image-gen 技能改图/);
  assert.equal(parts.bodyText, "把标题改成蓝色");
  assert.equal(parts.attachments.length, 3);
  assert.deepEqual(parts.attachments.map((a) => [a.kind, a.label ?? "", a.path]), [
    ["image", "标注图", "/tmp/marked.png"],
    ["image", "原图", "/work/figures/arch/arch.png"],
    ["doc", "", "/work/docs/paper.pdf"],
  ]);
  assert.equal(parts.metaLines.length, 2);

  // 修改正文并移除最后一个 PDF 附件，出图抬头与剩余图片/示意图元数据原样保留
  const rebuilt = rebuildAcpPayload(parts, "把标题改成深蓝色并放大", parts.attachments.slice(0, 2));
  assert.equal(
    rebuilt,
    [
      "使用 image-gen 技能改图（出图模型 imagen-3，用 $MESA_IMAGE_TOOL 出图工具）：",
      "把标题改成深蓝色并放大",
      "标注图：/tmp/marked.png",
      "原图：/work/figures/arch/arch.png",
      "图纸：/work/figures/arch/figure.json",
      "可编辑文件：/work/figures/arch/arch.pptx",
    ].join("\n"),
  );
});


test("supportsMesaQueue / supportsMesaQueueSteer：覆盖 ACP、Claude、Codex 与 OpenCode 原生通道并隔离兼容模式", () => {
  assert.equal(supportsMesaQueue({ kind: "acp", connection: "connected" }, true), true);
  assert.equal(supportsMesaQueueSteer({ kind: "acp", connection: "connected" }, true), false);
  // Kimi / Grok / CodeBuddy / Qwen 有自己的插话接口，由后端报上来
  assert.equal(supportsMesaQueueSteer({ kind: "acp", connection: "connected", extras: { canSteer: true } }, true), true);
  assert.equal(supportsMesaQueueSteer({ kind: "acp", connection: "disconnected", extras: { canSteer: true } }, true), false);

  assert.equal(supportsMesaQueue({ kind: "claude-native", connection: "connected" }, true), true);
  assert.equal(supportsMesaQueueSteer({ kind: "claude-native", connection: "connected" }, true), true);

  assert.equal(supportsMesaQueue({ kind: "codex", connection: "connected", canSend: true }, true), true);
  assert.equal(supportsMesaQueueSteer({ kind: "codex", connection: "connected", canSend: true }, true), true);
  assert.equal(supportsMesaQueue({ kind: "codex", connection: "connected", canSend: true }, false), false);
  assert.equal(supportsMesaQueue({ kind: "codex", connection: "connected", canSend: false }, true), false);

  assert.equal(supportsMesaQueue({ kind: "opencode", connection: "connected", canSend: true }, true), true);
  assert.equal(supportsMesaQueueSteer({ kind: "opencode", connection: "connected", canSend: true }, true), true);
  assert.equal(supportsMesaQueue({ kind: "opencode", connection: "connected", canSend: true }, false), false);

  assert.equal(supportsMesaQueue({ kind: "claude-native", connection: "disconnected" }, true), false);
  assert.equal(supportsMesaQueue({ kind: "hooks", connection: "connected" }, true), false);
});

function makeMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function baseSessionReport(acpQueue = emptyAcpQueue()): SessionReportComparable {
  return {
    file: "/tmp/s1.jsonl",
    sessionId: "s-proj-a",
    title: "表2核查",
    agentId: "claude-code",
    state: "linked",
    sync: "waiting",
    conv: [],
    checkpoints: [],
    pendingReply: true,
    convCursor: null,
    loadingOlder: false,
    confirmDetail: null,
    trustPrompt: null,
    menuPrompt: null,
    liveReply: null,
    liveReplySource: null,
    liveReplyStyled: null,
    liveTokens: null,
    liveThinking: null,
    promptSuggestion: null,
    tuiPanel: false,
    tuiNotice: null,
    waitScreen: null,
    firstRunNote: null,
    launchFailure: null,
    launchBlock: null,
    specialScreen: null,
    connIssue: null,
    quotaLimitHint: null,
    grokLoginStuck: false,
    ptyQuiet: false,
    stalled: false,
    launchPick: null,
    relay: null,
    skills: [],
    mcps: [],
    channel: null,
    acpQueue,
  };
}

test("R20 (V20A / M06)：无新模型输出时增删改队列立即刷新，切项目回来可编辑与撤回，恢复出队只发送一次", () => {
  const storage = makeMemoryStorage();
  const ownerA: AcpQueueOwner = {
    projectKey: "D:\\Projects\\PaperA",
    agentId: "claude-code",
    sessionId: "sess-a-1",
    tabId: "tab-a",
  };

  // 1. 上一轮忙、无新模型流式帧（其余 35 个字段引用完全不变）时入队两条消息：sameSessionLinkReport 立即返回 false 驱动父层刷新
  const before = baseSessionReport(emptyAcpQueue());
  let q = enqueueAcpPrompt(before.acpQueue, "先核对表 2 保持率", 1000, "q-a-1");
  q = enqueueAcpPrompt(q, "再顺便看附录 B", 1001, "q-a-2");
  const afterEnqueue = { ...before, acpQueue: q };
  assert.equal(sameSessionLinkReport(before, afterEnqueue), false, "仅 acpQueue 变化时父层必须立即刷新");
  assert.equal(sameSessionLinkReport(afterEnqueue, afterEnqueue), true);
  assert.equal(hasPendingAcpQueue(q), true);

  persistBoundAcpQueue(storage, ownerA, q, [], true, 1005);

  // 2. 切到另一项目 PaperB（水合为空，互不串队），再切回原项目 PaperA（switch_return 完整恢复）
  const ownerB: AcpQueueOwner = {
    projectKey: "D:\\Projects\\PaperB",
    agentId: "claude-code",
    sessionId: "sess-b-9",
    tabId: "tab-b",
  };
  assert.equal(
    hydrateBoundAcpQueue(storage, ownerB, { reason: "switch_return", isWindows: true }).state.items.length,
    0,
  );

  const returned = hydrateBoundAcpQueue(storage, ownerA, { reason: "switch_return", isWindows: true });
  assert.deepEqual(returned.state.items.map((x) => x.id), ["q-a-1", "q-a-2"]);
  assert.equal(returned.state.paused, false);

  // 3. 切回后原地编辑第 1 条、撤回第 2 条，均在无新模型输出时即时触发父层刷新
  let edited = startEditAcpPrompt(returned.state, "q-a-1");
  assert.equal(sameSessionLinkReport({ ...before, acpQueue: returned.state }, { ...before, acpQueue: edited }), false);
  edited = commitEditAcpPrompt(edited, "q-a-1", "先核对表 2 第 3 行保持率定义");
  edited = withdrawAcpPrompt(edited, "q-a-2");
  assert.deepEqual(edited.items.map((x) => [x.id, x.text]), [["q-a-1", "先核对表 2 第 3 行保持率定义"]]);

  // 4. 上一轮完成恢复出队：结合 claimSingleAcpQueueDispatch 严格只发送 1 次，重复 TurnEnd 或并发重放不会双发
  const dispatchedSet = new Set<string>(returned.dispatchedIds);
  assert.equal(canDrainBoundAcpQueue(ownerA, { ...ownerA, recoveryStatus: "verified" }, true).allowed, true);
  const turnEnd1 = decideAcpQueueOnTurnEnd(edited, "completed");
  assert.equal(turnEnd1.dispatch?.id, "q-a-1");
  assert.equal(claimSingleAcpQueueDispatch(dispatchedSet, turnEnd1.dispatch), true);
  assert.equal(claimSingleAcpQueueDispatch(dispatchedSet, turnEnd1.dispatch), false, "同一条消息绝不重复发送");
  assert.deepEqual(turnEnd1.nextState, emptyAcpQueue());

  persistBoundAcpQueue(storage, ownerA, turnEnd1.nextState, dispatchedSet, true, 1020);
  assert.equal(
    hydrateBoundAcpQueue(storage, ownerA, { reason: "restart", isWindows: true }).state.items.length,
    0,
    "已发送清空后重启不再残留旧队列",
  );
});

test("R20 (V20B / M06)：停止、重启或恢复未知时强制暂停且绝不向其他会话补发；未落盘标签关闭前支持转存草稿", () => {
  const storage = makeMemoryStorage();
  const initialUnlinked: AcpQueueOwner = {
    projectKey: "D:\\Projects\\PaperA",
    agentId: "codex",
    sessionId: null,
    tabId: "tab-new",
  };
  let q = enqueueAcpPrompt(emptyAcpQueue(), "排队待发的补充要求", 2000, "q-stop-1");
  persistBoundAcpQueue(storage, initialUnlinked, q, [], true, 2001);

  // 未拿到 sessionId 的临时标签在应用重启后绝不盲绑到其他空白会话
  assert.equal(
    hydrateBoundAcpQueue(storage, initialUnlinked, { reason: "restart", isWindows: true }).state.items.length,
    0,
  );

  // 会话落盘拿到真实 sessionId 后迁移绑定，重启或停止水合强制置 paused = true
  const linkedOwner = promoteAcpQueueBindingToSession(storage, initialUnlinked, "sess-codex-7", true);
  assert.equal(linkedOwner.sessionId, "sess-codex-7");
  const afterRestart = hydrateBoundAcpQueue(storage, linkedOwner, { reason: "restart", isWindows: true });
  assert.equal(afterRestart.state.items.length, 1);
  assert.equal(afterRestart.state.paused, true, "重启恢复后待发队列必须暂停等用户确认");
  assert.equal(decideAcpQueueOnTurnEnd(afterRestart.state, "completed").dispatch, null);

  // 恢复状态未知、已停止、切到其他会话/项目/Agent 时一律拒绝出队补发
  assert.equal(
    canDrainBoundAcpQueue(linkedOwner, { ...linkedOwner, recoveryStatus: "unknown" }, true).allowed,
    false,
  );
  assert.equal(
    canDrainBoundAcpQueue(linkedOwner, { ...linkedOwner, recoveryStatus: "stopped" }, true).allowed,
    false,
  );
  assert.equal(
    canDrainBoundAcpQueue(linkedOwner, { ...linkedOwner, sessionId: "sess-codex-other" }, true).allowed,
    false,
  );
  assert.equal(
    canDrainBoundAcpQueue(linkedOwner, { ...linkedOwner, projectKey: "D:\\Projects\\PaperB" }, true).allowed,
    false,
  );
  assert.equal(
    canDrainBoundAcpQueue(linkedOwner, { ...linkedOwner, agentId: "claude-code" }, true).allowed,
    false,
  );

  // 发送失败回退释放认领锁后，用户仍可在原会话手动重发
  const dispatched = new Set<string>();
  assert.equal(claimSingleAcpQueueDispatch(dispatched, afterRestart.state.items[0]), true);
  releaseFailedAcpQueueDispatch(dispatched, "q-stop-1");
  assert.equal(claimSingleAcpQueueDispatch(dispatched, afterRestart.state.items[0]), true);

  // 关闭无法按会话恢复的标签前，选择「保存为草稿」可将待发队列无损合并回目标草稿
  const draftStorage = makeMemoryStorage();
  const merged = salvageUnrecoverableQueueToDraft({
    targetTabId: "tab-fallback",
    projectRoot: "D:\\Projects\\PaperA",
    items: [{ text: "第一条待发" }, { text: "第二条待发" }],
    storage: draftStorage,
  });
  assert.equal(merged, "第一条待发\n\n第二条待发");
  assert.equal(readComposerDraft("tab:tab-fallback", draftStorage)?.text, "第一条待发\n\n第二条待发");
});
