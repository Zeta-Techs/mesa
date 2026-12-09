import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MESA_REGISTERED_COMMAND_COUNT,
  type MesaCommandName,
} from "../src/generated/commands.gen.ts";
import type {
  DetectResult,
  GitStatusDto,
  LogEntryDto,
  PortInfoDto,
  PromptDto,
  SessionSecretSummaryDto,
} from "../src/generated/dto.gen.ts";
import { invokeCommand } from "../src/ipc.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("commands.gen.ts 与 src-tauri/src/lib.rs generate_handler! 保持零漂移", () => {
  execFileSync(process.execPath, [path.join(root, "scripts/gen-commands.mjs"), "--check"], {
    cwd: root,
    stdio: "pipe",
  });
  const libRs = readFileSync(path.join(root, "src-tauri/src/lib.rs"), "utf8");
  assert.ok(libRs.includes("generate_handler!["), "lib.rs 应包含 generate_handler!");
  assert.ok(MESA_REGISTERED_COMMAND_COUNT > 700, "注册命令数应大于 700");
  const sampleCmd: MesaCommandName = "list_prompts";
  assert.equal(typeof invokeCommand, "function");
  assert.equal(sampleCmd, "list_prompts");
});

test("ts-rs 生成的 dto.gen.ts 包含核心共享契约类型且字段形态正确", () => {
  const dtoText = readFileSync(path.join(root, "src/generated/dto.gen.ts"), "utf8");
  for (const name of [
    "ModelSwitchDto",
    "EffortSpecDto",
    "DetectResult",
    "GitFileDto",
    "GitStatusDto",
    "WorkspaceDiffDto",
    "HistoryEntryDto",
    "LogEntryDto",
    "PortInfoDto",
    "PromptDto",
    "SessionSecretSummaryDto",
    "SessionSecretSetResultDto",
    "OfficialLoginSessionDto",
  ]) {
    assert.match(dtoText, new RegExp(`export type ${name}\\b`), `dto.gen.ts 缺少 ${name}`);
  }
  assert.ok(!dtoText.includes("bigint"), "dto.gen.ts 整数应映射为 JSON number 而非 bigint");

  const sampleCheck: [
    DetectResult | null,
    GitStatusDto | null,
    LogEntryDto | null,
    PortInfoDto | null,
    PromptDto | null,
    SessionSecretSummaryDto | null,
  ] = [null, null, null, null, null, null];
  assert.equal(sampleCheck.length, 6);
});
