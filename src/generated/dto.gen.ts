// 本文件由 `src-tauri/src/ts_bindings.rs` 经 ts-rs 自动生成，请勿手改。
// 刷新命令：`npm run gen:contracts`（或 `cd src-tauri && MESA_WRITE_TS=1 cargo test --lib ts_bindings`）。

export type ModelSwitchDto = { "kind": "direct", "command": string } | { "kind": "picker", "command": string };

export type EffortSpecDto = { levels: Array<string>, 
/**
 * 命令模板（含 {level} 占位），pty_write 写入
 */
command: string, };

export type DetectResult = { id: string, binaryPath: string | null, version: string | null, 
/**
 * 该 CLI 有进程级只读参数（注册表 readonly_args 非空）。
 * false = 「聊想法只读保护」对它只剩 prompt 里的软约束，agent 可以无视——
 * UI 据此如实标注，不让开关沉默降级（用户在头脑风暴时最依赖「它不会动我文件」这个假设）
 */
readonlySupported: boolean, 
/**
 * 能直接在启动参数里指定的原生权限档（ask 请求批准 / auto 帮我批准 / full 完全访问，注册表 permission_args）
 */
permissionModes: Array<string>, 
/**
 * 运行中模型切换命令形态（终端状态栏模型菜单；None = 无机制不显示）
 */
modelSwitch: ModelSwitchDto | null, 
/**
 * 运行中思考档调节（档位表 + 命令模板；None = 不显示「◈ 思考」控件）
 */
effort: EffortSpecDto | null, 
/**
 * TUI 的 Enter 需要 CSI-u 形式（kitty 键盘协议；kimi）——xterm 键盘层与状态栏写入改写
 */
submitCsiU: boolean, };

export type GitFileDto = { path: string, 
/**
 * "M" | "A" | "D" | "R" | "??" | "U"（冲突未合并）
 */
status: string, 
/**
 * 二进制文件为 None（numstat 显示 -\t-）
 */
additions: number | null, deletions: number | null, };

export type GitStatusDto = { isRepo: boolean, branch: string, ahead: number, behind: number, files: Array<GitFileDto>, totalAdd: number, totalDel: number, 
/**
 * 正在 merge（MERGE_HEAD 存在）：改动面板给取消合并出口
 */
merging: boolean, };

export type WorkspaceDiffDto = { inWorkspace: boolean, workspaceId: string, workspaceName: string, branch: string, worktreePath: string, baseBranch: string, mergeBase: string, files: Array<GitFileDto>, totalAdd: number, totalDel: number, 
/**
 * 定时/无头 Run 的隔离树没有科研 workspaces 行；仍允许只读进入评审。
 */
reviewOnly: boolean, };

export type HistoryEntryDto = { 
/**
 * 短 hash（技术层信息，前端小字 mono 展示）
 */
hash: string, 
/**
 * 提交时间（ISO 8601，%cI）
 */
time: string, author: string, 
/**
 * 提交信息首行
 */
message: string, 
/**
 * numstat 汇总：改动文件数与总增删行（merge commit 无 diff，恒为 0）
 */
files: number, additions: number, deletions: number, 
/**
 * 是否 merge commit（父提交 ≥ 2）
 */
merge: boolean, 
/**
 * 并入的分支名（从 "Merge branch 'X'" 类信息解析；解析不到为空串）
 */
mergedBranch: string, };

export type LogEntryDto = { ts: string, level: "info" | "warn" | "error" | (string & {}), source: string, message: string, };

export type PortInfoDto = { port: number, protocol: string, pid: number, process: string, 
/**
 * 进程工作目录（Windows 无轻量获取手段，恒为 None）
 */
cwd: string | null, 
/**
 * workspace | project | range | other
 */
ownerKind: "workspace" | "project" | "range" | "other", 
/**
 * 白话归属文案，前端直接展示
 */
ownerLabel: string, };

export type PromptDto = { id: string, 
/**
 * 可空：界面拿正文第一行顶上
 */
title: string, body: string, updatedAt: number, };

export type SessionSecretSummaryDto = { varName: string, maskedTail: string, createdAtMs: number, };

export type SessionSecretSetResultDto = { summary: SessionSecretSummaryDto, envFilePath: string, };

export type OfficialLoginSessionDto = { sessionId: string, agent: string, bindingId: string | null, method: string, 
/**
 * "running" | "succeeded" | "failed" | "cancelled" | "terminal_required"
 */
status: "running" | "succeeded" | "failed" | "cancelled" | "terminal_required", authUrl: string | null, deviceCode: string | null, exitCode: number | null, error: string | null, logLines: Array<string>, needsTerminal: boolean, };
