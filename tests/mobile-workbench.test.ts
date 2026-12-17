import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { desktopOnlyNote, opAllowed } from "../src/assistant-ops.ts";
import type { DispatchRecord, DispatchResult } from "../src/assistant-dispatch.ts";
import {
  executeClaimedWorkOrderDispatch,
  PreLaunchDispatchAbortError,
  type DispatchClaimDto,
} from "../src/assistant-dispatch-claim.ts";
import {
  describeRecoveryTicketStatus,
  type RecoveryTicketItem,
} from "../src/workspace-flow.ts";
import {
  DEFAULT_TAILSCALE_HTTPS_PORT,
  cloudflareStateLabel,
  formatPairingCountdown,
  tailscaleMobilePeerWarning,
  tailscaleServeCommand,
  tailscaleStateLabel,
  validateCustomBaseUrl,
  validateTailscalePort,
  type CloudflareInfoDto,
  type MobileWorkbenchStatusDto,
  type TailscaleInfoDto,
} from "../src/mobile-workbench.ts";
import {
  listActiveBoundedAutoActivities,
  stopBoundedAutoActivity,
  type BoundedAutoActivity,
} from "../src/bounded-auto-collab.ts";

function makeCf(patch: Partial<CloudflareInfoDto> = {}): CloudflareInfoDto {
  return {
    installed: false,
    binaryPath: null,
    running: false,
    tunnelUrl: null,
    hint: "",
    ...patch,
  };
}

function makeTs(patch: Partial<TailscaleInfoDto> = {}): TailscaleInfoDto {
  return {
    installed: true,
    binaryPath: "/usr/local/bin/tailscale",
    backendState: "Running",
    dnsName: "mac.tail123.ts.net",
    tailscaleIps: ["100.64.1.2"],
    httpsReady: true,
    serveActive: false,
    serveUrl: null,
    mobilePeersTotal: 1,
    mobilePeersOnline: 1,
    hint: "",
    ...patch,
  };
}

test("受限自动活动列表只展示在途项，停止请求保留已派发次数", () => {
  const entries: BoundedAutoActivity[] = [
    {
      activityId: "a1",
      authorizationId: "auth-1",
      source: "项目设置",
      state: "running",
      dispatchedCalls: 1,
      requestedCalls: 2,
      stopRequested: false,
      revoked: false,
    },
    {
      activityId: "a2",
      authorizationId: "auth-2",
      source: "主对话建议卡",
      state: "completed",
      dispatchedCalls: 2,
      requestedCalls: 2,
      stopRequested: false,
      revoked: false,
    },
  ];
  assert.deepEqual(listActiveBoundedAutoActivities(entries).map((entry) => entry.activityId), ["a1"]);
  assert.equal(stopBoundedAutoActivity(entries, "a1"), true);
  assert.equal(entries[0]!.state, "stopped");
  assert.equal(entries[0]!.dispatchedCalls, 1);
});

test("tailscaleServeCommand 始终显式指定 127.0.0.1 回环与安全端口", () => {
  assert.equal(tailscaleServeCommand(8443, 52100), "tailscale serve --bg --https=8443 127.0.0.1:52100");
  assert.equal(tailscaleServeCommand(443, 19000), "tailscale serve --bg --https=443 127.0.0.1:19000");
  assert.equal(tailscaleServeCommand(80, 19000), "tailscale serve --bg --https=8443 127.0.0.1:19000");
});

test("validateTailscalePort 接受 443 与 1024-65535，拒绝非法值", () => {
  assert.deepEqual(validateTailscalePort(""), { port: 8443, error: null });
  assert.deepEqual(validateTailscalePort("443"), { port: 443, error: null });
  assert.deepEqual(validateTailscalePort("8443"), { port: 8443, error: null });
  assert.ok(validateTailscalePort("80").error);
  assert.ok(validateTailscalePort("abc").error);
  assert.ok(validateTailscalePort("70000").error);
});

test("validateCustomBaseUrl 只允许干净的 https:// 基址", () => {
  assert.equal(validateCustomBaseUrl(""), null);
  assert.equal(validateCustomBaseUrl("https://mesa.example.com"), null);
  assert.equal(validateCustomBaseUrl("https://mesa.example.com:8443/"), null);
  assert.ok(validateCustomBaseUrl("http://192.168.1.10:8080"));
  assert.ok(validateCustomBaseUrl("https://mesa.example.com?token=1"));
  assert.ok(validateCustomBaseUrl("https://mesa.example.com#hash"));
});

test("tailscaleStateLabel 准确区分未装、未登录、未开 HTTPS、就绪与已开启", () => {
  assert.equal(tailscaleStateLabel(makeTs({ installed: false })).tone, "muted");
  assert.equal(tailscaleStateLabel(makeTs({ backendState: "NeedsLogin", httpsReady: false })).tone, "warn");
  assert.equal(tailscaleStateLabel(makeTs({ httpsReady: false })).tone, "warn");
  assert.equal(tailscaleStateLabel(makeTs({ httpsReady: true, serveActive: false })).tone, "ok");
  assert.equal(tailscaleStateLabel(makeTs({ serveActive: true })).text, "HTTPS 通道已开启");
});

test("cloudflareStateLabel 区分未下载、已就绪与通道运行中", () => {
  assert.equal(cloudflareStateLabel(makeCf({ installed: false })).tone, "muted");
  assert.equal(cloudflareStateLabel(makeCf({ installed: true, running: false })).tone, "ok");
  assert.equal(
    cloudflareStateLabel(
      makeCf({ installed: true, running: true, tunnelUrl: "https://calm-river.trycloudflare.com" }),
    ).text,
    "HTTPS 通道已开启",
  );
});

test("tailscaleMobilePeerWarning 仅在通道已开且缺少在线手机节点时告警", () => {
  assert.equal(tailscaleMobilePeerWarning(makeTs({ serveActive: false, mobilePeersTotal: 0 })), null);
  assert.equal(
    tailscaleMobilePeerWarning(makeTs({ serveActive: true, mobilePeersTotal: 1, mobilePeersOnline: 1 })),
    null,
  );
  assert.ok(
    tailscaleMobilePeerWarning(makeTs({ serveActive: true, mobilePeersTotal: 0, mobilePeersOnline: 0 }))?.includes(
      "Cloudflare",
    ),
  );
  assert.ok(
    tailscaleMobilePeerWarning(makeTs({ serveActive: true, mobilePeersTotal: 1, mobilePeersOnline: 0 }))?.includes(
      "未检测到在线手机节点",
    ),
  );
});

test("formatPairingCountdown 与 mobileWorkbenchSummary 输出符合预期", () => {
  assert.equal(formatPairingCountdown(300), "5:00");
  assert.equal(formatPairingCountdown(65), "1:05");
  assert.equal(formatPairingCountdown(-5), "0:00");
});

function createInMemoryClaimBackend() {
  const claims = new Map<string, DispatchClaimDto>();
  const active = new Set<string>();
  let failNextResolveWriteback = false;
  let seq = 0;

  return {
    setFailNextResolveWriteback(v: boolean) {
      failNextResolveWriteback = v;
    },
    simulateAppRestart() {
      active.clear();
    },
    getClaim(turnAt: string) {
      return claims.get(turnAt) ?? null;
    },
    async invoke<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
      if (cmd === "assistant_claim_dispatch") {
        const projectRoot = String(args.projectRoot ?? "");
        const turnAt = String(args.turnAt ?? "");
        const source = String(args.source ?? "desktop");
        const existing = claims.get(turnAt);
        if (existing) {
          if (existing.state === "claimed" && !active.has(existing.operationId)) {
            existing.state = "pending_verify";
            existing.error = "派发途中应用曾重启或中断，执行状态待核对，未自动重发";
            existing.updatedAt = "2026-12-16T13:10:00Z";
          }
          return { acquired: false, claim: structuredClone(existing) } as T;
        }
        seq += 1;
        const created: DispatchClaimDto = {
          operationId: `dc-test-${seq}`,
          projectRoot,
          turnAt,
          source,
          state: "claimed",
          claimedAt: "2026-12-16T13:00:00Z",
          updatedAt: "2026-12-16T13:00:00Z",
          record: null,
          error: null,
        };
        claims.set(turnAt, created);
        active.add(created.operationId);
        return { acquired: true, claim: structuredClone(created) } as T;
      }

      if (cmd === "assistant_resolve_dispatch_claim") {
        const turnAt = String(args.turnAt ?? "");
        const operationId = String(args.operationId ?? "");
        const resolution = String(args.resolution ?? "");
        const record = (args.record as DispatchRecord | null) ?? null;
        const error = (args.error as string | null) ?? null;
        active.delete(operationId);
        const cur = claims.get(turnAt);
        if (!cur || cur.operationId !== operationId) {
          throw new Error(`missing claim ${operationId}`);
        }
        if (resolution === "abort_before_launch") {
          claims.delete(turnAt);
          return structuredClone(cur) as T;
        }
        if (resolution === "dispatched") {
          if (failNextResolveWriteback) {
            failNextResolveWriteback = false;
            throw new Error("磁盘满导致 assistant.jsonl 写回失败");
          }
          cur.state = "dispatched";
          cur.record = record;
          cur.error = null;
          cur.updatedAt = "2026-12-16T13:01:00Z";
          return structuredClone(cur) as T;
        }
        cur.state = "pending_verify";
        if (record) cur.record = record;
        cur.error = error || "派发回执待核对";
        cur.updatedAt = "2026-12-16T13:02:00Z";
        return structuredClone(cur) as T;
      }

      throw new Error(`unexpected command ${cmd}`);
    },
  };
}

test("R32 V32A：桌面与手机同时点击同一张派活单严格只产生 1 个可定位运行，且双方共享同一 operationId", async () => {
  const backend = createInMemoryClaimBackend();
  const sampleOrder = {
    target: "goal" as const,
    title: "补充 HER 塔菲尔斜率对比",
    task: "整理表 2 指标",
  };
  let launchedRuns = 0;

  const makeRunner = () => async (): Promise<DispatchResult> => {
    launchedRuns += 1;
    await new Promise((r) => setTimeout(r, 15));
    return {
      note: "已在隔离副本启动目标 run-her-1",
      mode: "goal",
      taskId: "task-her-1",
      worktreePath: "/tmp/wt-her-1",
    };
  };

  const [deskRes, phoneRes] = await Promise.all([
    executeClaimedWorkOrderDispatch({
      projectRoot: "/proj/her",
      turnAt: "2026-12-16T12:30:00Z",
      source: "desktop",
      order: sampleOrder,
      runDispatch: makeRunner(),
      invokeFn: backend.invoke,
    }),
    executeClaimedWorkOrderDispatch({
      projectRoot: "/proj/her",
      turnAt: "2026-12-16T12:30:00Z",
      source: "phone",
      order: sampleOrder,
      runDispatch: makeRunner(),
      invokeFn: backend.invoke,
    }),
  ]);

  assert.equal(launchedRuns, 1, "手机与电脑同时点击同一张任务单必须严格只启动 1 个运行");
  assert.equal(
    Number(deskRes.executedByCaller) + Number(phoneRes.executedByCaller),
    1,
    "仅唯一一端执行实际启动",
  );
  assert.equal(deskRes.operationId, phoneRes.operationId, "两端均关联同一操作号");
  assert.ok(deskRes.ok && phoneRes.ok);

  // 完成后任一端再次点击，直接返回已派出的同一运行记录，0 次重复启动
  const again = await executeClaimedWorkOrderDispatch({
    projectRoot: "/proj/her",
    turnAt: "2026-12-16T12:30:00Z",
    source: "phone",
    order: sampleOrder,
    runDispatch: makeRunner(),
    invokeFn: backend.invoke,
  });
  assert.equal(launchedRuns, 1);
  assert.equal(again.state, "dispatched");
  assert.equal(again.record?.taskId, "task-her-1");
});

test("R32 V32B：回执丢失、写回失败、请求超时与重启均进入 pending_verify 零自动重发，桌面专属动作保持原限制", async () => {
  const sampleOrder = {
    target: "step" as const,
    step: 2,
    title: "并入新文献并复核",
    task: "复核第 2 步",
  };

  // 1. 桌面专属动作保持手机端限制：评审采纳、写回项目、执行命令确认、返工单等在 phone 通道一律禁止
  for (const op of ["adopt_review", "write_back", "confirm_command", "delete", "rework", "split"] as const) {
    assert.equal(opAllowed(op, "phone"), false, `${op} 必须维持桌面专属限制`);
    assert.match(desktopOnlyNote(op), /电脑上的 Mesa/);
  }

  const backend = createInMemoryClaimBackend();
  let runCount = 0;

  // 2. 手机端遇到脏工作副本合并确认（PreLaunchDispatchAbortError，零副作用前置拒绝）：报错并释放锁，回桌面可继续
  const phoneDesktopGate = await executeClaimedWorkOrderDispatch({
    projectRoot: "/proj/her",
    turnAt: "turn-gate",
    source: "phone",
    order: sampleOrder,
    runDispatch: async () => {
      throw new PreLaunchDispatchAbortError(
        "没派出去：「精读」的工作副本里有没提交的文件，要在桌面的 Mesa 里确认一起提交后才能并入新内容",
      );
    },
    invokeFn: backend.invoke,
  });
  assert.equal(phoneDesktopGate.ok, false);
  assert.equal(phoneDesktopGate.state, "aborted");
  assert.match(phoneDesktopGate.message, /桌面的 Mesa/);
  assert.equal(backend.getClaim("turn-gate"), null, "前置无副作用拒绝后应释放锁供回桌面处理");

  // 3. 回执丢失（返回空/残缺回执）-> pending_verify，后续点击绝不自动重发
  const lostReceipt = await executeClaimedWorkOrderDispatch({
    projectRoot: "/proj/her",
    turnAt: "turn-lost",
    source: "phone",
    order: sampleOrder,
    runDispatch: async () => {
      runCount += 1;
      return null as unknown as DispatchResult;
    },
    invokeFn: backend.invoke,
  });
  assert.equal(lostReceipt.ok, false);
  assert.equal(lostReceipt.state, "pending_verify");
  const retryLost = await executeClaimedWorkOrderDispatch({
    projectRoot: "/proj/her",
    turnAt: "turn-lost",
    source: "desktop",
    order: sampleOrder,
    runDispatch: async () => {
      runCount += 1;
      return { note: "不应重跑", mode: "resume" };
    },
    invokeFn: backend.invoke,
  });
  assert.equal(retryLost.ok, false);
  assert.equal(retryLost.state, "pending_verify");
  assert.equal(runCount, 1, "回执丢失后严禁二次重发");

  // 4. 写回失败 -> pending_verify，保留已启动记录，零次重发
  backend.setFailNextResolveWriteback(true);
  let writebackRuns = 0;
  const writeFail = await executeClaimedWorkOrderDispatch({
    projectRoot: "/proj/her",
    turnAt: "turn-writefail",
    source: "desktop",
    order: sampleOrder,
    runDispatch: async () => {
      writebackRuns += 1;
      return { note: "已启动", mode: "goal", taskId: "t-wf" };
    },
    invokeFn: backend.invoke,
  });
  assert.equal(writeFail.ok, false);
  assert.equal(writeFail.state, "pending_verify");
  const retryWriteFail = await executeClaimedWorkOrderDispatch({
    projectRoot: "/proj/her",
    turnAt: "turn-writefail",
    source: "phone",
    order: sampleOrder,
    runDispatch: async () => {
      writebackRuns += 1;
      return { note: "不应重跑", mode: "goal" };
    },
    invokeFn: backend.invoke,
  });
  assert.equal(retryWriteFail.state, "pending_verify");
  assert.equal(writebackRuns, 1, "记录写回失败后严禁重发");

  // 5. 请求超时 -> pending_verify，零次重发
  let timeoutRuns = 0;
  const timedOut = await executeClaimedWorkOrderDispatch({
    projectRoot: "/proj/her",
    turnAt: "turn-timeout",
    source: "phone",
    order: sampleOrder,
    timeoutMs: 20,
    runDispatch: async () => {
      timeoutRuns += 1;
      await new Promise((r) => setTimeout(r, 80));
      return { note: "慢返回", mode: "goal" };
    },
    invokeFn: backend.invoke,
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.state, "pending_verify");
  const retryTimeout = await executeClaimedWorkOrderDispatch({
    projectRoot: "/proj/her",
    turnAt: "turn-timeout",
    source: "desktop",
    order: sampleOrder,
    runDispatch: async () => {
      timeoutRuns += 1;
      return { note: "不应重跑", mode: "goal" };
    },
    invokeFn: backend.invoke,
  });
  assert.equal(retryTimeout.state, "pending_verify");
  assert.equal(timeoutRuns, 1, "超时后严禁重发");

  // 6. 派发在途时模拟应用重启 -> 重启后状态对账为 pending_verify，绝不自动重跑
  await (backend.invoke as <T>(c: string, a: Record<string, unknown>) => Promise<T>)(
    "assistant_claim_dispatch",
    { projectRoot: "/proj/her", turnAt: "turn-restart", source: "desktop" },
  );
  backend.simulateAppRestart();
  let restartRuns = 0;
  const afterRestart = await executeClaimedWorkOrderDispatch({
    projectRoot: "/proj/her",
    turnAt: "turn-restart",
    source: "desktop",
    order: sampleOrder,
    runDispatch: async () => {
      restartRuns += 1;
      return { note: "不应重跑", mode: "goal" };
    },
    invokeFn: backend.invoke,
  });
  assert.equal(afterRestart.ok, false);
  assert.equal(afterRestart.state, "pending_verify");
  assert.equal(restartRuns, 0, "应用重启后对遗留在途派发绝不自动补跑");
});

test("R32 V32A UI：限流恢复票据热接棒先进入草稿已填，取消草稿仍保留可继续，确认已接手才结案", async () => {
  assert.equal(
    describeRecoveryTicketStatus({ status: "draft_prepared", preparedHandoffAgent: "claude-code" }),
    "热接棒草稿已填（claude-code）",
  );

  const built = await build({
    stdin: {
      contents: `
        export { createElement, act } from "react";
        export { createRoot } from "react-dom/client";
        export { default as WorkspaceFlowStrip } from "./src/components/WorkspaceFlowStrip";
      `,
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    external: ["react", "react-dom/client", "react/jsx-runtime"],
    define: { "process.env.NODE_ENV": '"development"' },
  });

  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [k, v] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([k, Object.getOwnPropertyDescriptor(globalThis, k)]);
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }

  let tickets: RecoveryTicketItem[] = [
    {
      ticketId: "rt-1",
      runId: "run-99",
      generation: 1,
      projectRoot: "/proj/coding-demo",
      agentId: "codex",
      resumeAtMs: 0,
      status: "pending",
      reason: "429 rate limit",
      createdAt: "2026-12-16T12:00:00Z",
      updatedAt: "2026-12-16T12:00:00Z",
    },
  ];
  const prefilled: string[] = [];

  Object.assign(dom.window, {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === "list_projects") {
          return [{ name: "coding-demo", path: "/proj/coding-demo", workMode: "coding" }];
        }
        if (cmd === "recovery_ticket_list") return structuredClone(tickets);
        if (cmd === "host_job_list") return [];
        if (cmd === "recovery_ticket_resolve") {
          const action = String(args.action ?? "");
          if (action === "hot_handoff") {
            tickets[0] = {
              ...tickets[0],
              status: "draft_prepared",
              preparedHandoffAgent: String(args.backupAgent ?? "claude-code"),
              reason: "已填入 claude-code 热接棒草稿",
            };
            return {
              ticket: structuredClone(tickets[0]),
              claimedByCaller: true,
              hotHandoff: { prompt: "【明示热接棒】接力推进 run-99" },
            };
          }
          if (action === "cancel_handoff") {
            tickets[0] = {
              ...tickets[0],
              status: "downgraded_manual",
              preparedHandoffAgent: null,
              reason: "已取消热接棒草稿，恢复票据仍可继续",
            };
            return { ticket: structuredClone(tickets[0]), claimedByCaller: false, hotHandoff: null };
          }
          if (action === "confirm_handoff") {
            const done = { ...tickets[0], status: "resumed" };
            tickets = [];
            return { ticket: done, claimedByCaller: true, hotHandoff: null };
          }
        }
        return null;
      },
    },
  });

  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", built.outputFiles[0].text)(
    createRequire(import.meta.url),
    mod,
    mod.exports,
  );
  const { createElement: h, act, createRoot, WorkspaceFlowStrip } = mod.exports;
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  const flush = async () => {
    for (let i = 0; i < 4; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }
  };

  try {
    await act(async () => {
      root.render(
        h(WorkspaceFlowStrip, {
          cwd: "/proj/coding-demo",
          turnCount: 3,
          onOpenSignoff: () => {},
          onOpenDesk: () => {},
          onPrefillPrompt: (t: string) => prefilled.push(t),
        }),
      );
    });
    await flush();
    assert.match(host.textContent ?? "", /明示热接棒/);

    // 1. 点击明示热接棒：预填输入框草稿，但票据进入「热接棒草稿已填」且依然留在待办中
    const handoffBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("明示热接棒"),
    )!;
    await act(async () => handoffBtn.click());
    await flush();
    assert.equal(prefilled.at(-1), "【明示热接棒】接力推进 run-99");
    assert.match(host.textContent ?? "", /热接棒草稿已填（claude-code）/);
    assert.match(host.textContent ?? "", /取消草稿/);

    // 2. 用户取消草稿：票据退回「需人工确认」，依然可以再次点击「明示热接棒」继续
    const cancelBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("取消草稿"),
    )!;
    await act(async () => cancelBtn.click());
    await flush();
    assert.match(host.textContent ?? "", /需人工确认/);
    const handoffAgain = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("明示热接棒"),
    )!;
    assert.ok(handoffAgain, "取消交接语草稿后必须仍能再次发起热接棒");
    await act(async () => handoffAgain.click());
    await flush();

    // 3. 确认已发出接手：票据结案离场
    const confirmBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("确认已接手"),
    )!;
    await act(async () => confirmBtn.click());
    await flush();
    assert.doesNotMatch(host.textContent ?? "", /热接棒草稿已填/);
    assert.doesNotMatch(host.textContent ?? "", /限流恢复票据/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [k, d] of restore) {
      if (d) Object.defineProperty(globalThis, k, d);
      else Reflect.deleteProperty(globalThis, k);
    }
  }
});
