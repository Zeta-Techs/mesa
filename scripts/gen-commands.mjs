#!/usr/bin/env node
// 从 src-tauri/src/lib.rs 的 tauri::generate_handler![...] 提取全部已注册命令名，
// 生成 src/generated/commands.gen.ts 供前端类型化 invokeCommand 与契约测试校验。
// 支持 `--check` 只读防漂移校验（不改磁盘文件）。

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const libRsPath = path.join(root, "src-tauri/src/lib.rs");
const outPath = path.join(root, "src/generated/commands.gen.ts");

const libRs = fs.readFileSync(libRsPath, "utf8");
const start = libRs.indexOf("generate_handler![");
if (start < 0) {
  console.error("src-tauri/src/lib.rs 中未找到 generate_handler![");
  process.exit(1);
}
const end = libRs.indexOf("])", start);
if (end < 0) {
  console.error("src-tauri/src/lib.rs 中 generate_handler![ 未闭合");
  process.exit(1);
}

const block = libRs
  .slice(start, end)
  .split("\n")
  .map((line) => line.replace(/\/\/.*$/, "").trim())
  .join("\n");

const commands = [
  ...new Set(
    [...block.matchAll(/([A-Za-z_][\w:]*)\s*,?\s*$/gm)]
      .map((m) => m[1].split("::").pop() ?? "")
      .filter((name) => /^[a-z][a-z0-9_]*$/.test(name)),
  ),
].sort();

if (commands.length === 0) {
  console.error("未能从 generate_handler! 提取出任何命令名");
  process.exit(1);
}

const rendered = [
  "// 本文件由 `scripts/gen-commands.mjs` 从 `src-tauri/src/lib.rs` 自动生成，请勿手改。",
  "// 刷新命令：`npm run gen:contracts`（或 `node scripts/gen-commands.mjs`）。",
  "",
  `export const MESA_REGISTERED_COMMAND_COUNT = ${commands.length} as const;`,
  "",
  "export type MesaCommandName =",
  ...commands.map((c, idx) => `  | "${c}"${idx === commands.length - 1 ? ";" : ""}`),
  "",
].join("\n");

if (process.argv.includes("--check")) {
  if (!fs.existsSync(outPath)) {
    console.error(`缺少 ${path.relative(root, outPath)}，请运行 npm run gen:contracts`);
    process.exit(1);
  }
  const actual = fs.readFileSync(outPath, "utf8").replace(/\r\n/g, "\n");
  if (actual !== rendered) {
    console.error(`${path.relative(root, outPath)} 与 src-tauri/src/lib.rs 已注册命令不一致，请运行 npm run gen:contracts`);
    process.exit(1);
  }
  process.exit(0);
}

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, rendered, "utf8");
console.log(`[gen-commands] ${path.relative(root, outPath)}（已注册 ${commands.length} 个命令）`);

if (process.argv.includes("--with-dto")) {
  const res = spawnSync(
    "cargo",
    ["test", "--manifest-path", path.join(root, "src-tauri/Cargo.toml"), "--lib", "ts_bindings"],
    {
      cwd: root,
      env: { ...process.env, MESA_WRITE_TS: "1" },
      stdio: "inherit",
    },
  );
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}
