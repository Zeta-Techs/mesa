/**
 * 跨端（桌面 / 手机工作台 / 飞书 / 桌宠）派活单「先原子领取、后单次执行、异常留待核对」统一协调器（R32 / V32A / V32B）：
 * - 在调用 `dispatchWorkOrder` 之前，先经后端 `assistant_claim_dispatch`（持 `records.lock` OS 文件锁）原子领取；
 * - 手机与桌面同时点同一张任务单时，仅唯一一端拿到 `acquired = true` 并启动 1 个运行，另一端立即得到同一 `operationId`；
 * - 若执行途中发生回执丢失、写回失败、请求超时或进程重启，一律锁定在 `pending_verify`（待核对是否已启动），绝不自动二次重发计费运行；
 * - 仅当在前置校验或桌面专属门禁（如脏工作副本合并确认、归档副本恢复确认）阶段确认零副作用拒绝时，才释放领取锁供回桌面继续。
 */
import { invoke } from "@tauri-apps/api/core";
import type { DispatchRecord, DispatchResult } from "./assistant-dispatch.ts";
import type { WorkOrder } from "./project-assistant.ts";

/** 尚未拉起任何运行、工作树或留话前被前置校验或桌面专属门禁拒绝的错误（可安全释放派活领取锁） */
export class PreLaunchDispatchAbortError extends Error {
  readonly preLaunchAbort = true;
  constructor(message: string) {
    super(message);
    this.name = "PreLaunchDispatchAbortError";
  }
}

export function isPreLaunchDispatchAbort(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === "object" &&
      "preLaunchAbort" in err &&
      (err as { preLaunchAbort?: unknown }).preLaunchAbort === true,
  );
}

export type DispatchClaimSource = "desktop" | "phone" | "im" | "pet";
export type DispatchClaimState = "claimed" | "dispatched" | "pending_verify";

export interface DispatchClaimDto {
  operationId: string;
  projectRoot: string;
  turnAt: string;
  source: DispatchClaimSource | string;
  state: DispatchClaimState | string;
  claimedAt: string;
  updatedAt: string;
  record?: DispatchRecord | null;
  error?: string | null;
}

export interface ClaimDispatchOutcomeDto {
  acquired: boolean;
  claim: DispatchClaimDto;
}

export interface ClaimedDispatchExecutionResult {
  ok: boolean;
  /** true 表示本次调用是实际执行启动的一端；false 表示已被另一端领取/已派过/待核对/失败 */
  executedByCaller: boolean;
  operationId: string | null;
  state: DispatchClaimState | "aborted" | string;
  record: DispatchRecord | null;
  message: string;
}

export type ClaimInvokeFn = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  return String(err ?? "未知错误").replace(/^Error:\s*/, "").trim();
}

export async function executeClaimedWorkOrderDispatch(input: {
  projectRoot: string;
  turnAt: string;
  source: DispatchClaimSource;
  order: WorkOrder;
  runDispatch: () => Promise<DispatchResult>;
  invokeFn?: ClaimInvokeFn;
  nowIso?: () => string;
  timeoutMs?: number;
}): Promise<ClaimedDispatchExecutionResult> {
  const callInvoke: ClaimInvokeFn =
    input.invokeFn ?? ((cmd, args) => invoke(cmd, args));
  const nowIso = input.nowIso ?? (() => new Date().toISOString());

  const claimRes = await callInvoke<ClaimDispatchOutcomeDto>("assistant_claim_dispatch", {
    projectRoot: input.projectRoot,
    turnAt: input.turnAt,
    source: input.source,
  });

  const opId = claimRes.claim.operationId;
  if (!claimRes.acquired) {
    const existing = claimRes.claim;
    if (existing.state === "dispatched") {
      const note = existing.record?.note || "任务单已派出";
      return {
        ok: true,
        executedByCaller: false,
        operationId: opId,
        state: "dispatched",
        record: existing.record ?? null,
        message: `这张单已经派过了（操作号 ${opId}）：${note}`,
      };
    }
    if (existing.state === "claimed") {
      return {
        ok: true,
        executedByCaller: false,
        operationId: opId,
        state: "claimed",
        record: existing.record ?? null,
        message: `另一端正在启动这张任务单（操作号 ${opId}），不会重复派发`,
      };
    }
    const errDetail = existing.error || "上次派发回执未确认";
    return {
      ok: false,
      executedByCaller: false,
      operationId: opId,
      state: "pending_verify",
      record: existing.record ?? null,
      message: `上次派发状态待核对（操作号 ${opId}）：${errDetail}。请先核对任务或工作树是否已启动，不会自动重发。`,
    };
  }

  let dispatchResult: DispatchResult;
  try {
    if (input.timeoutMs && input.timeoutMs > 0) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        dispatchResult = await Promise.race([
          input.runDispatch(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(new Error("派发请求超时，执行回执未确认"));
            }, input.timeoutMs);
          }),
        ]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    } else {
      dispatchResult = await input.runDispatch();
    }
  } catch (err) {
    const errMsg = formatErrorMessage(err);
    if (isPreLaunchDispatchAbort(err)) {
      await callInvoke<DispatchClaimDto>("assistant_resolve_dispatch_claim", {
        projectRoot: input.projectRoot,
        turnAt: input.turnAt,
        operationId: opId,
        resolution: "abort_before_launch",
        record: null,
        error: errMsg,
      }).catch(() => null);
      return {
        ok: false,
        executedByCaller: false,
        operationId: opId,
        state: "aborted",
        record: null,
        message: errMsg,
      };
    }

    await callInvoke<DispatchClaimDto>("assistant_resolve_dispatch_claim", {
      projectRoot: input.projectRoot,
      turnAt: input.turnAt,
      operationId: opId,
      resolution: "pending_verify",
      record: null,
      error: errMsg,
    }).catch(() => null);
    return {
      ok: false,
      executedByCaller: false,
      operationId: opId,
      state: "pending_verify",
      record: null,
      message: `派发回执待核对（操作号 ${opId}）：${errMsg}。为防止重复启动计费运行，系统未自动重发，请先核对任务是否已启动。`,
    };
  }

  if (!dispatchResult || typeof dispatchResult.note !== "string" || !dispatchResult.mode) {
    const lostMsg = "启动后回执丢失或不完整";
    await callInvoke<DispatchClaimDto>("assistant_resolve_dispatch_claim", {
      projectRoot: input.projectRoot,
      turnAt: input.turnAt,
      operationId: opId,
      resolution: "pending_verify",
      record: null,
      error: lostMsg,
    }).catch(() => null);
    return {
      ok: false,
      executedByCaller: false,
      operationId: opId,
      state: "pending_verify",
      record: null,
      message: `派发回执待核对（操作号 ${opId}）：${lostMsg}，未自动重发，请核对任务是否已启动。`,
    };
  }

  const record: DispatchRecord = {
    at: nowIso(),
    target: input.order.target,
    step: input.order.step,
    title: input.order.title,
    mode: dispatchResult.mode,
    mailId: dispatchResult.mailId ?? null,
    taskId: dispatchResult.taskId ?? null,
    worktreePath: dispatchResult.worktreePath ?? null,
    note: dispatchResult.note,
    baseAhead: dispatchResult.baseAhead ?? null,
  };

  try {
    const resolved = await callInvoke<DispatchClaimDto>("assistant_resolve_dispatch_claim", {
      projectRoot: input.projectRoot,
      turnAt: input.turnAt,
      operationId: opId,
      resolution: "dispatched",
      record,
      error: null,
    });
    if (resolved.state === "pending_verify") {
      return {
        ok: false,
        executedByCaller: true,
        operationId: opId,
        state: "pending_verify",
        record,
        message: `任务已发出但记录写回待核对（操作号 ${opId}）：${resolved.error ?? "写回异常"}，不会自动重发。`,
      };
    }
    return {
      ok: true,
      executedByCaller: true,
      operationId: opId,
      state: "dispatched",
      record,
      message: `${dispatchResult.note}。做完了我会告诉你。`,
    };
  } catch (writeErr) {
    const writeMsg = formatErrorMessage(writeErr);
    await callInvoke<DispatchClaimDto>("assistant_resolve_dispatch_claim", {
      projectRoot: input.projectRoot,
      turnAt: input.turnAt,
      operationId: opId,
      resolution: "pending_verify",
      record,
      error: `派活记录写回失败：${writeMsg}`,
    }).catch(() => null);
    return {
      ok: false,
      executedByCaller: true,
      operationId: opId,
      state: "pending_verify",
      record,
      message: `任务已启动但记录写回失败（操作号 ${opId}：${writeMsg}），已锁定待核对，不会自动重发。`,
    };
  }
}
