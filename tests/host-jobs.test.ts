import { describe, it, test } from "node:test";
import assert from "node:assert/strict";
import {
  canSendControlledStop,
  describeHostJobBadge,
  describeIsolationTierBadge,
  describePreflightBadge,
  tokenizeShellCommand,
  formatBytesCompact,
  formatQuitDialogPlan,
  summarizeHostJobContention,
  resolveLaunchDir,
  type HostJobAttemptDto,
} from "../src/host-jobs.ts";

function makeAttempt(overrides: Partial<HostJobAttemptDto> = {}): HostJobAttemptDto {
  return {
    attemptId: "att-1",
    runId: "run-1",
    seq: 1,
    nonce: "n1",
    specDigest: "d1",
    projectRoot: "/tmp/p",
    label: "VN-DFT",
    state: "running",
    targetKind: "local",
    targetNodeId: null,
    attemptDir: "/tmp/p/attempts/0001-att-1",
    resourceKeys: ["/tmp/p/dft"],
    supervisorPid: 100,
    workloadPid: 200,
    exitCode: null,
    reason: "",
    lastProbeSummary: null,
    freezesDestructive: false,
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
    ...overrides,
  };
}

describe("host-jobs M4a helpers", () => {
  it("formatQuitDialogPlan splits continuing compute vs stopping agents and never offers stop-compute", () => {
    const plan = formatQuitDialogPlan(2, 1, {
      continuingCount: 1,
      unknownCount: 1,
      stopUnconfirmedCount: 0,
      launchingCount: 0,
      summaryLine: "1 个后台计算将继续运行，1 个计算状态待确认",
    });
    assert.equal(plan.shouldPrompt, true);
    assert.match(plan.message, /1 个后台计算将继续运行/);
    assert.match(plan.message, /1 个后台计算状态待确认/);
    assert.match(plan.message, /2 段对话的 AI与1 个定时\/无头任务将停止/);
    assert.equal(plan.confirmText, "退出 Mesa（长作业继续）");
    assert.equal(plan.danger, true);

    const onlyCompute = formatQuitDialogPlan(0, 0, {
      continuingCount: 2,
      unknownCount: 0,
      stopUnconfirmedCount: 0,
      launchingCount: 0,
      summaryLine: "2 个后台计算将继续运行",
    });
    assert.equal(onlyCompute.shouldPrompt, true);
    assert.equal(onlyCompute.danger, false);
    assert.equal(onlyCompute.confirmText, "退出 Mesa（长作业继续）");

    const idle = formatQuitDialogPlan(0, 0, {
      continuingCount: 0,
      unknownCount: 0,
      stopUnconfirmedCount: 0,
      launchingCount: 0,
      summaryLine: "",
    });
    assert.equal(idle.shouldPrompt, false);
  });

  it("freezes stop action on unknown/identity_mismatch/stop_unconfirmed and summarizes contention", () => {
    const running = makeAttempt({ state: "running", freezesDestructive: false });
    const unknown = makeAttempt({ state: "unknown", freezesDestructive: true });
    const unconf = makeAttempt({ state: "stop_unconfirmed", freezesDestructive: true });
    const done = makeAttempt({ state: "succeeded", freezesDestructive: false });

    assert.equal(canSendControlledStop(running), true);
    assert.equal(canSendControlledStop(unknown), false);
    assert.equal(canSendControlledStop(unconf), false);
    assert.equal(canSendControlledStop(done), false);

    assert.equal(describeHostJobBadge("stop_unconfirmed").tone, "danger");
    assert.equal(summarizeHostJobContention([running, unknown, done]), "长作业运行 1 · 待人工核对 1");
    assert.equal(summarizeHostJobContention([done]), null);
  });
  it("describes M4b 3-tier honest isolation badges and formats cleanup bytes", () => {
    assert.equal(describeIsolationTierBadge("verified_os_sandbox").tone, "ok");
    assert.equal(describeIsolationTierBadge("mesa_proxy_write_only").tone, "warn");
    assert.equal(describeIsolationTierBadge("unsandboxed_shell").tone, "danger");
    assert.equal(formatBytesCompact(512), "512 B");
    assert.equal(formatBytesCompact(2048), "2.0 KB");
    assert.equal(formatBytesCompact(5 * 1024 * 1024), "5.0 MB");
  });
  it("describes M4c SSH preflight badges", () => {
    assert.equal(describePreflightBadge("pass").tone, "ok");
    assert.equal(describePreflightBadge("warn").tone, "warn");
    assert.equal(describePreflightBadge("block").tone, "danger");
  });
  it("tokenizes quoted Windows paths and arguments without running a shell", () => {
    assert.deepEqual(tokenizeShellCommand(String.raw`"C:\Program Files\Python\python.exe" 'my scripts/job.py' "" --name="two words"`),
      [String.raw`C:\Program Files\Python\python.exe`, "my scripts/job.py", "", "--name=two words"]);
    assert.throws(() => tokenizeShellCommand('python "path'), /引号未闭合/);
  });
});

test("长作业工作子目录：空为项目根，相对子目录按项目根的分隔符拼接，绝对路径与 .. 拒绝", () => {
  assert.equal(resolveLaunchDir("/lab/proj", ""), "/lab/proj");
  assert.equal(resolveLaunchDir("/lab/proj/", "./runs/dft-01/"), "/lab/proj/runs/dft-01");
  assert.equal(resolveLaunchDir("C:\\lab\\proj", "runs\\dft-01"), "C:\\lab\\proj\\runs\\dft-01");
  assert.throws(() => resolveLaunchDir("/lab/proj", "../other"));
  assert.throws(() => resolveLaunchDir("/lab/proj", "/etc"));
  assert.throws(() => resolveLaunchDir("C:\\lab\\proj", "D:\\x"));
});
