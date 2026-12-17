import assert from "node:assert/strict";
import test from "node:test";
import {
  afterOpenHint,
  dialogTitle,
  needsDialog,
  openButtonLabel,
  primaryAction,
  sessionTarget,
  sortChecks,
  type HandoffPlanDto,
} from "../src/client-open.ts";
import {
  evaluateDegradationStayGuard,
  recordExternalOpenRequested,
  resolveExternalHandoffOutcome,
  type DegradationFaultKind,
} from "../src/offline-handoff-update-guard.ts";

function plan(over: Partial<HandoffPlanDto> = {}): HandoffPlanDto {
  return {
    clientId: "codex-desktop",
    display: "Codex 客户端",
    level: "session",
    verdict: "ready",
    checks: [],
    fix: null,
    downloadUrl: null,
    ...over,
  };
}

test("全部通过才免弹层直接打开", () => {
  assert.equal(needsDialog(plan()), false);
  assert.equal(
    needsDialog(plan({ checks: [{ id: "provider_ok", status: "ok", text: "ok" }] })),
    false,
  );
  for (const status of ["note", "warn", "fix", "block"] as const) {
    assert.equal(
      needsDialog(plan({ checks: [{ id: "x", status, text: "t" }] })),
      true,
      status,
    );
  }
  assert.equal(needsDialog(plan({ verdict: "blocked" })), true);
});

test("检查项按严重度排序，同级保持后端顺序", () => {
  const sorted = sortChecks([
    { id: "a", status: "ok", text: "" },
    { id: "b", status: "warn", text: "" },
    { id: "c", status: "block", text: "" },
    { id: "d", status: "warn", text: "" },
    { id: "e", status: "fix", text: "" },
    { id: "f", status: "note", text: "" },
  ]);
  assert.deepEqual(
    sorted.map((c) => c.id),
    ["c", "e", "b", "d", "f", "a"],
  );
});

test("主按钮：拦截没有、修复写明写盘、警告才叫仍然打开", () => {
  assert.equal(primaryAction(plan({ verdict: "blocked" })).enabled, false);
  assert.equal(primaryAction(plan({ verdict: "needsFix" })).label, "写入并打开");
  assert.equal(
    primaryAction(plan({ checks: [{ id: "w", status: "warn", text: "" }] })).label,
    "仍然打开",
  );
  assert.equal(
    primaryAction(plan({ checks: [{ id: "n", status: "note", text: "" }] })).label,
    "打开",
  );
});

test("项目级文案写明只开项目，会话级不带项目二字", () => {
  const c = { display: "Claude 桌面版" };
  assert.equal(openButtonLabel(c, "session"), "在 Claude 桌面版打开");
  assert.equal(openButtonLabel(c, "project"), "在 Claude 桌面版打开项目");
  assert.equal(dialogTitle(plan({ level: "project" })), "在 Codex 客户端打开项目");
  assert.equal(dialogTitle(plan()), "在 Codex 客户端打开这条对话");
});

test("会话目标把缺省字段规整为 null", () => {
  const t = sessionTarget({ agent: "codex", sessionId: "abc" }, true);
  assert.deepEqual(t, {
    kind: "session",
    agent: "codex",
    sessionId: "abc",
    filePath: null,
    provider: null,
    profileId: null,
    liveInMesa: true,
  });
});

test("打开后的固定提醒点明客户端侧失败 Mesa 看不到", () => {
  assert.match(afterOpenHint("Claude 桌面版"), /Claude 桌面版.*Mesa 看不到/);
});

test("R38 / V38A & V38B：深链仅记为已请求打开并按真实接手结果结案；登录失败、慢盘、被拒权限、配额用尽或客户端不可观察时留在原任务且零换号零重复执行", () => {
  const req = recordExternalOpenRequested({
    handoffId: "h-1",
    clientId: "codex-desktop",
    clientDisplay: "Codex 客户端",
    targetKey: "codex:sess-88",
    profileId: "prof-codex-main",
    nowMs: 1000,
  });
  assert.equal(req.stage, "requested_open");
  assert.equal(req.originalTodoClosed, false);
  assert.equal(req.canReturnToOriginalTask, true);

  // 客户端未成功接手退回原任务：原待办不误销账
  const stayed = resolveExternalHandoffOutcome(req, "external_failed_returned", undefined, 2000);
  assert.equal(stayed.originalTodoClosed, false);
  assert.equal(stayed.canReturnToOriginalTask, true);

  // 确认外部客户端真实接手后才结案
  const takenOver = resolveExternalHandoffOutcome(req, "confirmed_taken_over", undefined, 3000);
  assert.equal(takenOver.stage, "confirmed_taken_over");
  assert.equal(takenOver.originalTodoClosed, true);

  const faults: DegradationFaultKind[] = [
    "auth_failed",
    "slow_disk",
    "permission_denied",
    "quota_exhausted",
    "client_unobservable",
  ];
  for (const fault of faults) {
    const res = evaluateDegradationStayGuard({
      fault,
      currentProfileId: "prof-codex-main",
      draftText: "未发送的核对指令",
    });
    assert.equal(res.stayOnOriginalTask, true, fault);
    assert.equal(res.keptProfileId, "prof-codex-main", fault);
    assert.equal(res.autoReplacedAccount, false, fault);
    assert.equal(res.duplicateExecutions, 0, fault);
    assert.equal(res.preservedDraftText, "未发送的核对指令", fault);
  }
});
