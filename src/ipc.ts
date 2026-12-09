import { invoke, type InvokeArgs } from "@tauri-apps/api/core";
import type { MesaCommandName } from "./generated/commands.gen";

/**
 * 类型安全的 Tauri 命令调用封装：命令名受 `src/generated/commands.gen.ts`
 * （从 `src-tauri/src/lib.rs` `generate_handler!` 自动提取）约束，拼错命令名在编译期直接报错。
 */
export function invokeCommand<R = unknown>(
  cmd: MesaCommandName,
  args?: InvokeArgs,
): Promise<R> {
  return invoke<R>(cmd, args);
}
