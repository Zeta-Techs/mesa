//! 聊天层结构化旁路（docs/design-chat-structured-channels.md）：CLI 的 TUI 照常跑在 PTY 里、终端仍是事实来源，
//! 这里只把 CLI 自己吐的结构化事件接进来，统一成一份「这一轮在哪一步」给聊天层。
//!
//! 逐家用各自官方提供、且不写用户配置的旁路（2026-10-20 本机逐家核实，scripts/e2e-model-routing/channel-probe.py）：
//! - Claude Code / CodeBuddy：`--settings` 带 hooks（hooks.rs launch_hooks_value），hook 进程继承 CCODE_TAB_ID，
//!   事件进各家状态日志，这里按标签号过滤
//! - Qwen：Dual Output（`--json-file` 事件流 + `--input-file` 反向命令，审批可从这边答）
//! - OpenCode：TUI 自带的本机服务（`--port` + OPENCODE_SERVER_PASSWORD），订阅 /event，审批走 /permission/<id>/reply
//! - Codex：私有 app-server（本机 WebSocket + 能力令牌），TUI 以 `--remote` 连上去，这里作为第二个客户端加入同一线程
//! - 其余开了全局 hooks 开关的家：同 Claude，按标签号读状态日志
//!
//! 任一旁路起不来就照旧启动、不接旁路，聊天层退回读会话文件 + 读屏（不减功能）。hook 一律不阻塞、不替用户回答；
//! 审批只在用户点了按钮后经 CLI 官方的回复通道送回，终端里先答也一样生效（哪边先答算哪边）。

use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

/// 原生模式的 ACP 客户端（Kimi 起）：没有 TUI，聊天层经桥直接说 ACP
mod acp;
/// 原生模式的 Claude Code（`claude -p` 双向 stream-json，只对 API 密钥 / 中转网关连接）
mod claude_native;
pub(crate) use acp::prepare as prepare_native;
pub(crate) use acp::supported as acp_native_supported;
pub(crate) use claude_native::prepare as prepare_claude_native;

/// 本机实测过的旁路起点版本（低于它或查不到版本就不接，照旧启动）
const QWEN_DUAL_MIN: (u32, u32, u32) = (0, 25, 2);
const OPENCODE_PORT_MIN: (u32, u32, u32) = (1, 19, 3);
const CODEX_REMOTE_MIN: (u32, u32, u32) = (0, 163, 0);
const CODEBUDDY_SETTINGS_MIN: (u32, u32, u32) = (2, 169, 0);
/// OSC 7501 程序状态（program_status.rs）：开始支持的版本（Orca 实测表，2026-10-17）；本机 2026-10-22 实测
/// Claude Code 2.1.306、Grok 1.0.67 都会报。只在这家没有别的旁路时用它
const PROGRAM_STATUS_MIN: &[(&str, (u32, u32, u32))] = &[
    ("claude-code", (2, 1, 295)),
    ("grok", (1, 0, 60)),
    ("kimi", (2, 4, 0)),
    ("agy", (1, 5, 8)),
];
/// CLI 自己报的一句现状（程序状态 msg）上限
const STATUS_LINE_CAP: usize = 240;
/// 这一轮实时文字最多留多少字节（全流式通道统一 96 KB，避免长代码/科研长表格预览截头）
const LIVE_TEXT_CAP: usize = 96_000;
/// 快照里最多携带多少条当前并行在跑的工具活动
const ACTIVITIES_CAP: usize = 8;
/// 原生活跃回合实时工具时间线最多保留多少条
const LIVE_TOOLS_CAP: usize = 40;
/// 单条实时工具输出尾段最多保留多少字节
const LIVE_TOOL_OUTPUT_CAP: usize = 4096;
/// 单条实时工具差异旧/新正文各最多保留多少字节
const LIVE_TOOL_DIFF_CAP: usize = 8192;
/// 一段思考摘要最多留多少字节（聊天层只取开头一句当状态）
const THINKING_CAP: usize = 2_000;
/// 原生模式思考原文留多少字节（只给正文出来前的预览用，正文以会话文件为准）
const THINKING_LIVE_CAP: usize = 16_000;
/// 正在跑的工具的参数里，单个字符串最多留多少字符（认得出命令 / 文件就够，差异正文不要）
const ACTIVITY_STR_CAP: usize = 1_200;
/// 审批卡里命令 / 差异 / 参数的长度上限
const PREVIEW_CAP: usize = 6_000;
/// 方案卡里方案原文的长度上限（Claude 计划模式的方案常有几屏，卡上整篇照 Markdown 排）
const PLAN_CAP: usize = 40_000;
/// 往前端推快照的最短间隔（实时文字一字一个事件，合并着推）
const EMIT_INTERVAL: Duration = Duration::from_millis(150);
/// 回合收尾后多久内到的文字 / 思考增量算晚到的尾巴（毫秒）
const STRAGGLER_MS: i64 = 1000;
/// Codex app-server 起来的等待上限（实测 0.1 秒左右）
const CODEX_READY_TIMEOUT: Duration = Duration::from_secs(4);
/// OpenCode 2.x 私有服务报就绪（stdout 首行 {"url"}）的时限；2.2.5 本机冷启动约 0.2 秒
const OPENCODE2_READY_TIMEOUT: Duration = Duration::from_secs(10);

// ===== 快照（前端读的形状） =====

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TurnDto {
    /// 第几轮（这个标签起算）
    pub seq: u32,
    /// running | awaiting_approval | completed | failed | cancelled
    pub status: &'static str,
    pub stop_reason: Option<String>,
    pub error: Option<String>,
    /// 毫秒时间戳
    pub started_at: i64,
    pub ended_at: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalChoiceDto {
    /// 送回 `chat_channel_reply` 的精确选项标识（如 `codex:0`、`codex:1`）
    pub id: String,
    /// 按钮文案（已脱敏、剥掉外层 shell 包装）
    pub label: String,
    /// 语义分档："allow" | "allow_always" | "deny"
    pub kind: &'static str,
    /// 是否会持久化写入 CLI 规则文件（区分普通拒绝与「始终禁止访问某域名」等持久化选项）
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub persistent: bool,
    /// 悬停范围说明
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// 点击锁定后的回执文案
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub receipt: Option<String>,
    /// 是否默认主按钮
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub primary: bool,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalDto {
    /// 旁路的请求 id（能从聊天层回复的才有）
    pub request_id: Option<String>,
    /// true = 可经 CLI 官方通道从聊天层答（Qwen / OpenCode / Codex）；false = 只能在终端菜单里答
    pub replyable: bool,
    pub tool_name: Option<String>,
    /// execute | edit | read | fetch | other（ACP ToolKind 的子集）
    pub kind: &'static str,
    pub command: Option<String>,
    pub path: Option<String>,
    pub old_text: Option<String>,
    pub new_text: Option<String>,
    /// 统一差异（Codex 的 fileChange 直接给差异）
    pub diff: Option<String>,
    pub detail: Option<String>,
    /// 这家支持「本次会话都允许」时给出的文案
    pub always_label: Option<String>,
    /// 结构化审批选项（Codex 命令前缀 / 网络规则等）：非空时前端按它直接渲染并按精确 id 回传
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub choices: Vec<ApprovalChoiceDto>,
    /// Claude 计划模式出完方案、问要不要开工（ExitPlanMode）时的方案原文（Markdown）
    pub plan: Option<String>,
    /// 原生模式 Claude 的提问表单（AskUserQuestion 的 questions 原样）：聊天层照它画表单、答案经通道回
    pub questions: Option<Value>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NoticeDto {
    pub seq: u32,
    pub text: String,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NativeFallbackDto {
    /// auth（未登录，引去终端登录）| compat（原生协议握手/启动失败，自动改用兼容模式重开）
    pub kind: &'static str,
    /// 脱敏后的人话原因
    pub reason: String,
}

/// 原生运行时在当前会话里通告的模型 / 思考档与原地热切能力（ACP configOptions/models、Claude system:init）
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NativeConfigDto {
    /// 当前会话正在用的模型（过滤占位符如 __kimi_env_model__）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// 当前会话列出、允许经协议原地热切的模型 id 列表（空 = CLI 未限制白名单，如 Claude set_model）
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<String>,
    /// 是否支持经协议会话内原地热切模型（不重启进程）
    pub can_set_model: bool,
    /// 当前思考档原值（ACP thinking / thought_level / reasoning_effort）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// 当前会话列出、允许经协议原地热切的思考档原值列表
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub effort_options: Vec<String>,
    /// 是否支持经协议会话内原地热切思考档（不重启进程）
    pub can_set_effort: bool,
}

/// 原生协议上报的动态斜杠命令（ACP available_commands_update / Claude init）
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChannelCommandDto {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_hint: Option<String>,
}

/// 原生协议实时计划条目（ACP plan / plan_update）
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChannelPlanEntryDto {
    pub text: String,
    /// pending | in_progress | completed
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<String>,
}

/// 原生协议实时上下文用量（ACP usage_update）
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChannelUsageDto {
    pub used: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
}

/// 实时工具流里的结构化文件差异（ACP tool_call_update content[].type == "diff"）
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LiveToolDiffDto {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_text: Option<String>,
}

/// 原生活跃回合的实时工具调用时间线条目（含流式输出尾段、文件 diff 与子 Agent 归属）
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LiveToolDto {
    pub call_id: String,
    /// 子 Agent 所属父工具 id 或子会话 id（None = 主会话工具）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    pub name: String,
    /// 参数 JSON（截断脱敏，同 ActivityDto.input）
    pub input: String,
    /// running | completed | failed | cancelled
    pub status: String,
    /// 工具实时输出 / 结果尾段（出站脱敏，最多保留最近 4096 字节）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tail: Option<String>,
    /// ACP 协议附带的文件差异
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff: Option<LiveToolDiffDto>,
    pub started_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChannelSnapshot {
    pub tab_id: String,
    pub agent: String,
    /// hooks | qwen | opencode | codex | program-status | acp | claude-native
    pub kind: &'static str,
    /// 这个进程里起过几个后台任务（工具参数 run_in_background = true 的命令 / 子 Agent，以及 Claude 的 Monitor）：
    /// 原生模式要停下进程按会话接回时，确认框据此说清会停掉什么（看不到工具参数的旁路恒为 0）
    pub background_started: u32,
    /// 这条旁路能不能替聊天层发话（原生模式：Codex turn/start、Qwen submit、OpenCode 1.x prompt_async、ACP、Claude -p）；
    /// 能不能停另看 kind（Qwen 的命令文件没有停止）
    pub can_send: bool,
    /// 网络旁路的连接状态；文件 / hooks 旁路为 None。断开后本次运行回退到会话文件与读屏。
    pub connection: Option<&'static str>,
    pub session_id: Option<String>,
    /// 会话文件路径（Claude / CodeBuddy / Codex 直接告诉；Qwen / OpenCode 只给 id）
    pub transcript_path: Option<String>,
    /// 会话换过几次（/clear、恢复别的会话）：前端按它判断要不要改盯新文件
    pub session_seq: u32,
    /// startup | resume | clear | compact（Claude SessionStart 的 source）
    pub session_source: Option<String>,
    pub turn: Option<TurnDto>,
    pub approval: Option<ApprovalDto>,
    /// 这一轮旁路送来的实时文字（预览用；Claude 这类只有 hooks 的家没有）
    pub live_text: Option<String>,
    pub notice: Option<NoticeDto>,
    /// 原生模式启动阶段失败时通知前端自动回落（兼容重开或引去登录）
    pub fallback: Option<NativeFallbackDto>,
    /// 原生运行时在当前会话里通告的模型 / 思考档与可热切能力（ACP / Claude 原生）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_config: Option<NativeConfigDto>,
    /// 原生协议实时通告的斜杠命令清单（ACP available_commands_update / Claude init）
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub commands: Vec<ChannelCommandDto>,
    /// 原生协议当前回合实时计划（ACP plan / plan_update）
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub plan: Vec<ChannelPlanEntryDto>,
    /// 原生协议实时上下文用量（ACP usage_update）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<ChannelUsageDto>,
    /// 当前活跃回合的实时工具调用时间线（含流式输出尾段、diff 与子 Agent 进展）
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub live_tools: Vec<LiveToolDto>,
    /// 正在跑的工具（最近开始、还没结束的那个）：聊天层「现在在做什么」用，比会话文件早到
    pub activity: Option<ActivityDto>,
    /// 当前并行在跑的全部工具（按开始先后，最多保留 ACTIVITIES_CAP 条）：并发调多个工具时前端状态行可标出「等 N 项」
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub activities: Vec<ActivityDto>,
    /// 这一段思考的摘要（Codex 推理摘要、Qwen / OpenCode 的思考增量）；工具开始或正文开始写就清掉
    pub thinking: Option<String>,
    /// 这一段思考的实时原文（ACP / Claude 原生 / Codex / Qwen / OpenCode，留最近 THINKING_LIVE_CAP 字节）：
    /// 正文出来前照原样流式显示在回复预览位置，清掉的时机同 thinking
    pub thinking_live: Option<String>,
    /// CLI 自己报的一句现状（程序状态旁路的 msg，如 Grok「Connection failed | Retrying (1/15)」）；回合开始 / 结束清掉
    pub status_line: Option<String>,
    pub retry: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ActivityDto {
    /// CLI 自己的工具名（前端 tool-activity.ts 按名字归类成「运行 / 读取 / 编辑 …」）
    pub name: String,
    /// 参数 JSON：长字符串截断、逐个脱敏，只够认出在做什么（见 slim_value）
    pub input: String,
    /// 毫秒时间戳
    pub started_at: i64,
}

// ===== 事件 =====

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum ChannelEvent {
    Connected,
    Disconnected,
    Retrying(String),
    ErrorDetail(String),
    Session {
        id: String,
        path: Option<String>,
        source: Option<String>,
    },
    TurnStart,
    ToolStart {
        call_id: Option<String>,
        name: String,
        input: Value,
    },
    ApprovalAsked {
        request_id: Option<String>,
        call_id: Option<String>,
        name: Option<String>,
        input: Value,
        replyable: bool,
        detail: Option<String>,
    },
    /// 为某条审批附带结构化选项（Codex 命令前缀 / 网络白黑名单等），紧随 ApprovalAsked 投递
    ApprovalChoices {
        request_id: String,
        choices: Vec<ApprovalChoiceDto>,
    },
    /// 为某条提问审批附带结构化题目表（Codex requestUserInput 等），紧随 ApprovalAsked 投递
    ApprovalQuestions {
        request_id: String,
        questions: Value,
    },
    ApprovalResolved {
        request_id: Option<String>,
    },
    ToolEnd {
        call_id: Option<String>,
    },
    TextDelta(String),
    /// 新的一段回复开始（工具调用把正文隔开了）
    TextBreak,
    /// 思考摘要的增量（Codex 推理摘要 / Qwen、OpenCode 思考）
    ThinkingDelta(String),
    /// 新的一段思考开始（如工具调用后的新 reasoning 条目）：前一段摘要与实时原文都清空
    ThinkingBreak,
    /// 同一推理条目内新增一段摘要（Codex `summaryPartAdded`）：单行摘要切到新段标题，实时思考原文以空行续接不抹掉前段
    ThinkingPartBreak,
    /// CLI 自己报的一句现状（None = 清掉）
    StatusLine(Option<String>),
    TurnEnd {
        reason: Option<String>,
    },
    Notice(String),
    NativeFallback {
        kind: &'static str,
        reason: String,
    },
    NativeConfig(NativeConfigDto),
    Commands(Vec<ChannelCommandDto>),
    Plan(Vec<ChannelPlanEntryDto>),
    Usage(ChannelUsageDto),
    /// 活跃回合工具的实时进展补丁（流式 stdout 尾段、ACP diff、失败/取消状态与子 Agent 进展）
    LiveToolPatch {
        call_id: String,
        parent_id: Option<String>,
        name: Option<String>,
        input: Option<Value>,
        status: Option<&'static str>,
        output_delta: Option<String>,
        diff: Option<LiveToolDiffDto>,
    },
}

// ===== 回合状态机（纯逻辑） =====

#[derive(Debug, Default)]
pub(crate) struct Tracker {
    pub(crate) snap: ChannelSnapshot,
    /// 工具 id → (名字, 参数)：审批事件不带参数时（Claude 的 Notification、Codex 的 fileChange）从这里补
    tools: HashMap<String, (String, Value)>,
    last_tool: Option<(Option<String>, String, Value)>,
    /// 正文被工具隔开了，下一段文字前空一行
    pending_break: bool,
    /// 审批属于哪个工具调用（工具结束 = 已答）
    approval_call: Option<String>,
    /// hooks 在后台跑（Windows 的 Claude Code，hooks::launch_hooks_async）：每个 hook 起一个 PowerShell、
    /// 约一秒才写进日志，先触发的不一定先到——「等批准」可能比它那个工具的 PreToolUse 先到、
    /// 上一个工具的 PostToolUse 可能比「等批准」后到。打开后：审批不拿已经结束的上一个工具充数，
    /// 随后到的工具补上审批内容，与审批对不上的工具结束不撤卡。只在这种模式下生效，其余家照旧。
    async_hooks: bool,
    /// 已经结束的工具 id（async_hooks 时用；每轮清空）
    ended: std::collections::HashSet<String>,
    /// 审批卡内容来自哪个工具（名字 + 参数；async_hooks 时按它对账）
    approval_src: Option<(String, Value)>,
    /// 排在当前这张后面的审批（带请求 id 的旁路才有：同一回复里并行的几个工具各要一次批准，
    /// CLI 逐个问；后到的不能顶掉还没答的那张）。(内容, 所属工具 id)
    queued: Vec<(ApprovalDto, Option<String>)>,
    /// 正在跑的工具（按开始先后；并行时有几个）：snap.activity 取最后一个
    running: Vec<(Option<String>, ActivityDto)>,
    /// 这一轮已经结束的工具 id：后台 hook 的结束可能比开始先到，晚到的开始不再算在跑
    finished: std::collections::HashSet<String>,
    /// hooks 家的 Claude 在一轮进行中又来一句（排队）：UserPromptSubmit 在排进队时就发，等它真被处理时不再发——
    /// 它要么插进这一轮（下一步工具调用时），要么这一轮说完后当新一轮处理。后一种紧跟着上一轮的 Stop 开始，
    /// 原先 Stop 把回合收掉，新的一轮一直没人点亮，聊天层停着、终端在跑（2026-11-09 用户实测，2.1.311 hooks 日志实证）。
    /// 所以之后的第一个收尾不认，交给会话文件核对（chat_channel_settle_from_transcript：队里还有没取出的不算收尾）
    prompt_queued: bool,
    /// 这家这条审批支持「本会话都允许」时卡上的说法（ACP 的 allow_always 选项；按请求 id 记）
    pub(crate) always_labels: HashMap<String, String>,
    /// 结构化审批选项表（Codex 等，按请求 id 记）
    approval_choices: HashMap<String, Vec<ApprovalChoiceDto>>,
    /// 原生模式 Claude 的提问表单：请求 id → questions（ApprovalDto.questions）
    pub(crate) native_questions: HashMap<String, Value>,
    /// 数过的后台任务调用 id（snap.background_started 不重复数）
    background_ids: std::collections::HashSet<String>,
    /// 同一思考条目内分段标记（Codex summaryPartAdded）：下一段 ThinkingDelta 进来前在 thinking_live 里插空行
    pending_thinking_break: bool,
}

fn is_open(turn: &Option<TurnDto>) -> bool {
    turn.as_ref()
        .is_some_and(|t| matches!(t.status, "running" | "awaiting_approval"))
}

impl Tracker {
    pub(crate) fn new(tab_id: &str, agent: &str, kind: &'static str) -> Self {
        Self {
            snap: ChannelSnapshot {
                tab_id: tab_id.to_string(),
                agent: agent.to_string(),
                kind,
                connection: matches!(kind, "codex" | "opencode").then_some("connecting"),
                ..Default::default()
            },
            ..Default::default()
        }
    }

    fn start_turn(&mut self, now: i64) {
        let seq = self.snap.turn.as_ref().map(|t| t.seq).unwrap_or(0) + 1;
        self.snap.turn = Some(TurnDto {
            seq,
            status: "running",
            stop_reason: None,
            error: None,
            started_at: now,
            ended_at: None,
        });
        self.snap.live_text = None;
        self.snap.plan.clear();
        self.snap.live_tools.clear();
        self.snap.approval = None;
        self.approval_call = None;
        self.approval_choices.clear();
        self.queued.clear();
        self.pending_break = false;
        self.ended.clear();
        self.running.clear();
        self.finished.clear();
        self.snap.activity = None;
        self.snap.activities.clear();
        self.snap.thinking = None;
        self.snap.thinking_live = None;
        self.pending_thinking_break = false;
        self.snap.status_line = None;
        self.snap.retry = None;
        self.snap.fallback = None;
        self.prompt_queued = false;
    }

    /// 带请求 id 的审批（Codex / Qwen / OpenCode）：撤卡只认「已处理」事件、它自己那个工具结束、这一轮结束
    fn approval_has_id(&self) -> bool {
        self.snap.approval.as_ref().is_some_and(|a| a.request_id.is_some())
    }

    /// 当前这张答完：换上排着的下一张，没有就回到「在跑」
    fn next_approval(&mut self) {
        if self.queued.is_empty() {
            self.snap.approval = None;
            self.approval_call = None;
            self.set_status("running");
        } else {
            let (dto, call) = self.queued.remove(0);
            self.snap.approval = Some(dto);
            self.approval_call = call;
        }
    }

    fn ensure_running(&mut self, now: i64) {
        if !is_open(&self.snap.turn) {
            self.start_turn(now);
        }
    }

    /// 回合刚收尾（1 秒内）才到的文字 / 思考增量是晚到的尾巴：不能拿它重开一轮——重开的这一轮没有人再收尾，转圈不灭。
    /// 真正的新一轮都有自己的开始事件（TurnStart / 提问）
    fn straggler(&self, now: i64) -> bool {
        self.snap
            .turn
            .as_ref()
            .and_then(|t| t.ended_at)
            .is_some_and(|ended| (0..STRAGGLER_MS).contains(&(now - ended)))
    }

    fn set_status(&mut self, status: &'static str) {
        if let Some(t) = self.snap.turn.as_mut() {
            if t.ended_at.is_none() {
                t.status = status;
            }
        }
    }

    fn clear_approval(&mut self) {
        self.snap.approval = None;
        self.approval_call = None;
        self.approval_src = None;
        self.set_status("running");
    }

    /// 后台 hook（async_hooks）下的工具 / 审批事件：先后不可信，只按身份对账。
    /// - 审批卡内容只认带内容的事件（PermissionRequest 的工具名 + 参数），或随后到的工具；不拿「上一个工具」充数
    /// - 审批与工具按 id（工具开始时）或「工具名 + 参数相同」对上；对上之前，别的工具开始 / 结束都不撤卡
    /// - 对上的那个工具结束（不管开始事件到没到过）= 答完
    fn apply_async_tool(&mut self, ev: ChannelEvent, now: i64) {
        // 当前审批卡的内容来自哪个工具（名字 + 参数）；没有卡、或卡上只有一句提示时为 None
        let src = self.snap.approval.as_ref().and(self.approval_src.clone());
        let same = |name: &str, input: &Value| {
            src.as_ref().is_some_and(|(n, i)| n == name && i == input)
        };
        match ev {
            ChannelEvent::ToolStart {
                call_id,
                name,
                input,
            } => {
                self.ensure_running(now);
                let finished = call_id.as_ref().is_some_and(|id| self.ended.contains(id));
                let unbound = self.approval_call.is_none();
                if let (Some(id), Some(a), true) = (&call_id, self.snap.approval.clone(), unbound) {
                    if src.is_none() && !finished {
                        // 只有「等批准」提示、还没内容：就是这个工具
                        let mut dto = approval_from_tool(&name, &input);
                        dto.request_id = a.request_id;
                        dto.replyable = a.replyable;
                        dto.detail = dto.detail.or(a.detail);
                        self.snap.approval = Some(dto);
                        self.approval_src = Some((name.clone(), input.clone()));
                        self.approval_call = Some(id.clone());
                    } else if same(&name, &input) {
                        if finished {
                            // 它的结束事件早到过：已经答完
                            self.clear_approval();
                        } else {
                            self.approval_call = Some(id.clone());
                        }
                    }
                }
                if let Some(id) = &call_id {
                    self.tools.insert(id.clone(), (name.clone(), input.clone()));
                }
                if !finished {
                    self.last_tool = Some((call_id, name, input));
                }
                self.pending_break = true;
            }
            ChannelEvent::ApprovalAsked {
                request_id,
                call_id,
                name,
                input,
                replyable,
                detail,
            } => {
                self.ensure_running(now);
                let detail = detail.map(|d| crate::sessions::redact_sensitive_text(&d));
                match name {
                    Some(name) if !input.is_null() => {
                        let mut dto = approval_from_tool(&name, &input);
                        dto.request_id = request_id;
                        dto.replyable = replyable && dto.request_id.is_some();
                        dto.detail = dto.detail.or(detail);
                        // 对上已经报到、还没结束的同一个工具
                        let bound = call_id.or_else(|| {
                            self.tools
                                .iter()
                                .find(|(id, (n, i))| !self.ended.contains(*id) && *n == name && *i == input)
                                .map(|(id, _)| id.clone())
                        });
                        self.snap.approval = Some(dto);
                        self.approval_src = Some((name, input));
                        self.approval_call = bound;
                    }
                    _ => {
                        // 只有「需要你批准」一句话：已经有卡就不动内容，没有就先出一张只带这句话的
                        if self.snap.approval.is_none() {
                            let mut dto = approval_from_tool("", &Value::Null);
                            dto.request_id = request_id;
                            dto.replyable = replyable && dto.request_id.is_some();
                            dto.detail = detail;
                            self.snap.approval = Some(dto);
                            self.approval_src = None;
                            self.approval_call = call_id;
                        }
                    }
                }
                self.set_status("awaiting_approval");
            }
            ChannelEvent::ToolEnd { call_id } => {
                let Some(id) = call_id else { return };
                self.ended.insert(id.clone());
                let answered = match &self.approval_call {
                    Some(bound) => *bound == id,
                    // 还没对上：内容相同的那个工具结束了也算答完
                    None => self.tools.get(&id).is_some_and(|(n, i)| same(n, i)),
                };
                if self.snap.approval.is_some() && answered {
                    self.clear_approval();
                }
            }
            _ => {}
        }
    }

    /// 应用一个事件；返回快照是否变了
    pub(crate) fn apply(&mut self, ev: ChannelEvent, now: i64) -> bool {
        let before = self.snap.clone();
        let tracked = ev.clone();
        if self.async_hooks
            && matches!(
                ev,
                ChannelEvent::ToolStart { .. } | ChannelEvent::ApprovalAsked { .. } | ChannelEvent::ToolEnd { .. }
            )
        {
            self.apply_async_tool(ev, now);
        } else {
            self.apply_event(ev, now);
        }
        self.track_activity(&tracked, now);
        self.track_live_tool(&tracked, now);
        self.snap != before
    }

    /// 活跃回合实时工具时间线（ACP / Claude 原生 / Codex / Qwen / OpenCode）：
    /// 记录工具顺序、状态、流式输出尾段、ACP 结构化 diff 与子 Agent 归属；新回合 / 换会话 / 断连清空
    fn track_live_tool(&mut self, ev: &ChannelEvent, now: i64) {
        if !matches!(self.snap.kind, "acp" | "claude-native" | "codex" | "opencode" | "qwen") {
            return;
        }
        match ev {
            ChannelEvent::ToolStart { call_id, name, input } => {
                let Some(id) = call_id.as_ref().filter(|s| !s.is_empty()) else { return };
                let slim = slim_input(input);
                if let Some(existing) = self.snap.live_tools.iter_mut().find(|t| t.call_id == *id) {
                    if name != "tool" && !name.trim().is_empty() {
                        existing.name = name.clone();
                    }
                    if !input.is_null() {
                        existing.input = slim;
                    }
                } else {
                    self.snap.live_tools.push(LiveToolDto {
                        call_id: id.clone(),
                        parent_id: None,
                        name: name.clone(),
                        input: slim,
                        status: "running".into(),
                        output_tail: None,
                        diff: None,
                        started_at: now,
                        ended_at: None,
                    });
                    if self.snap.live_tools.len() > LIVE_TOOLS_CAP {
                        let drop_n = self.snap.live_tools.len() - LIVE_TOOLS_CAP;
                        self.snap.live_tools.drain(..drop_n);
                    }
                }
            }
            ChannelEvent::ToolEnd { call_id } => {
                let Some(id) = call_id.as_ref() else { return };
                if let Some(existing) = self.snap.live_tools.iter_mut().find(|t| t.call_id == *id) {
                    if existing.status == "running" {
                        existing.status = "completed".into();
                    }
                    if existing.ended_at.is_none() {
                        existing.ended_at = Some(now);
                    }
                }
            }
            ChannelEvent::LiveToolPatch {
                call_id,
                parent_id,
                name,
                input,
                status,
                output_delta,
                diff,
            } => {
                if call_id.is_empty() {
                    return;
                }
                let idx = match self.snap.live_tools.iter().position(|t| t.call_id == *call_id) {
                    Some(i) => i,
                    None => {
                        self.snap.live_tools.push(LiveToolDto {
                            call_id: call_id.clone(),
                            parent_id: parent_id.clone(),
                            name: name.clone().unwrap_or_else(|| "tool".into()),
                            input: input.as_ref().map(slim_input).unwrap_or_else(|| "null".into()),
                            status: status.unwrap_or("running").into(),
                            output_tail: None,
                            diff: None,
                            started_at: now,
                            ended_at: None,
                        });
                        if self.snap.live_tools.len() > LIVE_TOOLS_CAP {
                            let drop_n = self.snap.live_tools.len() - LIVE_TOOLS_CAP;
                            self.snap.live_tools.drain(..drop_n);
                        }
                        self.snap.live_tools.len() - 1
                    }
                };
                let entry = &mut self.snap.live_tools[idx];
                if entry.parent_id.is_none() && parent_id.is_some() {
                    entry.parent_id = parent_id.clone();
                }
                if let Some(n) = name.as_deref().filter(|s| !s.trim().is_empty() && *s != "tool") {
                    entry.name = n.to_string();
                }
                if let Some(v) = input.as_ref().filter(|v| !v.is_null()) {
                    entry.input = slim_input(v);
                }
                if let Some(st) = status {
                    entry.status = (*st).into();
                    if matches!(*st, "completed" | "failed" | "cancelled") && entry.ended_at.is_none() {
                        entry.ended_at = Some(now);
                    }
                }
                if let Some(delta) = output_delta.as_deref().filter(|s| !s.is_empty()) {
                    let clean = crate::sessions::redact_sensitive_text(delta);
                    let tail = entry.output_tail.get_or_insert_with(String::new);
                    if !tail.is_empty() && !tail.ends_with('\n') && !clean.starts_with('\n') {
                        tail.push('\n');
                    }
                    tail.push_str(&clean);
                    if tail.len() > LIVE_TOOL_OUTPUT_CAP {
                        let cut = tail.len() - LIVE_TOOL_OUTPUT_CAP;
                        let start = (cut..tail.len()).find(|i| tail.is_char_boundary(*i)).unwrap_or(tail.len());
                        tail.drain(..start);
                    }
                }
                if let Some(d) = diff {
                    let cap_str = |s: &str| {
                        let r = crate::sessions::redact_sensitive_text(s);
                        if r.len() <= LIVE_TOOL_DIFF_CAP {
                            r
                        } else {
                            let mut end = LIVE_TOOL_DIFF_CAP;
                            while end > 0 && !r.is_char_boundary(end) {
                                end -= 1;
                            }
                            r[..end].to_string()
                        }
                    };
                    entry.diff = Some(LiveToolDiffDto {
                        path: d.path.clone(),
                        old_text: d.old_text.as_deref().map(cap_str),
                        new_text: d.new_text.as_deref().map(cap_str),
                    });
                }
            }
            _ => {}
        }
    }

    /// 「现在在做什么」：正在跑的工具与这一段思考摘要（回合状态与审批之外的另一条线，放在事件处理之后算——
    /// 回合开始会清空它们，开始事件要先开回合再登记）
    fn track_activity(&mut self, ev: &ChannelEvent, now: i64) {
        match ev {
            ChannelEvent::ToolStart { call_id, name, input } => {
                let background = input.get("run_in_background").and_then(Value::as_bool) == Some(true) || name == "Monitor";
                // 同一个调用会再报（OpenCode 先 pending 后 running）：按调用 id 只数一次
                if background && call_id.as_ref().is_none_or(|id| self.background_ids.insert(id.clone())) {
                    self.snap.background_started += 1;
                }
                if call_id.as_ref().is_some_and(|id| self.finished.contains(id)) {
                    return;
                }
                let empty = input.is_null();
                let input = slim_input(input);
                // 同一个调用再报一次（OpenCode 先 pending 后 running、参数补全）：原地更新
                let same = call_id
                    .as_ref()
                    .and_then(|id| self.running.iter_mut().find(|(c, _)| c.as_deref() == Some(id.as_str())));
                if let Some((_, a)) = same {
                    // ACP 只补标题的那次更新不带参数：别拿空的盖掉已有的
                    if !empty {
                        a.input = input;
                    }
                } else {
                    self.running.push((
                        call_id.clone(),
                        ActivityDto { name: name.clone(), input, started_at: now },
                    ));
                }
                // 想完了、动手了：这一段思考的摘要不再是「现在」
                self.snap.thinking = None;
                self.snap.thinking_live = None;
                self.pending_thinking_break = false;
            }
            ChannelEvent::ToolEnd { call_id } => match call_id {
                Some(id) => {
                    self.finished.insert(id.clone());
                    self.running.retain(|(c, _)| c.as_deref() != Some(id.as_str()));
                }
                None => {
                    self.running.pop();
                }
            },
            ChannelEvent::TextDelta(text) if !text.is_empty() => {
                // 开始写回复：工具都跑完了，思考也结束了
                self.running.clear();
                self.snap.thinking = None;
                self.snap.thinking_live = None;
                self.pending_thinking_break = false;
            }
            ChannelEvent::ThinkingBreak => {
                self.snap.thinking = None;
                self.snap.thinking_live = None;
                self.pending_thinking_break = false;
            }
            ChannelEvent::ThinkingPartBreak => {
                self.snap.thinking = None;
                self.pending_thinking_break = true;
            }
            ChannelEvent::ThinkingDelta(text) if !text.is_empty() && !self.straggler(now) => {
                let cur = self.snap.thinking.get_or_insert_with(String::new);
                if cur.len() < THINKING_CAP {
                    cur.push_str(text);
                    if cur.len() > THINKING_CAP {
                        let end = (0..=THINKING_CAP).rev().find(|i| cur.is_char_boundary(*i)).unwrap_or(0);
                        cur.truncate(end);
                    }
                }
                // 所有经结构化通道吐出思考增量的家（ACP / Claude 原生 / Codex / Qwen / OpenCode）：
                // 实时思考原文另留最近 THINKING_LIVE_CAP 字节，聊天层在正文出来前完整流式展示，不再被单行 48 字状态摘要截断
                if matches!(self.snap.kind, "acp" | "claude-native" | "codex" | "qwen" | "opencode") {
                    let live = self.snap.thinking_live.get_or_insert_with(String::new);
                    if self.pending_thinking_break && !live.is_empty() && !live.ends_with("\n\n") {
                        live.push_str(if live.ends_with('\n') { "\n" } else { "\n\n" });
                    }
                    self.pending_thinking_break = false;
                    live.push_str(text);
                    if live.len() > THINKING_LIVE_CAP {
                        let cut = live.len() - THINKING_LIVE_CAP;
                        let start = (cut..live.len()).find(|i| live.is_char_boundary(*i)).unwrap_or(live.len());
                        live.drain(..start);
                    }
                }
            }
            ChannelEvent::TurnEnd { .. } => {
                self.running.clear();
                self.snap.thinking = None;
                self.snap.thinking_live = None;
                self.pending_thinking_break = false;
            }
            _ => {}
        }
        self.snap.activity = self.running.last().map(|(_, a)| a.clone());
        let keep_from = self.running.len().saturating_sub(ACTIVITIES_CAP);
        self.snap.activities = self.running[keep_from..].iter().map(|(_, a)| a.clone()).collect();
    }

    fn apply_event(&mut self, ev: ChannelEvent, now: i64) {
        match ev {
            ChannelEvent::Retrying(message) => {
                self.ensure_running(now);
                self.snap.retry = Some(redact_cap(&message));
            }
            ChannelEvent::ErrorDetail(message) => {
                if let Some(t) = self.snap.turn.as_mut() { t.error = Some(redact_cap(&message)); }
            }
            ChannelEvent::Connected => self.snap.connection = Some("connected"),
            ChannelEvent::Disconnected => {
                self.snap.connection = Some("disconnected");
                self.snap.turn = None;
                self.snap.approval = None;
                self.snap.live_text = None;
                self.snap.activity = None;
                self.snap.activities.clear();
                self.snap.thinking = None;
                self.snap.thinking_live = None;
                self.pending_thinking_break = false;
                self.snap.status_line = None;
                self.snap.retry = None;
                self.snap.native_config = None;
                self.snap.commands.clear();
                self.snap.plan.clear();
                self.snap.live_tools.clear();
                self.snap.usage = None;
                self.running.clear();
                self.queued.clear();
                self.approval_choices.clear();
                self.native_questions.clear();
                self.tools.clear();
                self.last_tool = None;
                self.approval_call = None;
            }
            ChannelEvent::Session { id, path, source } => {
                // Codex 在 Windows 上恢复会话时给的是 `\\?\C:\…` 形态，统一成普通路径（其余平台原样）
                let path = path.map(|p| {
                    crate::paths::strip_verbatim(PathBuf::from(p))
                        .to_string_lossy()
                        .into_owned()
                });
                let changed_id = self.snap.session_id.as_deref() != Some(id.as_str());
                let changed_path = path.is_some() && self.snap.transcript_path != path;
                if changed_id && self.snap.session_id.is_some() {
                    self.snap.turn = None;
                    self.snap.approval = None;
                    self.snap.live_text = None;
                    self.snap.thinking = None;
                    self.snap.thinking_live = None;
                    self.pending_thinking_break = false;
                    self.snap.activity = None;
                    self.snap.activities.clear();
                    self.snap.status_line = None;
                    self.snap.retry = None;
                    self.snap.fallback = None;
                    self.snap.native_config = None;
                    self.snap.commands.clear();
                    self.snap.plan.clear();
                    self.snap.live_tools.clear();
                    self.snap.usage = None;
                    self.snap.transcript_path = None;
                    self.snap.session_source = None;
                    self.tools.clear();
                    self.last_tool = None;
                    self.running.clear();
                    self.queued.clear();
                    self.approval_choices.clear();
                    self.native_questions.clear();
                    self.finished.clear();
                    self.ended.clear();
                    self.approval_call = None;
                    self.approval_src = None;
                    self.pending_break = false;
                }
                if changed_id || changed_path {
                    if self.snap.session_id.is_some() {
                        self.snap.session_seq += 1;
                    }
                    self.snap.session_id = Some(id);
                    if path.is_some() {
                        self.snap.transcript_path = path;
                    }
                }
                if source.is_some() {
                    self.snap.session_source = source;
                }
            }
            ChannelEvent::TurnStart => {
                self.snap.retry = None;
                self.snap.fallback = None;
                if !is_open(&self.snap.turn) {
                    self.start_turn(now);
                } else if self.snap.kind == "hooks" && self.snap.agent == "claude-code" {
                    self.prompt_queued = true;
                }
            }
            ChannelEvent::ToolStart {
                call_id,
                name,
                input,
            } => {
                self.ensure_running(now);
                self.snap.retry = None;
                // 同一个工具再报一次（ACP 的 tool_call_update 补参数 / 标题）：缺的那半沿用先前报的，不当成新工具
                let earlier = call_id.as_ref().and_then(|id| self.tools.get(id)).cloned();
                let repeat = earlier.is_some();
                let (name, input) = match earlier {
                    Some((old_name, old_input)) => (
                        if name == "tool" { old_name } else { name },
                        if input.is_null() { old_input } else { input },
                    ),
                    None => (name, input),
                };
                // 审批卡先到、当时还没有参数：补到参数后把卡上的命令 / 路径也补上
                if let (true, Some(id), Some(a)) = (repeat, &call_id, self.snap.approval.clone()) {
                    if self.approval_call.as_deref() == Some(id.as_str()) && !input.is_null() {
                        let mut dto = approval_from_tool(&name, &input);
                        dto.request_id = a.request_id;
                        dto.replyable = a.replyable;
                        dto.always_label = a.always_label;
                        dto.choices = a.choices;
                        dto.questions = a.questions;
                        dto.detail = dto.detail.or(a.detail);
                        self.snap.approval = Some(dto);
                    }
                }
                // 等批准时来了下一个工具：上一个已经答过了。只对推断出来的审批（hooks）这样认——带请求 id 的
                // 审批另有「已处理」事件；同一回复里并行的工具（Codex 跑命令的同时调 MCP）开始了不等于答过，
                // 原先这里撤了卡，终端菜单还挂着，聊天层改由读屏再出一张英文原文的卡（2026-10-21 用户：先中文后英文两张）
                if self.snap.approval.is_some()
                    && !self.approval_has_id()
                    && call_id.is_some()
                    && self.approval_call.is_some()
                    && call_id != self.approval_call
                {
                    self.snap.approval = None;
                    self.approval_call = None;
                    self.set_status("running");
                }
                if let Some(id) = &call_id {
                    self.tools.insert(id.clone(), (name.clone(), input.clone()));
                }
                self.last_tool = Some((call_id, name, input));
                if !repeat {
                    self.pending_break = true;
                }
            }
            ChannelEvent::ApprovalAsked {
                request_id,
                call_id,
                name,
                input,
                replyable,
                detail,
            } => {
                self.ensure_running(now);
                let known = call_id
                    .as_ref()
                    .and_then(|id| self.tools.get(id).cloned())
                    .or_else(|| {
                        self.last_tool
                            .as_ref()
                            .map(|(_, n, i)| (n.clone(), i.clone()))
                    });
                let (tool, args) = match (name, input.is_null()) {
                    (Some(n), false) => (n, input),
                    (Some(n), true) => (n, known.map(|(_, i)| i).unwrap_or(Value::Null)),
                    (None, _) => known.unwrap_or((String::new(), Value::Null)),
                };
                let mut dto = approval_from_tool(&tool, &args);
                dto.request_id = request_id;
                dto.replyable = replyable && dto.request_id.is_some();
                if let Some(label) = dto.request_id.as_ref().and_then(|id| self.always_labels.get(id)) {
                    dto.always_label = Some(label.clone());
                }
                if let Some(choices) = dto.request_id.as_ref().and_then(|id| self.approval_choices.get(id)) {
                    dto.choices = choices.clone();
                }
                if let Some(q) = dto.request_id.as_ref().and_then(|id| self.native_questions.get(id)) {
                    dto.questions = Some(q.clone());
                }
                if dto.detail.is_none() {
                    dto.detail = detail.map(|d| crate::sessions::redact_sensitive_text(&d));
                }
                if dto.request_id.is_some() {
                    // 带请求 id 的：只认它自己报的工具，不拿「最近一个工具」猜（并行时猜错了会被别的工具结束撤掉）
                    let same = self.snap.approval.as_ref().is_some_and(|a| a.request_id == dto.request_id);
                    if self.approval_has_id() && !same {
                        // 前一张还没答：排在后面，答完再出
                        if !self.queued.iter().any(|(q, _)| q.request_id == dto.request_id) {
                            self.queued.push((dto, call_id));
                        }
                    } else {
                        self.approval_call = call_id;
                        self.snap.approval = Some(dto);
                    }
                } else {
                    self.approval_call = call_id.or_else(|| {
                        self.last_tool.as_ref().and_then(|(id, _, _)| id.clone())
                    });
                    self.snap.approval = Some(dto);
                }
                self.set_status("awaiting_approval");
            }
            ChannelEvent::ApprovalChoices { request_id, choices } => {
                if let Some(a) = self.snap.approval.as_mut() {
                    if a.request_id.as_deref() == Some(request_id.as_str()) {
                        a.choices = choices.clone();
                    }
                }
                for (q, _) in &mut self.queued {
                    if q.request_id.as_deref() == Some(request_id.as_str()) {
                        q.choices = choices.clone();
                    }
                }
                self.approval_choices.insert(request_id, choices);
            }
            ChannelEvent::ApprovalQuestions { request_id, questions } => {
                if let Some(a) = self.snap.approval.as_mut() {
                    if a.request_id.as_deref() == Some(request_id.as_str()) {
                        a.questions = Some(questions.clone());
                    }
                }
                for (q, _) in &mut self.queued {
                    if q.request_id.as_deref() == Some(request_id.as_str()) {
                        q.questions = Some(questions.clone());
                    }
                }
                self.native_questions.insert(request_id, questions);
            }
            ChannelEvent::ApprovalResolved { request_id } => {
                if let Some(id) = &request_id {
                    self.approval_choices.remove(id);
                    self.native_questions.remove(id);
                    self.queued.retain(|(q, _)| q.request_id.as_deref() != Some(id.as_str()));
                }
                let matches = match (&self.snap.approval, &request_id) {
                    (Some(a), Some(id)) => a.request_id.as_deref() == Some(id.as_str()),
                    (Some(_), None) => true,
                    _ => false,
                };
                if matches {
                    self.next_approval();
                }
            }
            ChannelEvent::ToolEnd { call_id } => {
                if let Some(id) = &call_id {
                    self.queued.retain(|(_, c)| c.as_deref() != Some(id.as_str()));
                }
                let answered = if self.approval_has_id() {
                    // 只有它自己那个工具结束才算答过（「已处理」事件丢了的兜底）
                    call_id.is_some() && call_id == self.approval_call
                } else {
                    call_id.is_none() || self.approval_call.is_none() || call_id == self.approval_call
                };
                if self.snap.approval.is_some() && answered {
                    self.next_approval();
                }
            }
            ChannelEvent::TextDelta(text) => {
                if text.is_empty() || self.straggler(now) {
                    return;
                }
                self.ensure_running(now);
                self.snap.retry = None;
                let live = self.snap.live_text.get_or_insert_with(String::new);
                if self.pending_break && !live.is_empty() && !live.ends_with("\n\n") {
                    live.push_str(if live.ends_with('\n') { "\n" } else { "\n\n" });
                }
                self.pending_break = false;
                live.push_str(&text);
                trim_live_markdown_head(live, LIVE_TEXT_CAP);
            }
            ChannelEvent::TextBreak => {
                self.pending_break = true;
            }
            ChannelEvent::TurnEnd { reason } => {
                let status = match reason.as_deref() {
                    Some("failed" | "error" | "error_during_execution") => "failed",
                    Some("interrupted" | "cancelled" | "aborted") => "cancelled",
                    _ => "completed",
                };
                if self.prompt_queued && status != "failed" && is_open(&self.snap.turn) {
                    self.prompt_queued = false;
                    return;
                }
                if self.snap.turn.is_none() && status != "completed" { self.start_turn(now); }
                if let Some(t) = self.snap.turn.as_mut() {
                    // idle 可能先到，随后具体的失败 / 中断结果仍要兑现；普通 idle 不能盖掉异常。
                    if t.ended_at.is_none() || (t.status == "completed" && status != "completed") {
                        t.status = status;
                        t.stop_reason = reason;
                        t.ended_at = Some(now);
                    }
                }
                self.snap.approval = None;
                self.approval_call = None;
                self.native_questions.clear();
                self.queued.clear();
                self.snap.status_line = None;
                self.snap.retry = None;
            }
            ChannelEvent::StatusLine(line) => {
                self.snap.status_line = line.map(|l| cap(l.trim(), STATUS_LINE_CAP));
            }
            ChannelEvent::Notice(text) => {
                let seq = self.snap.notice.as_ref().map(|n| n.seq).unwrap_or(0) + 1;
                self.snap.notice = Some(NoticeDto { seq, text });
            }
            ChannelEvent::NativeFallback { kind, reason } => {
                self.snap.fallback = Some(NativeFallbackDto {
                    kind,
                    reason: redact_cap(&reason),
                });
            }
            ChannelEvent::NativeConfig(cfg) => {
                self.snap.native_config = Some(cfg);
            }
            ChannelEvent::Commands(mut cmds) => {
                // Claude `system:init` 的 `slash_commands` 只有命令名数组，晚于 `initialize` 回包到达时
                // 保留已收到的 description / input_hint，避免覆盖成无说明的裸命令
                if !self.snap.commands.is_empty() {
                    for cmd in &mut cmds {
                        if cmd.description.is_none() || cmd.input_hint.is_none() {
                            if let Some(prev) = self
                                .snap
                                .commands
                                .iter()
                                .find(|p| p.name.eq_ignore_ascii_case(&cmd.name))
                            {
                                if cmd.description.is_none() {
                                    cmd.description = prev.description.clone();
                                }
                                if cmd.input_hint.is_none() {
                                    cmd.input_hint = prev.input_hint.clone();
                                }
                            }
                        }
                    }
                }
                self.snap.commands = cmds;
            }
            ChannelEvent::Plan(entries) => {
                self.snap.plan = entries;
            }
            ChannelEvent::Usage(usage) => {
                self.snap.usage = Some(usage);
            }
            ChannelEvent::LiveToolPatch { .. } => {}
            ChannelEvent::ThinkingDelta(text) => {
                if !text.is_empty() && !self.straggler(now) {
                    self.ensure_running(now);
                }
            }
            ChannelEvent::ThinkingBreak | ChannelEvent::ThinkingPartBreak => {}
        }
    }
}

fn cap(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_string();
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n…（后面还有 {} 字节）", &text[..end], text.len() - end)
}

fn match_md_fence_open(line: &str) -> Option<(char, usize)> {
    let trimmed = line.strip_prefix("   ")
        .or_else(|| line.strip_prefix("  "))
        .or_else(|| line.strip_prefix(' '))
        .unwrap_or(line);
    let ch = trimmed.chars().next()?;
    if ch != '`' && ch != '~' {
        return None;
    }
    let len = trimmed.bytes().take_while(|&b| b == ch as u8).count();
    if len < 3 {
        return None;
    }
    // CommonMark: 反引号围栏的语言信息串里不能再含反引号
    if ch == '`' && trimmed[len..].contains('`') {
        return None;
    }
    Some((ch, len))
}

fn is_md_fence_close(line: &str, ch: char, min_len: usize) -> bool {
    let trimmed = line.strip_prefix("   ")
        .or_else(|| line.strip_prefix("  "))
        .or_else(|| line.strip_prefix(' '))
        .unwrap_or(line);
    let len = trimmed.bytes().take_while(|&b| b == ch as u8).count();
    len >= min_len && trimmed[len..].trim().is_empty()
}

fn is_md_math_opener(line: &str) -> Option<&'static str> {
    let t = line.strip_prefix("   ")
        .or_else(|| line.strip_prefix("  "))
        .or_else(|| line.strip_prefix(' '))
        .unwrap_or(line)
        .trim_end_matches([' ', '\t']);
    match t {
        "$$" => Some("$$"),
        "\\[" => Some("\\["),
        _ => None,
    }
}

fn is_md_math_closer(line: &str, opener: &str) -> bool {
    let t = line.strip_prefix("   ")
        .or_else(|| line.strip_prefix("  "))
        .or_else(|| line.strip_prefix(' '))
        .unwrap_or(line)
        .trim_end_matches([' ', '\t']);
    match opener {
        "$$" => t == "$$",
        "\\[" => t == "\\]",
        _ => false,
    }
}

/// 超出上限时按整行从头部裁切流式 Markdown：若裁切点落在未闭合的围栏代码块或块级公式内部，
/// 在剩余正文前补回原起手行（如 ```` ```python ```` / `$$`），防止后续代码块内外反转。
fn trim_live_markdown_head(live: &mut String, cap: usize) {
    if live.len() <= cap {
        return;
    }
    let mut fence: Option<(char, usize, String)> = None;
    let mut math: Option<&'static str> = None;
    let mut offset = 0usize;
    let total = live.len();

    for raw in live.split_inclusive('\n') {
        let line = raw.trim_end_matches(['\r', '\n']);
        if let Some((ch, flen, _)) = &fence {
            if is_md_fence_close(line, *ch, *flen) {
                fence = None;
            }
        } else if let Some(m) = math {
            if is_md_math_closer(line, m) {
                math = None;
            }
        } else if let Some((ch, flen)) = match_md_fence_open(line) {
            fence = Some((ch, flen, line.to_string()));
        } else if let Some(m) = is_md_math_opener(line) {
            math = Some(m);
        }

        offset += raw.len();
        if offset >= total {
            break;
        }
        let opener: Option<&str> = fence
            .as_ref()
            .map(|(_, _, l)| l.as_str())
            .or(math);
        let prefix_len = opener.map_or(0, |o| o.len() + 1);
        let remaining = total - offset;
        if remaining + prefix_len <= cap {
            if let Some(o) = opener {
                let mut rebuilt = String::with_capacity(prefix_len + remaining);
                rebuilt.push_str(o);
                rebuilt.push('\n');
                rebuilt.push_str(&live[offset..]);
                *live = rebuilt;
            } else {
                live.drain(..offset);
            }
            return;
        }
    }

    // 单行超长（无换行或最后一行本身超过上限）：按 UTF-8 字符边界兜底裁切
    let cut = live.len() - cap;
    let cut = (cut..live.len()).find(|i| live.is_char_boundary(*i)).unwrap_or(0);
    live.drain(..cut);
}

fn redact_cap(text: &str) -> String {
    crate::sessions::redact_sensitive_text(&cap(text, PREVIEW_CAP))
}

/// 已保存的密钥（脱敏用）：出字时每 150ms 推一次快照，不必每次都读 keys.json，5 秒内复用
fn secrets_for_redact() -> Vec<String> {
    static CACHE: Mutex<Option<(Instant, Vec<String>)>> = Mutex::new(None);
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((at, list)) = cache.as_ref() {
        if at.elapsed() < Duration::from_secs(5) {
            return list.clone();
        }
    }
    let list = crate::profiles::stored_secrets();
    *cache = Some((Instant::now(), list.clone()));
    list
}

/// 正在跑的工具的参数：长字符串截到 ACTIVITY_STR_CAP 个字符并逐个脱敏，数组 / 对象限量限深。
/// 前端拿它认出「运行 npm test」「编辑 store.ts」，不需要差异正文
fn slim_value(v: &Value, depth: usize, secrets: &[String]) -> Value {
    match v {
        Value::String(s) => {
            let cut = match s.char_indices().nth(ACTIVITY_STR_CAP) {
                Some((at, _)) => format!("{}…", &s[..at]),
                None => s.clone(),
            };
            Value::String(crate::sessions::redact_sensitive_text_with(&cut, secrets))
        }
        Value::Array(a) if depth < 3 => {
            Value::Array(a.iter().take(20).map(|x| slim_value(x, depth + 1, secrets)).collect())
        }
        Value::Object(m) if depth < 3 => Value::Object(
            m.iter()
                .take(40)
                .map(|(k, x)| (k.clone(), slim_value(x, depth + 1, secrets)))
                .collect(),
        ),
        Value::Array(_) | Value::Object(_) => Value::Null,
        other => other.clone(),
    }
}

fn slim_input(input: &Value) -> String {
    match input {
        Value::Null => String::new(),
        other => slim_value(other, 0, &secrets_for_redact()).to_string(),
    }
}

fn redact_questions(val: &mut Value, secrets: &[String]) {
    match val {
        Value::Array(arr) => {
            for item in arr {
                redact_questions(item, secrets);
            }
        }
        Value::Object(map) => {
            for (k, v) in map.iter_mut() {
                if k == "id" {
                    continue;
                }
                if let Value::String(s) = v {
                    *s = crate::sessions::redact_sensitive_text_with(s, secrets);
                } else {
                    redact_questions(v, secrets);
                }
            }
        }
        _ => {}
    }
}

/// 出站前的快照：会话文本（实时文字、思考摘要、回落原因）在 Rust 层脱敏再给前端（AGENTS.md 硬约束；工具参数在登记时已脱敏）
fn outbound(snap: &ChannelSnapshot) -> ChannelSnapshot {
    let mut out = snap.clone();
    if out.live_text.is_some()
        || out.thinking.is_some()
        || out.thinking_live.is_some()
        || out.status_line.is_some()
        || out.fallback.is_some()
        || !out.commands.is_empty()
        || !out.plan.is_empty()
        || !out.live_tools.is_empty()
        || out.approval.as_ref().is_some_and(|a| !a.choices.is_empty() || a.questions.is_some())
    {
        let secrets = secrets_for_redact();
        let redact = |t: String| crate::sessions::redact_sensitive_text_with(&t, &secrets);
        out.live_text = out.live_text.map(redact);
        out.thinking = out.thinking.map(redact);
        out.thinking_live = out.thinking_live.map(redact);
        out.status_line = out.status_line.map(redact);
        if let Some(fb) = out.fallback.as_mut() {
            fb.reason = redact(std::mem::take(&mut fb.reason));
        }
        if let Some(a) = out.approval.as_mut() {
            for choice in &mut a.choices {
                choice.label = redact(std::mem::take(&mut choice.label));
                choice.title = choice.title.take().map(redact);
                choice.receipt = choice.receipt.take().map(redact);
            }
            if let Some(q) = a.questions.as_mut() {
                redact_questions(q, &secrets);
            }
        }
        for cmd in &mut out.commands {
            cmd.description = cmd.description.take().map(redact);
            cmd.input_hint = cmd.input_hint.take().map(redact);
        }
        for entry in &mut out.plan {
            entry.text = redact(std::mem::take(&mut entry.text));
        }
        for tool in &mut out.live_tools {
            tool.output_tail = tool.output_tail.take().map(redact);
            if let Some(diff) = tool.diff.as_mut() {
                diff.old_text = diff.old_text.take().map(redact);
                diff.new_text = diff.new_text.take().map(redact);
            }
        }
    }
    out
}

/// 整个文件新建 / 删除：每行补上 + / -。已经是带符号的差异（每行都以该符号开头，或有 @@ 段头）就原样返回
fn mark_whole_file(text: &str, sign: char) -> String {
    let body = text.strip_suffix('\n').unwrap_or(text);
    if body.is_empty()
        || body.lines().any(|l| l.starts_with("@@"))
        || body.lines().all(|l| l.starts_with(sign))
    {
        return text.to_string();
    }
    body.lines().map(|l| format!("{sign}{l}")).collect::<Vec<_>>().join("\n")
}

fn str_field(v: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| match v.get(*k) {
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        Some(Value::Array(a)) if !a.is_empty() && a.iter().all(|x| x.is_string()) => Some(
            a.iter()
                .filter_map(|x| x.as_str())
                .collect::<Vec<_>>()
                .join(" "),
        ),
        _ => None,
    })
}

/// 工具名 + 参数 → 审批卡要显示的东西（十家工具名不同，按名字与常见参数键归类；认不出的给参数原文）
pub(crate) fn approval_from_tool(name: &str, input: &Value) -> ApprovalDto {
    let lower = name.to_lowercase().replace(['_', '-'], "");
    let path = str_field(
        input,
        &["file_path", "filePath", "path", "Path", "absolute_path", "notebook_path"],
    );
    let mut dto = ApprovalDto {
        tool_name: (!name.is_empty()).then(|| name.to_string()),
        kind: "other",
        ..Default::default()
    };
    let is = |names: &[&str]| names.iter().any(|n| lower == *n);
    if is(&["requestuserinput", "question", "askquestion", "elicitation"]) {
        let mut lines = Vec::new();
        if let Some(message) = input.get("message").and_then(Value::as_str) { lines.push(message.to_string()); }
        if let Some(questions) = input.get("questions").and_then(Value::as_array) {
            for q in questions.iter().take(20) {
                if let Some(text) = q.get("question").and_then(Value::as_str) { lines.push(text.to_string()); }
                if let Some(options) = q.get("options").and_then(Value::as_array) {
                    for o in options.iter().take(20) {
                        if let Some(label) = o
                            .get("label")
                            .and_then(Value::as_str)
                            .or_else(|| o.as_str())
                        {
                            lines.push(format!("• {label}"));
                        }
                    }
                }
            }
        }
        dto.detail = Some(redact_cap(&lines.join("\n")));
        return dto;
    }
    // Claude 计划模式出完方案：2.1.308 起参数里只有已弃用的 allowedPrompts，hook 收到的 tool_input 由 CLI 补上
    // plan（方案文件全文）与 planFilePath（2026-10-26 假网关实测）。方案给卡片整篇排，不当参数 JSON 摊开
    if lower == "exitplanmode" {
        dto.plan = str_field(input, &["plan"])
            .map(|t| crate::sessions::redact_sensitive_text(&cap(&t, PLAN_CAP)));
        dto.path = str_field(input, &["planFilePath"]).map(|p| crate::sessions::redact_sensitive_text(&p));
        return dto;
    }
    // CodeBuddy 的 ptc 模式只给一个 REPL 工具，命令写成 JS（`await Bash({ command })`），原样给人看
    if lower == "repl" {
        if let Some(code) = str_field(input, &["code"]) {
            dto.kind = "execute";
            dto.command = Some(redact_cap(&code));
            return dto;
        }
    }
    if is(&[
        "bash", "shell", "runshellcommand", "execcommand", "commandexecution", "runcommand",
        "runterminalcmd", "localshell", "powershell",
    ]) || ((input.get("command").is_some() || input.get("CommandLine").is_some()) && path.is_none())
    {
        dto.kind = if input.get("networkApprovalContext").is_some_and(|v| !v.is_null()) {
            "fetch"
        } else {
            "execute"
        };
        dto.command = str_field(input, &["command", "cmd", "script", "CommandLine"]).map(|c| redact_cap(&c));
        dto.detail = str_field(input, &["description", "justification", "reason", "toolSummary"])
            .map(|d| redact_cap(&d));
        if dto.command.is_none() {
            dto.detail = dto.detail.or_else(|| compact_args(input));
        }
        return dto;
    }
    if lower == "filechange" {
        dto.kind = "edit";
        if let Some(changes) = input.get("changes").and_then(|c| c.as_array()) {
            dto.path = changes
                .first()
                .and_then(|c| str_field(c, &["path"]))
                .map(|p| crate::sessions::redact_sensitive_text(&p));
            // 改多个文件时每段前加一行「*** 路径」（前端画成分隔），只改一个就只给差异
            let many = changes.len() > 1;
            let diff: Vec<String> = changes
                .iter()
                .map(|c| {
                    let p = str_field(c, &["path"]).unwrap_or_default();
                    let d = str_field(c, &["diff", "unified_diff"]).unwrap_or_default();
                    // 新建 / 删除时 app-server 的 diff 可能是文件原文（kind 为 {type:"add"|"delete"}），
                    // 不补符号前端会画成没变的上下文行
                    let kind = c
                        .get("kind")
                        .and_then(|k| k.get("type").or(Some(k)))
                        .and_then(|t| t.as_str())
                        .unwrap_or("");
                    let d = match kind {
                        "add" => mark_whole_file(&d, '+'),
                        "delete" => mark_whole_file(&d, '-'),
                        _ => d,
                    };
                    match (many, d.is_empty()) {
                        (true, true) => format!("*** {p}"),
                        (true, false) => format!("*** {p}\n{d}"),
                        (false, _) => d,
                    }
                })
                .filter(|s| !s.is_empty())
                .collect();
            if !diff.is_empty() {
                dto.diff = Some(redact_cap(&diff.join("\n")));
            }
            if changes.len() > 1 {
                dto.detail = Some(format!("共改 {} 个文件", changes.len()));
            }
        }
        return dto;
    }
    if is(&[
        "edit", "multiedit", "replace", "strreplace", "strreplacefile", "editfile", "searchreplace",
        "write", "writefile", "createfile", "writetofile", "notebookedit", "applypatch",
    ]) {
        dto.kind = "edit";
        dto.path = path.map(|p| crate::sessions::redact_sensitive_text(&p));
        dto.old_text =
            str_field(input, &["old_string", "oldString", "old_str", "Target"]).map(|t| redact_cap(&t));
        dto.new_text = str_field(
            input,
            &["new_string", "newString", "new_str", "content", "Content", "Replacement", "file_text"],
        )
        .map(|t| redact_cap(&t));
        if let Some(edits) = input.get("edits").and_then(|e| e.as_array()) {
            let olds: Vec<String> = edits
                .iter()
                .filter_map(|e| str_field(e, &["old_string", "oldString"]))
                .collect();
            let news: Vec<String> = edits
                .iter()
                .filter_map(|e| str_field(e, &["new_string", "newString"]))
                .collect();
            if !olds.is_empty() {
                dto.old_text = Some(redact_cap(&olds.join("\n…\n")));
            }
            if !news.is_empty() {
                dto.new_text = Some(redact_cap(&news.join("\n…\n")));
            }
        }
        if lower == "applypatch" {
            dto.diff = str_field(input, &["patch", "input"]).map(|t| redact_cap(&t));
        }
        return dto;
    }
    if is(&["read", "readfile", "readmanyfiles", "view", "notebookread"]) {
        dto.kind = "read";
        dto.path = path.map(|p| crate::sessions::redact_sensitive_text(&p));
        return dto;
    }
    if is(&["webfetch", "fetch", "fetchurl", "readurl", "websearch", "googlewebsearch", "searchweb"]) {
        dto.kind = "fetch";
        dto.detail = str_field(input, &["url", "query", "prompt"]).map(|t| redact_cap(&t));
        return dto;
    }
    dto.path = path.map(|p| crate::sessions::redact_sensitive_text(&p));
    dto.detail = compact_args(input);
    dto
}

fn compact_args(input: &Value) -> Option<String> {
    match input {
        Value::Null => None,
        Value::Object(m) if m.is_empty() => None,
        other => Some(redact_cap(&other.to_string())),
    }
}

// ===== 各家事件 → ChannelEvent（纯函数） =====

/// hooks 状态日志的一条记录（Claude / CodeBuddy 每次启动注入，或用户开了全局开关的家）
pub(crate) fn map_hook(rec: &crate::hooks::HookRecord) -> Vec<ChannelEvent> {
    let payload = rec.payload.clone().unwrap_or(Value::Null);
    let s = |k: &str| payload.get(k).and_then(|v| v.as_str()).map(String::from);
    let tc = payload.get("toolCall");
    let tc_s = |k: &str| tc.and_then(|o| o.get(k)).and_then(|v| v.as_str()).map(String::from);
    let mut out = Vec::new();
    match rec.event.as_str() {
        "sessionstart" => out.push(ChannelEvent::Session {
            id: rec.session_id.clone(),
            path: rec.transcript_path.clone(),
            source: s("source"),
        }),
        "userpromptsubmit" | "beforeagent" | "preinvocation" => out.push(ChannelEvent::TurnStart),
        "pretooluse" | "beforetool" => out.push(ChannelEvent::ToolStart {
            call_id: s("tool_use_id").or_else(|| tc_s("id")),
            name: s("tool_name").or_else(|| tc_s("name")).unwrap_or_default(),
            input: payload
                .get("tool_input")
                .or_else(|| tc.and_then(|o| o.get("args")))
                .cloned()
                .unwrap_or(Value::Null),
        }),
        "notification" => {
            let kind = s("notification_type");
            if kind.is_none()
                || matches!(kind.as_deref(), Some("permission_prompt" | "elicitation_dialog"))
            {
                out.push(ChannelEvent::ApprovalAsked {
                    request_id: None,
                    call_id: None,
                    name: None,
                    input: Value::Null,
                    replyable: false,
                    detail: s("message"),
                });
            }
        }
        "permissionrequest" => out.push(ChannelEvent::ApprovalAsked {
            request_id: None,
            call_id: s("tool_use_id"),
            name: s("tool_name"),
            input: payload.get("tool_input").cloned().unwrap_or(Value::Null),
            replyable: false,
            detail: s("title").or_else(|| s("message")),
        }),
        "posttooluse" | "aftertool" | "posttoolusefailure" => out.push(ChannelEvent::ToolEnd {
            call_id: s("tool_use_id").or_else(|| tc_s("id")),
        }),
        "stop" | "afteragent" => {
            // grok 的 Stop 在会话 teardown 时会以 shutdown / channel_closed 重复 fire
            let reason = s("reason");
            if reason.as_deref().is_none_or(|r| r == "end_turn") {
                out.push(ChannelEvent::TurnEnd {
                    reason: Some("end_turn".into()),
                });
            }
        }
        "precompact" => out.push(ChannelEvent::Notice("正在压缩上下文".into())),
        _ => {}
    }
    out
}

/// Qwen Dual Output 的一条事件（与 `--output-format stream-json` 同一套形状）
/// 程序状态（OSC 7501）→ 旁路事件。turn_open = 这一轮还开着。
/// - working：开一轮（已开着就不动）；之前卡住的那一问算答过了；msg 当现状一句
/// - blocked（要批准 / 在提问 / 要登录）：只在一轮进行中当审批——启动时的信任目录、登录页由读屏认（卡片按屏上原文给按钮），
///   这里不为它们开一轮（否则启动就转圈，违背「启动不转圈」）。卡片内容只有 msg 一句，按钮仍从屏上菜单来
/// - done / idle：收这一轮；error：按失败收
pub(crate) fn map_program_status(r: &crate::program_status::Report, turn_open: bool) -> Vec<ChannelEvent> {
    use crate::program_status::State;
    match r.state {
        State::Working => {
            let mut out = Vec::new();
            if turn_open {
                out.push(ChannelEvent::ApprovalResolved { request_id: None });
            } else {
                out.push(ChannelEvent::TurnStart);
            }
            out.push(ChannelEvent::StatusLine(r.msg.clone()));
            out
        }
        State::Blocked if turn_open => {
            // Antigravity CLI 1.5.8 的 OSC 7501 Blocked 直接把命令写在 msg 里（`Approve Bash: <cmd>`）：
            // 没开全局 hooks 时也拆成命令审批卡，确认卡上直接显示要跑的命令
            let (name, input, detail) = if let Some(cmd) = r
                .msg
                .as_deref()
                .and_then(|m| m.strip_prefix("Approve Bash: "))
                .map(str::trim)
                .filter(|c| !c.is_empty())
            {
                (Some("Bash".into()), json!({ "command": cmd }), None)
            } else {
                (None, Value::Null, r.msg.clone())
            };
            vec![ChannelEvent::ApprovalAsked {
                request_id: None,
                call_id: None,
                name,
                input,
                replyable: false,
                detail,
            }]
        }
        State::Done | State::Idle if turn_open => vec![ChannelEvent::TurnEnd { reason: None }],
        State::Error if turn_open => vec![ChannelEvent::TurnEnd { reason: Some("error".into()) }],
        _ => Vec::new(),
    }
}

pub(crate) fn map_qwen(v: &Value) -> Vec<ChannelEvent> {
    let mut out = Vec::new();
    let ty = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
    match ty {
        "system" => {
            if v.get("subtype").and_then(|x| x.as_str()) == Some("session_start") {
                let id = v
                    .get("session_id")
                    .or_else(|| v.get("data").and_then(|d| d.get("session_id")))
                    .and_then(|x| x.as_str());
                if let Some(id) = id {
                    out.push(ChannelEvent::Session {
                        id: id.to_string(),
                        path: None,
                        source: None,
                    });
                }
            }
        }
        "user" => {
            let content = v.get("message").and_then(|m| m.get("content"));
            match content {
                Some(Value::String(_)) => out.push(ChannelEvent::TurnStart),
                Some(Value::Array(items)) => {
                    let mut asked = false;
                    for item in items {
                        match item.get("type").and_then(|x| x.as_str()) {
                            Some("tool_result") => out.push(ChannelEvent::ToolEnd {
                                call_id: item
                                    .get("tool_use_id")
                                    .and_then(|x| x.as_str())
                                    .map(String::from),
                            }),
                            Some("text") if !asked => {
                                asked = true;
                                out.push(ChannelEvent::TurnStart);
                            }
                            _ => {}
                        }
                    }
                }
                _ => {}
            }
        }
        "stream_event" => {
            let ev = v.get("event").cloned().unwrap_or(Value::Null);
            match ev.get("type").and_then(|x| x.as_str()) {
                Some("message_start") => out.push(ChannelEvent::TextBreak),
                Some("content_block_start") => {
                    let block = ev.get("content_block").and_then(|b| b.get("type")).and_then(|x| x.as_str());
                    if block == Some("thinking") {
                        out.push(ChannelEvent::ThinkingBreak);
                    }
                }
                Some("content_block_delta") => {
                    let delta = ev.get("delta");
                    match delta.and_then(|d| d.get("type")).and_then(|x| x.as_str()) {
                        Some("text_delta") => {
                            if let Some(t) = delta.and_then(|d| d.get("text")).and_then(|x| x.as_str()) {
                                out.push(ChannelEvent::TextDelta(t.to_string()));
                            }
                        }
                        Some("thinking_delta") => {
                            if let Some(t) = delta.and_then(|d| d.get("thinking")).and_then(|x| x.as_str()) {
                                out.push(ChannelEvent::ThinkingDelta(t.to_string()));
                            }
                        }
                        _ => {}
                    }
                }
                _ => {}
            }
        }
        "assistant" => {
            let content = v
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_array())
                .cloned()
                .unwrap_or_default();
            let mut tools = 0;
            for item in &content {
                if item.get("type").and_then(|x| x.as_str()) == Some("tool_use") {
                    tools += 1;
                    out.push(ChannelEvent::ToolStart {
                        call_id: item.get("id").and_then(|x| x.as_str()).map(String::from),
                        name: item
                            .get("name")
                            .and_then(|x| x.as_str())
                            .unwrap_or_default()
                            .to_string(),
                        input: item.get("input").cloned().unwrap_or(Value::Null),
                    });
                }
            }
            // 一次模型回复里没有工具调用 = 这一轮的最后一条（交互态不发 result，实测 0.25.2）。
            // 内容为空的回复（模型什么都没说）只在明确给了非 tool_use 的 stop_reason 时才算收尾，
            // 免得把没写完的空快照当成结束
            let stop = v.get("message").and_then(|m| m.get("stop_reason")).and_then(|x| x.as_str());
            if tools == 0 && (!content.is_empty() || stop.is_some_and(|s| s != "tool_use")) {
                let reason = v
                    .get("message")
                    .and_then(|m| m.get("stop_reason"))
                    .and_then(|x| x.as_str())
                    .unwrap_or("end_turn")
                    .to_string();
                out.push(ChannelEvent::TurnEnd {
                    reason: Some(reason),
                });
            }
        }
        "control_request" => {
            let req = v.get("request").cloned().unwrap_or(Value::Null);
            if req.get("subtype").and_then(|x| x.as_str()) == Some("can_use_tool") {
                let detail = req
                    .get("permission_suggestions")
                    .and_then(|s| s.as_array())
                    .and_then(|a| a.first())
                    .and_then(|s| s.get("description"))
                    .and_then(|x| x.as_str())
                    .map(String::from);
                out.push(ChannelEvent::ApprovalAsked {
                    request_id: v.get("request_id").and_then(|x| x.as_str()).map(String::from),
                    call_id: req
                        .get("tool_use_id")
                        .and_then(|x| x.as_str())
                        .map(String::from),
                    name: req.get("tool_name").and_then(|x| x.as_str()).map(String::from),
                    input: req.get("input").cloned().unwrap_or(Value::Null),
                    replyable: true,
                    detail,
                });
            }
        }
        "control_response" => {
            // 缺请求 id 的回执认不出是哪张卡的：ApprovalResolved{None} 会撤掉当前任意一张，宁可不撤（真答过了有 ToolEnd 等兜底）
            if let Some(id) = v
                .get("response")
                .and_then(|r| r.get("request_id"))
                .and_then(|x| x.as_str())
            {
                out.push(ChannelEvent::ApprovalResolved { request_id: Some(id.to_string()) });
            }
        }
        "result" => out.push(ChannelEvent::TurnEnd {
            reason: v.get("subtype").and_then(|x| x.as_str()).map(|s| {
                if s == "success" {
                    "end_turn".to_string()
                } else {
                    s.to_string()
                }
            }),
        }),
        _ => {}
    }
    out
}

/// OpenCode SSE 事件；只跟 TUI 当前这个会话
#[derive(Default)]
pub(crate) struct OpenCodeState {
    session: Option<String>,
    /// part id → 类型（text / reasoning / tool …）：增量事件只带 part id
    parts: HashMap<String, String>,
}

pub(crate) fn map_opencode(ev: &Value, st: &mut OpenCodeState) -> Vec<ChannelEvent> {
    let mut out = Vec::new();
    let ty = ev.get("type").and_then(|x| x.as_str()).unwrap_or("");
    let p = ev.get("properties").cloned().unwrap_or(Value::Null);
    let sid = p
        .get("sessionID")
        .and_then(|x| x.as_str())
        .map(String::from)
        .or_else(|| {
            p.get("info")
                .and_then(|i| i.get("id"))
                .and_then(|x| x.as_str())
                .map(String::from)
        });
    if matches!(ty, "session.created" | "tui.session.select") {
        if let Some(id) = sid.clone() {
            // 子会话（task 工具派的子 agent）带 parentID，不跟
            let child = p
                .get("info")
                .and_then(|i| i.get("parentID"))
                .is_some_and(|x| !x.is_null());
            if !child {
                st.session = Some(id.clone());
                out.push(ChannelEvent::Session {
                    id,
                    path: None,
                    source: None,
                });
            }
        }
        return out;
    }
    match (&st.session, &sid) {
        (Some(cur), Some(s)) if cur != s => return out,
        (None, Some(s)) if ty.starts_with("session.") || ty.starts_with("message.") => {
            st.session = Some(s.clone());
            out.push(ChannelEvent::Session {
                id: s.clone(),
                path: None,
                source: None,
            });
        }
        _ => {}
    }
    match ty {
        "session.status" => {
            match p
                .get("status")
                .and_then(|s| s.get("type"))
                .and_then(|x| x.as_str())
            {
                Some("retry") => {
                    let status = &p["status"];
                    let attempt = status.get("attempt").and_then(Value::as_u64).unwrap_or(1);
                    let message = status.get("message").and_then(Value::as_str).unwrap_or("连接暂时不可用");
                    out.push(ChannelEvent::Retrying(format!("正在重试（第 {attempt} 次）：{message}")));
                }
                Some("busy") => out.push(ChannelEvent::TurnStart),
                Some("idle") => out.push(ChannelEvent::TurnEnd {
                    reason: Some("end_turn".into()),
                }),
                _ => {}
            }
        }
        "session.idle" => out.push(ChannelEvent::TurnEnd {
            reason: Some("end_turn".into()),
        }),
        "session.error" => {
            let error = &p["error"];
            let cancelled = error.get("name").and_then(Value::as_str) == Some("MessageAbortedError");
            out.push(ChannelEvent::TurnEnd { reason: Some(if cancelled { "cancelled" } else { "failed" }.into()) });
            if let Some(message) = error.pointer("/data/message").or_else(|| error.get("message")).and_then(Value::as_str) {
                out.push(ChannelEvent::ErrorDetail(message.to_string()));
            }
        }
        "question.asked" => out.push(ChannelEvent::ApprovalAsked {
            request_id: p.get("id").and_then(Value::as_str).map(String::from),
            call_id: None, name: Some("question".into()), input: p.clone(), replyable: false, detail: None,
        }),
        "question.replied" | "question.rejected" => {
            if let Some(id) = p.get("requestID").and_then(Value::as_str) {
                out.push(ChannelEvent::ApprovalResolved { request_id: Some(id.into()) });
            }
        }
        "message.part.updated" => {
            let part = p.get("part").cloned().unwrap_or(Value::Null);
            let id = part.get("id").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let pty = part.get("type").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let first = !id.is_empty() && !st.parts.contains_key(&id);
            if !id.is_empty() {
                st.parts.insert(id, pty.clone());
            }
            match pty.as_str() {
                "text" if first => out.push(ChannelEvent::TextBreak),
                "reasoning" if first => out.push(ChannelEvent::ThinkingBreak),
                "tool" => {
                    let call = part.get("callID").and_then(|x| x.as_str()).map(String::from);
                    let name = part
                        .get("tool")
                        .and_then(|x| x.as_str())
                        .unwrap_or_default()
                        .to_string();
                    let state = part.get("state").cloned().unwrap_or(Value::Null);
                    match state.get("status").and_then(|x| x.as_str()) {
                        Some("pending" | "running") => out.push(ChannelEvent::ToolStart {
                            call_id: call,
                            name,
                            input: state.get("input").cloned().unwrap_or(Value::Null),
                        }),
                        Some("completed" | "error") => {
                            out.push(ChannelEvent::ToolEnd { call_id: call })
                        }
                        _ => {}
                    }
                }
                _ => {}
            }
        }
        "message.part.delta" => {
            let part = p.get("partID").and_then(|x| x.as_str()).unwrap_or("");
            let field = p.get("field").and_then(|x| x.as_str()).unwrap_or("text");
            let kind = st.parts.get(part).map(String::as_str).unwrap_or("text");
            if field == "text" {
                if let Some(d) = p.get("delta").and_then(|x| x.as_str()) {
                    match kind {
                        "text" => out.push(ChannelEvent::TextDelta(d.to_string())),
                        "reasoning" => out.push(ChannelEvent::ThinkingDelta(d.to_string())),
                        _ => {}
                    }
                }
            }
        }
        "permission.asked" => {
            let meta = p.get("metadata").cloned().unwrap_or(Value::Null);
            let patterns = p
                .get("patterns")
                .and_then(|x| x.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|x| x.as_str())
                        .collect::<Vec<_>>()
                        .join("、")
                })
                .filter(|s| !s.is_empty());
            out.push(ChannelEvent::ApprovalAsked {
                request_id: p.get("id").and_then(|x| x.as_str()).map(String::from),
                call_id: p
                    .get("tool")
                    .and_then(|t| t.get("callID"))
                    .and_then(|x| x.as_str())
                    .map(String::from),
                name: p.get("permission").and_then(|x| x.as_str()).map(String::from),
                input: meta,
                replyable: true,
                detail: patterns,
            });
        }
        "permission.replied" => out.push(ChannelEvent::ApprovalResolved {
            request_id: p
                .get("requestID")
                .or_else(|| p.get("permissionID"))
                .and_then(|x| x.as_str())
                .map(String::from),
        }),
        _ => {}
    }
    out
}

/// OpenCode 无头模式启动参数：SSE 连上后若无已有会话则主动建线（`POST /session` 或 `POST /api/session`），
/// 若为接回则核实会话存在；同时保留模型/只讨论元数据供 `NativeConfig`、内联热切与 `/compact` 使用
#[derive(Clone, Debug, Default)]
pub(crate) struct OpenCodeHeadlessBoot {
    pub resume_session_id: Option<String>,
    pub discuss: bool,
    pub provider_id: Option<String>,
    pub model_id: Option<String>,
    pub available_models: Vec<String>,
}

/// OpenCode 按需挂 TUI 所需的全部启动材料（存入 PtyEntry，用户切终端或打斜杠 / ! 命令时零重启挂上）
#[derive(Clone)]
pub(crate) struct OpenCodeLazyTuiConfig {
    pub binary: PathBuf,
    pub cwd: String,
    pub is_v2: bool,
    pub server_url: String,
    pub tui_base_args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub env_remove: Vec<String>,
}

/// OpenCode 通道运行时可变状态（当前 provider / 模型 / 可热切模型白名单 / 是否只讨论）
#[derive(Clone, Debug, Default)]
struct OpenCodeRuntime {
    provider_id: Option<String>,
    model_id: Option<String>,
    available_models: Vec<String>,
    discuss: bool,
}

fn opencode_native_config(rt: &OpenCodeRuntime) -> NativeConfigDto {
    NativeConfigDto {
        model: rt.model_id.clone(),
        models: rt.available_models.clone(),
        can_set_model: rt.provider_id.is_some(),
        effort: None,
        effort_options: Vec::new(),
        can_set_effort: false,
    }
}

/// 从 `OPENCODE_CONFIG_CONTENT` 抽出 `(provider_id, model_id, available_models)`：
/// 同网关下的模型清单都注册在 `provider.<pid>.models`，可用于会话内零重启热切模型
pub(crate) fn opencode_parse_inline_config(
    env: &[(String, String)],
) -> (Option<String>, Option<String>, Vec<String>) {
    let Some(raw) = env
        .iter()
        .rev()
        .find(|(k, _)| k == "OPENCODE_CONFIG_CONTENT")
        .map(|(_, v)| v.as_str())
    else {
        return (None, None, Vec::new());
    };
    let Ok(cfg) = serde_json::from_str::<Value>(raw) else {
        return (None, None, Vec::new());
    };
    let (mut provider_id, model_id) = cfg
        .get("model")
        .and_then(Value::as_str)
        .and_then(|s| s.split_once('/'))
        .map(|(p, m)| {
            let p = p.trim();
            let m = m.trim();
            (
                (!p.is_empty()).then(|| p.to_string()),
                (!m.is_empty()).then(|| m.to_string()),
            )
        })
        .unwrap_or((None, None));
    if provider_id.is_none() {
        provider_id = cfg
            .get("provider")
            .and_then(Value::as_object)
            .and_then(|m| m.keys().next().cloned());
    }
    let mut models = Vec::new();
    if let Some(pid) = provider_id.as_deref() {
        if let Some(map) = cfg
            .get("provider")
            .and_then(|p| p.get(pid))
            .and_then(|p| p.get("models"))
            .and_then(Value::as_object)
        {
            for k in map.keys() {
                let k = k.trim();
                if !k.is_empty() && !models.iter().any(|x| x == k) {
                    models.push(k.to_string());
                }
            }
        }
    }
    if let Some(m) = model_id.as_deref() {
        if !models.iter().any(|x| x == m) {
            models.insert(0, m.to_string());
        }
    }
    (provider_id, model_id, models)
}

/// 无头 `opencode serve` 不认 TUI 命令行上的 `--auto` / `--agent plan`：
/// 把权限档与只讨论标记折进 `OPENCODE_CONFIG_CONTENT`（1.x 与 2.x 统一走内联配置）
pub(crate) fn opencode_headless_server_env(
    base_env: &[(String, String)],
    discuss: bool,
    permission_tier: Option<&str>,
) -> Vec<(String, String)> {
    let mut env = base_env.to_vec();
    if !discuss && permission_tier != Some("full") {
        return env;
    }
    let idx = env.iter().rposition(|(k, _)| k == "OPENCODE_CONFIG_CONTENT");
    let mut cfg: Value = idx
        .and_then(|i| serde_json::from_str(&env[i].1).ok())
        .filter(|v: &Value| v.is_object())
        .unwrap_or_else(|| json!({}));
    if discuss {
        // readonly_launch_env 已注入 plan 权限；再补 default_agent=plan，让晚挂 attach 默认也进 plan
        cfg["default_agent"] = json!("plan");
    } else if permission_tier == Some("full") {
        // 等价于 1.x TUI 的 --auto（1.19.6 GET /config 实测认 permission: {"*": "allow"}）
        cfg["permission"] = json!({ "*": "allow" });
    }
    let text = cfg.to_string();
    match idx {
        Some(i) => env[i].1 = text,
        None => env.push(("OPENCODE_CONFIG_CONTENT".into(), text)),
    }
    env
}

/// 拼出 OpenCode 按需挂 TUI 的最终命令行参数：
/// - 1.x：`opencode attach <server_url> --dir <cwd> [--session <sid>]`
/// - 2.x：`opencode [--server <server_url>] [--session <sid>] ...`（剥离冲突的 --standalone / --port / 旧 --session / --prompt）
pub(crate) fn opencode_attach_args(
    cfg: &OpenCodeLazyTuiConfig,
    session_id: Option<&str>,
) -> Vec<String> {
    let sid = session_id.map(str::trim).filter(|s| !s.is_empty());
    if !cfg.is_v2 {
        let mut out = vec![
            "attach".into(),
            cfg.server_url.clone(),
            "--dir".into(),
            cfg.cwd.clone(),
        ];
        if let Some(s) = sid {
            out.push("--session".into());
            out.push(s.to_string());
        }
        return out;
    }
    let mut out = Vec::new();
    let mut i = 0;
    while i < cfg.tui_base_args.len() {
        let a = cfg.tui_base_args[i].as_str();
        let next = cfg.tui_base_args.get(i + 1);
        match a {
            "--standalone" | "--auto" | "--fork" => {
                i += 1;
            }
            "--server" | "--port" | "-s" | "--session" | "--prompt" | "--agent" => {
                i += if next.is_some() { 2 } else { 1 };
            }
            _ => {
                out.push(cfg.tui_base_args[i].clone());
                i += 1;
            }
        }
    }
    out.push("--server".into());
    out.push(cfg.server_url.clone());
    if let Some(s) = sid {
        out.push("--session".into());
        out.push(s.to_string());
    }
    out
}

/// OpenCode 2.x 事件流状态；只跟 TUI 当前这个会话
#[derive(Default)]
pub(crate) struct OpenCode2State {
    session: Option<String>,
    /// 工具调用 id → 名字：`session.tool.called` 不带名字，名字在先到的 `session.tool.input.started` 里
    tool_names: HashMap<String, String>,
    /// 工具调用 id → 参数：2.x 的 permission.asked 只带 action / resources，审批卡的命令与文件从这里补
    tool_inputs: HashMap<String, Value>,
}

/// OpenCode 2.x `/api/event` 的一帧 → 聊天层事件（2.2.5 实录与 `schema/src/session-event.ts`，2026-11-04）。
/// 帧是 `{id, type, data}`；会话事件的 data 带 sessionID，表单（question 工具）在 `data.form.sessionID`
pub(crate) fn map_opencode2(ev: &Value, st: &mut OpenCode2State) -> Vec<ChannelEvent> {
    let mut out = Vec::new();
    let ty = ev.get("type").and_then(Value::as_str).unwrap_or("");
    let d = ev.get("data").cloned().unwrap_or(Value::Null);
    let sid = d
        .get("sessionID")
        .or_else(|| d.pointer("/form/sessionID"))
        .and_then(Value::as_str)
        .map(String::from);
    if ty == "session.created" {
        // 子 agent 的会话带 parentID，不跟
        let child = d.get("parentID").is_some_and(|x| !x.is_null());
        if let (Some(id), false) = (sid, child) {
            st.session = Some(id.clone());
            out.push(ChannelEvent::Session { id, path: None, source: None });
        }
        return out;
    }
    match (&st.session, &sid) {
        (Some(cur), Some(s)) if cur != s => return out,
        // 接着聊旧对话时没有 session.created：从第一条带会话的执行 / 消息事件认出来
        (None, Some(s)) if ty.starts_with("session.") => {
            st.session = Some(s.clone());
            out.push(ChannelEvent::Session { id: s.clone(), path: None, source: None });
        }
        _ => {}
    }
    let str_of = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).map(String::from);
    match ty {
        "session.execution.started" => out.push(ChannelEvent::TurnStart),
        "session.execution.succeeded" => out.push(ChannelEvent::TurnEnd { reason: Some("end_turn".into()) }),
        "session.execution.interrupted" => out.push(ChannelEvent::TurnEnd { reason: Some("cancelled".into()) }),
        "session.execution.failed" => {
            out.push(ChannelEvent::TurnEnd { reason: Some("failed".into()) });
            if let Some(message) = d.pointer("/error/message").and_then(Value::as_str) {
                out.push(ChannelEvent::ErrorDetail(message.to_string()));
            }
        }
        "session.retry.scheduled" => {
            let attempt = d.get("attempt").and_then(Value::as_u64).unwrap_or(1);
            let message = d.pointer("/error/message").and_then(Value::as_str).unwrap_or("连接暂时不可用");
            out.push(ChannelEvent::Retrying(format!("正在重试（第 {attempt} 次）：{message}")));
        }
        "session.text.started" => out.push(ChannelEvent::TextBreak),
        "session.text.delta" => {
            if let Some(t) = str_of(&d, "delta") {
                out.push(ChannelEvent::TextDelta(t));
            }
        }
        "session.reasoning.started" => out.push(ChannelEvent::ThinkingBreak),
        "session.reasoning.delta" => {
            if let Some(t) = str_of(&d, "delta") {
                out.push(ChannelEvent::ThinkingDelta(t));
            }
        }
        "session.tool.input.started" => {
            if let (Some(id), Some(name)) = (str_of(&d, "id"), str_of(&d, "name")) {
                st.tool_names.insert(id, name);
            }
        }
        "session.tool.called" => {
            let call = str_of(&d, "id");
            let name = call.as_ref().and_then(|c| st.tool_names.get(c).cloned()).unwrap_or_default();
            let input = d.get("input").cloned().unwrap_or(Value::Null);
            if let Some(c) = &call {
                st.tool_inputs.insert(c.clone(), input.clone());
            }
            out.push(ChannelEvent::ToolStart { call_id: call, name, input });
        }
        "session.tool.success" | "session.tool.failed" => {
            let call = str_of(&d, "id");
            if let Some(c) = &call {
                st.tool_names.remove(c);
                st.tool_inputs.remove(c);
            }
            out.push(ChannelEvent::ToolEnd { call_id: call });
        }
        "permission.asked" => {
            let resources: Vec<&str> = d
                .get("resources")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            let call = d.pointer("/source/id").and_then(Value::as_str).map(String::from);
            let action = str_of(&d, "action");
            // 卡片要的命令 / 文件：先取这次工具调用的参数，没对上（子 agent、MCP）再按 action 用 resources 拼
            let input = call
                .as_ref()
                .and_then(|c| st.tool_inputs.get(c).cloned())
                .unwrap_or_else(|| match (action.as_deref(), resources.first()) {
                    (Some("shell"), Some(_)) => json!({ "command": resources.join(" ") }),
                    (Some("edit" | "read" | "external_directory"), Some(path)) => json!({ "filePath": path }),
                    _ => d.clone(),
                });
            out.push(ChannelEvent::ApprovalAsked {
                request_id: str_of(&d, "id"),
                call_id: call,
                name: action,
                input,
                replyable: true,
                detail: Some(resources.join("、")).filter(|s| !s.is_empty()),
            });
        }
        "permission.replied" => out.push(ChannelEvent::ApprovalResolved { request_id: str_of(&d, "requestID") }),
        // question 工具在 2.x 是表单：聊天层只提示，回答在终端里做（同 1.x question.asked）
        "form.created" => out.push(ChannelEvent::ApprovalAsked {
            request_id: d.pointer("/form/id").and_then(Value::as_str).map(String::from),
            call_id: None,
            name: Some("question".into()),
            input: d.get("form").cloned().unwrap_or(Value::Null),
            replyable: false,
            detail: d.pointer("/form/title").and_then(Value::as_str).map(String::from),
        }),
        "form.replied" | "form.cancelled" => {
            if let Some(id) = str_of(&d, "id") {
                out.push(ChannelEvent::ApprovalResolved { request_id: Some(id) });
            }
        }
        _ => {}
    }
    out
}

#[derive(Debug, Clone)]
pub(crate) struct CodexPendingApproval {
    pub(crate) rpc_id: Value,
    pub(crate) method: String,
    /// 结构化选项表：(choice_id, 语义分档 allow|allow_always|deny, 是否持久化写规则, 精确回传给 Codex 的 decision JSON)
    pub(crate) options: Vec<(String, &'static str, bool, Value)>,
    /// `item/tool/requestUserInput` 题目键表：(question_id, question_text)，用于把前端表单答案映射到 Codex 协议的 `{ answers: { [id]: { answers: [...] } } }`
    pub(crate) question_keys: Vec<(String, String)>,
}

/// 无头 Codex（按需挂 TUI）：app-server 连上后由 Mesa 主动发 `thread/start` 或 `thread/resume`
#[derive(Debug, Clone, Default)]
pub(crate) struct CodexHeadlessBoot {
    pub(crate) cwd: String,
    pub(crate) model: Option<String>,
    pub(crate) effort: Option<String>,
    /// None = 按本机设置（默认 workspace-write）；Some("discuss" | "ask" | "auto" | "full")
    pub(crate) permission_tier: Option<String>,
    pub(crate) resume_session_id: Option<String>,
}

/// 按需挂载 Codex 远程 TUI 所需的启动材料（挂在 PtyEntry 上，切到终端或发斜杠命令时再现起 TUI）
#[derive(Clone)]
pub(crate) struct CodexLazyTuiConfig {
    pub(crate) binary: PathBuf,
    pub(crate) cwd: String,
    pub(crate) port: u16,
    /// 不含 `resume <id>` 与 `--remote ...` 的 TUI 基础参数
    pub(crate) tui_base_args: Vec<String>,
    pub(crate) env: Vec<(String, String)>,
    pub(crate) env_remove: Vec<String>,
}

/// 供 `pty_attach_codex_tui` 读取的 Codex 线程挂载快照
#[derive(Debug, Clone, Default)]
pub(crate) struct CodexAttachState {
    pub(crate) thread_id: Option<String>,
    pub(crate) has_rollout: bool,
    pub(crate) current_model: Option<String>,
    pub(crate) current_effort: Option<String>,
    pub(crate) current_permission: Option<String>,
}

/// Codex app-server 的一条消息（通知 / 服务端请求 / 对我们请求的响应）
#[derive(Default)]
pub(crate) struct CodexState {
    /// 加入的线程（TUI 的主线程；子 agent 的线程不跟）
    thread: Option<String>,
    /// 已认定要跟的线程（thread/started 或已加载列表里认出）
    joined: bool,
    /// thread/resume 成功、开始收这条线程的条目事件与审批请求。新线程在第一条消息前没有 rollout，
    /// 这时 resume 会报「no rollout found」——等线程转为 active 再订一次（resume 会重放挂着的审批）
    subscribed: bool,
    /// 无头模式启动参数：收到 initialize 回包后取走并发出 thread/start 或 thread/resume
    boot: Option<CodexHeadlessBoot>,
    /// 正在等待 boot_start / boot_resume 回包：期间忽略并发到达的 thread/started，防止覆盖 calls 表
    boot_pending: bool,
    /// 当前线程是否已有落盘 rollout（resume 起步或发过首轮后置 true）；
    /// 为 false 时按需挂 TUI 不带 `resume <tid>`（避免 0 轮空白线程报 no rollout found）
    has_rollout: bool,
    /// 0 轮空白线程按需挂起全新 TUI 后置 true：等 TUI 建出新主线程时切过去接管
    awaiting_tui_takeover: bool,
    /// 线程当前生效的模型 / 思考档 / 权限档（启动或热切后同步，用于 NativeConfig 与按需挂 TUI 对齐）
    current_model: Option<String>,
    current_effort: Option<String>,
    current_permission: Option<String>,
    /// 本线程是否已下发过 Codex `collaborationMode: plan`（切出「先出方案」时据此下发 `mode: default` 复位）
    plan_mode_applied: bool,
    /// 口径 C（papers/ 预授权可写目录）：`thread/settings/update` 切回 workspaceWrite 时一并带上，不丢预授权
    writable_roots: Vec<String>,
    /// 未答的服务端请求：字符串化 id → (原 id, 方法, 可选结构化决策映射)
    pending: HashMap<String, CodexPendingApproval>,
    /// 我们发出的请求 id → 用途
    calls: HashMap<i64, &'static str>,
    next_id: i64,
    /// 推理条目里出过摘要的：它的原始推理增量不再拼进思考摘要（两路混在一起读不通）
    summarized: std::collections::HashSet<String>,
    /// 正在跑的回合 id（turn/started 或我们发起的 turn/start 回包记、turn/completed 清）：原生模式从聊天层停止时要带
    turn: Option<String>,
    /// 等回包的请求（原生模式经通道发消息 / 停止）：请求 id → 回包整条送到这里
    waiters: HashMap<i64, std::sync::mpsc::Sender<Value>>,
    /// 私有 app-server 的本机监听口与能力令牌（供侧边提问复用同一常驻服务发起 ephemeral 只读分叉）
    server_endpoint: Option<(u16, String)>,
}

fn codex_native_config(st: &CodexState) -> NativeConfigDto {
    NativeConfigDto {
        model: st.current_model.clone(),
        models: Vec::new(),
        can_set_model: true,
        effort: st.current_effort.clone(),
        effort_options: Vec::new(),
        can_set_effort: true,
    }
}

/// 无头 Codex 建线 / 接回请求：按启动参数里的权限档与模型组装 `thread/start` 或 `thread/resume`
fn codex_boot_request(boot: &CodexHeadlessBoot) -> (&'static str, Value, &'static str) {
    let mut params = serde_json::Map::new();
    params.insert("cwd".into(), json!(boot.cwd));
    if let Some(m) = boot.model.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        params.insert("model".into(), json!(m));
    }
    match boot.permission_tier.as_deref().map(str::trim) {
        Some("discuss") => {
            params.insert("approvalPolicy".into(), json!("on-request"));
            params.insert("approvalsReviewer".into(), json!("user"));
            params.insert("sandbox".into(), json!("read-only"));
        }
        Some("ask") => {
            params.insert("approvalPolicy".into(), json!("on-request"));
            params.insert("approvalsReviewer".into(), json!("user"));
            params.insert("sandbox".into(), json!("workspace-write"));
        }
        Some("auto") => {
            params.insert("approvalPolicy".into(), json!("on-request"));
            params.insert("approvalsReviewer".into(), json!("auto_review"));
            params.insert("sandbox".into(), json!("workspace-write"));
        }
        Some("full") => {
            params.insert("approvalPolicy".into(), json!("never"));
            params.insert("approvalsReviewer".into(), json!("user"));
            params.insert("sandbox".into(), json!("danger-full-access"));
        }
        _ => {
            // 按本机设置：保留 Mesa 默认 workspace-write 沙箱（与 agent_specs sandbox_args 一致），
            // 不覆写 approvalPolicy / approvalsReviewer，交给用户自己的 config.toml
            params.insert("sandbox".into(), json!("workspace-write"));
        }
    }
    if let Some(sid) = boot
        .resume_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        params.insert("threadId".into(), json!(sid));
        ("thread/resume", Value::Object(params), "boot_resume")
    } else {
        params.insert("threadSource".into(), json!("user"));
        ("thread/start", Value::Object(params), "boot_start")
    }
}

/// Codex `thread/settings/update` 的权限档补丁（不含 threadId）
fn codex_permission_settings(tier: &str, writable_roots: &[String]) -> Result<Value, String> {
    let ws_policy = || {
        if writable_roots.is_empty() {
            json!({ "type": "workspaceWrite" })
        } else {
            json!({ "type": "workspaceWrite", "writableRoots": writable_roots })
        }
    };
    match tier.trim() {
        "discuss" => Ok(json!({
            "approvalPolicy": "on-request",
            "approvalsReviewer": "user",
            "sandboxPolicy": { "type": "readOnly" },
        })),
        "ask" => Ok(json!({
            "approvalPolicy": "on-request",
            "approvalsReviewer": "user",
            "sandboxPolicy": ws_policy(),
        })),
        "auto" => Ok(json!({
            "approvalPolicy": "on-request",
            "approvalsReviewer": "auto_review",
            "sandboxPolicy": ws_policy(),
        })),
        "full" => Ok(json!({
            "approvalPolicy": "never",
            "approvalsReviewer": "user",
            "sandboxPolicy": { "type": "dangerFullAccess" },
        })),
        other => Err(format!("Codex 不支持的权限档：{other}")),
    }
}

/// 为 Codex 组装 `collaborationMode`（`discuss` → `"plan"`，其他可写档 → `"default"`）。
/// Codex 协议要求 `settings.model` 非空字符串；模型尚未确定时返回 None，避免发非法载荷。
fn codex_collaboration_mode(
    permission_tier: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
) -> Option<Value> {
    let mode = match permission_tier.map(str::trim) {
        Some("discuss") => "plan",
        Some("ask" | "auto" | "full") => "default",
        _ => return None,
    };
    let model = model.map(str::trim).filter(|s| !s.is_empty())?;
    let reasoning_effort = effort
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("default"))
        .map(|s| if s.eq_ignore_ascii_case("off") { "none" } else { s });
    Some(json!({
        "mode": mode,
        "settings": {
            "model": model,
            "reasoning_effort": reasoning_effort,
            "developer_instructions": Value::Null,
        }
    }))
}

/// 旧版 Codex app-server 不认识实验字段 `collaborationMode` 时用于自动降级重试（避免破坏基础权限/回合请求）
fn codex_rejects_collaboration_mode(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("collaborationmode")
        || lower.contains("collaboration_mode")
        || lower.contains("unknown field")
        || lower.contains("invalid params")
        || lower.contains("experimental")
}

/// 为按需挂载的 Codex 远程 TUI 拼出最终命令行参数：
/// - `has_rollout == true` 且已有 `thread_id`：走 `resume <tid> --remote ...`，剔除远程 resume 拒收的权限/沙箱与旧模型参数，
///   保留更新检查关闭项与最新的思考档（若热切过）让 TUI 底栏一致；
/// - `has_rollout == false`（0 轮空白线程尚未落盘 rollout，直接 resume 会报 no rollout found）：
///   不带 `resume`，让 TUI 在同一个 app-server 上开出新主线程，并将当前已热切的模型 / 思考档 / 权限档对齐进去
pub(crate) fn codex_attach_args(
    cfg: &CodexLazyTuiConfig,
    thread_id: Option<&str>,
    has_rollout: bool,
    current_model: Option<&str>,
    current_effort: Option<&str>,
    current_permission: Option<&str>,
) -> Vec<String> {
    let mut out = Vec::new();
    let use_resume = has_rollout && thread_id.is_some_and(|s| !s.trim().is_empty());
    if use_resume {
        out.push("resume".into());
        out.push(thread_id.unwrap().trim().to_string());
    }
    out.push("--remote".into());
    out.push(format!("ws://127.0.0.1:{}", cfg.port));
    out.push("--remote-auth-token-env".into());
    out.push("CCODE_CODEX_TOKEN".into());

    let eff_set = current_effort.is_some();
    let eff = current_effort
        .map(str::trim)
        .filter(|e| !e.is_empty() && !e.eq_ignore_ascii_case("default"))
        .map(|e| if e.eq_ignore_ascii_case("off") { "none" } else { e });
    let model = current_model.map(str::trim).filter(|m| !m.is_empty());
    let perm = current_permission.map(str::trim).filter(|p| !p.is_empty());

    let is_effort_cfg = |v: &str| v.split('=').next().map(str::trim) == Some("model_reasoning_effort");
    let mut i = 0;
    while i < cfg.tui_base_args.len() {
        let a = cfg.tui_base_args[i].as_str();
        let next = cfg.tui_base_args.get(i + 1);
        match a {
            "resume" | "fork" if i == 0 => {
                i += if next.is_some() { 2 } else { 1 };
                continue;
            }
            "--remote" | "--remote-auth-token-env" => {
                i += if next.is_some() { 2 } else { 1 };
                continue;
            }
            "-s" | "--sandbox" | "-a" | "--ask-for-approval" if use_resume || perm.is_some() => {
                i += if next.is_some() { 2 } else { 1 };
                continue;
            }
            "--approve-for-me" | "--dangerously-bypass-approvals-and-sandbox"
                if use_resume || perm.is_some() =>
            {
                i += 1;
                continue;
            }
            "-m" | "--model" if use_resume || model.is_some() => {
                i += if next.is_some() { 2 } else { 1 };
                continue;
            }
            "-c" | "--config" if next.is_some_and(|v| is_effort_cfg(v)) && eff_set => {
                i += 2;
                continue;
            }
            _ => {
                out.push(cfg.tui_base_args[i].clone());
                i += 1;
            }
        }
    }

    if !use_resume {
        if let Some(m) = model {
            out.push("-m".into());
            out.push(m.to_string());
        }
        if let Some(p) = perm {
            match p {
                "discuss" => out.extend(["-s".into(), "read-only".into()]),
                "ask" => out.extend(["-s".into(), "workspace-write".into(), "-a".into(), "on-request".into()]),
                "auto" => out.extend(["-s".into(), "workspace-write".into(), "--approve-for-me".into()]),
                "full" => out.extend(["-a".into(), "never".into(), "-s".into(), "danger-full-access".into()]),
                _ => {}
            }
        }
    }
    if let Some(e) = eff {
        out.push("-c".into());
        out.push(format!("model_reasoning_effort=\"{e}\""));
    }
    out
}

fn codex_extract_model(args: &[String]) -> Option<String> {
    let mut i = 0;
    while i < args.len() {
        if matches!(args[i].as_str(), "-m" | "--model") {
            if let Some(v) = args.get(i + 1).map(|s| s.trim()).filter(|s| !s.is_empty()) {
                return Some(v.to_string());
            }
            i += 2;
            continue;
        }
        i += 1;
    }
    None
}

fn codex_extract_effort(args: &[String]) -> Option<String> {
    let mut i = 0;
    while i < args.len() {
        if matches!(args[i].as_str(), "-c" | "--config") {
            if let Some(v) = args.get(i + 1) {
                if let Some((k, val)) = v.split_once('=') {
                    if k.trim() == "model_reasoning_effort" {
                        let clean = val.trim().trim_matches('"').trim_matches('\'').trim();
                        if !clean.is_empty() {
                            return Some(clean.to_string());
                        }
                    }
                }
            }
            i += 2;
            continue;
        }
        i += 1;
    }
    None
}

/// 剥掉 `split_codex_args` 自动插进 TUI 参数里的 `resume <id>` / `--remote ...` / `--remote-auth-token-env ...`
fn strip_codex_remote_and_resume(args: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(args.len());
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        let next = args.get(i + 1);
        match a {
            "resume" | "fork" if i == 0 => {
                i += if next.is_some() { 2 } else { 1 };
            }
            "--remote" | "--remote-auth-token-env" => {
                i += if next.is_some() { 2 } else { 1 };
            }
            _ => {
                out.push(args[i].clone());
                i += 1;
            }
        }
    }
    out
}

impl CodexState {
    fn call(&mut self, method: &str, params: Value, purpose: &'static str) -> Value {
        self.next_id += 1;
        self.calls.insert(self.next_id, purpose);
        json!({ "jsonrpc": "2.0", "id": self.next_id, "method": method, "params": params })
    }
}

fn rpc_id_key(id: &Value) -> String {
    match id {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

/// 把 Codex `execpolicy_amendment` 的 argv 剥掉外层 shell 包装（zsh -lc / pwsh -Command / cmd /c）给人看
fn format_codex_execpolicy_prefix(tokens: &[String]) -> String {
    let raw = if tokens.len() >= 3 {
        let exe = Path::new(&tokens[0])
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&tokens[0])
            .to_ascii_lowercase();
        let stem = exe.strip_suffix(".exe").unwrap_or(&exe);
        match stem {
            "sh" | "bash" | "zsh" | "dash" | "fish"
                if matches!(tokens[1].as_str(), "-c" | "-lc" | "-cl") =>
            {
                tokens[2..].join(" ")
            }
            "pwsh" | "powershell" => {
                let mut i = 1;
                let mut inner = None;
                while i + 1 < tokens.len() {
                    let arg = tokens[i].to_ascii_lowercase();
                    if matches!(arg.as_str(), "-command" | "-c") {
                        inner = Some(tokens[i + 1..].join(" "));
                        break;
                    }
                    if arg == "-executionpolicy" && i + 2 < tokens.len() {
                        i += 2;
                    } else if arg.starts_with('-') {
                        i += 1;
                    } else {
                        break;
                    }
                }
                inner.unwrap_or_else(|| join_command_tokens(tokens))
            }
            "cmd" => {
                let mut i = 1;
                let mut inner = None;
                while i + 1 < tokens.len() {
                    let arg = tokens[i].to_ascii_lowercase();
                    if arg == "/c" {
                        inner = Some(tokens[i + 1..].join(" "));
                        break;
                    }
                    if matches!(arg.as_str(), "/d" | "/s" | "/q") {
                        i += 1;
                    } else {
                        break;
                    }
                }
                inner.unwrap_or_else(|| join_command_tokens(tokens))
            }
            _ => join_command_tokens(tokens),
        }
    } else {
        join_command_tokens(tokens)
    };
    let clean = crate::sessions::redact_sensitive_text(raw.trim());
    clean.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn join_command_tokens(tokens: &[String]) -> String {
    tokens
        .iter()
        .map(|t| {
            if t.chars().any(char::is_whitespace) && !(t.starts_with('"') && t.ends_with('"')) {
                format!("\"{t}\"")
            } else {
                t.clone()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn codex_network_detail(params: &Value, reason: Option<String>) -> Option<String> {
    let ctx = params.get("networkApprovalContext")?;
    let host = ctx.get("host").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())?;
    let proto = ctx.get("protocol").and_then(Value::as_str).map(str::trim).unwrap_or("");
    let target = if proto.is_empty() {
        host.to_string()
    } else {
        format!("{proto}://{host}")
    };
    match reason {
        Some(r) if !r.trim().is_empty() => {
            if r.contains(host) {
                Some(r)
            } else {
                Some(format!("{r}（访问 {target}）"))
            }
        }
        _ => Some(format!("访问 {target}")),
    }
}

/// 把 Codex `availableDecisions` 逐项映射成聊天层结构化按钮 + 后端精确回传表；
/// 遇到未知决策形态返回 None（前端保留旧兜底，不吞掉未知选项）
fn codex_choices_from_decisions(
    decisions: &[Value],
    grant_root: Option<&str>,
) -> Option<(Vec<ApprovalChoiceDto>, Vec<(String, &'static str, bool, Value)>)> {
    if decisions.is_empty() {
        return None;
    }
    let has_decline = decisions.iter().any(|d| d.as_str() == Some("decline"));
    let has_cancel = decisions.iter().any(|d| d.as_str() == Some("cancel"));
    let has_both_deny = has_decline && has_cancel;

    let mut dtos = Vec::with_capacity(decisions.len());
    let mut entries = Vec::with_capacity(decisions.len());

    for (idx, d) in decisions.iter().enumerate() {
        let id = format!("codex:{idx}");
        if let Some(s) = d.as_str() {
            match s {
                "accept" => {
                    dtos.push(ApprovalChoiceDto {
                        id: id.clone(),
                        label: "允许".into(),
                        kind: "allow",
                        persistent: false,
                        title: Some("只允许这一次，下次同类操作还会问你".into()),
                        receipt: Some("已允许这一次，等它接着做".into()),
                        primary: true,
                    });
                    entries.push((id, "allow", false, d.clone()));
                }
                "acceptForSession" => {
                    let (label, title) = match grant_root.map(str::trim).filter(|g| !g.is_empty()) {
                        Some(root) => {
                            let safe_root = crate::sessions::redact_sensitive_text(root);
                            (
                                "本会话允许改此目录".into(),
                                format!("这段对话里允许修改 {safe_root} 下的文件；关掉这段对话后失效，不改 Codex 的规则文件"),
                            )
                        }
                        None => (
                            "本会话都允许".into(),
                            "这段对话里同类操作不再问你；关掉这段对话后失效，不改 Codex 的规则文件".into(),
                        ),
                    };
                    dtos.push(ApprovalChoiceDto {
                        id: id.clone(),
                        label,
                        kind: "allow_always",
                        persistent: false,
                        title: Some(title),
                        receipt: Some("已允许，这段对话里同类操作不再问".into()),
                        primary: false,
                    });
                    entries.push((id, "allow_always", false, d.clone()));
                }
                "decline" => {
                    dtos.push(ApprovalChoiceDto {
                        id: id.clone(),
                        label: if has_both_deny { "拒绝，让它换个办法" } else { "拒绝" }.into(),
                        kind: "deny",
                        persistent: false,
                        title: Some("不让它执行，这一轮不中断，它会换个办法接着做".into()),
                        receipt: Some("已拒绝，它会换个办法".into()),
                        primary: false,
                    });
                    entries.push((id, "deny", false, d.clone()));
                }
                "cancel" => {
                    dtos.push(ApprovalChoiceDto {
                        id: id.clone(),
                        label: if has_both_deny { "拒绝并停下这一轮" } else { "拒绝" }.into(),
                        kind: "deny",
                        persistent: false,
                        title: Some("不让它执行，并立即停下这一轮，你可以重新告诉它怎么做".into()),
                        receipt: Some("已拒绝并中断这一轮".into()),
                        primary: false,
                    });
                    entries.push((id, "deny", false, d.clone()));
                }
                _ => return None,
            }
            continue;
        }
        if let Some(obj) = d.as_object() {
            if let Some(amend) = obj
                .get("acceptWithExecpolicyAmendment")
                .and_then(|v| v.get("execpolicy_amendment"))
                .and_then(Value::as_array)
            {
                let tokens: Vec<String> = amend
                    .iter()
                    .filter_map(Value::as_str)
                    .map(String::from)
                    .collect();
                let full = format_codex_execpolicy_prefix(&tokens);
                if full.is_empty() {
                    return None;
                }
                let short = truncate_chars(&full, 44);
                dtos.push(ApprovalChoiceDto {
                    id: id.clone(),
                    label: format!("同类命令不再问：{short}"),
                    kind: "allow_always",
                    persistent: true,
                    title: Some(format!(
                        "允许这次，并把命令前缀规则 `{full}` 写入 Codex 本机规则；以后匹配该前缀的命令不再问你"
                    )),
                    receipt: Some("已允许，并记住这条命令前缀规则".into()),
                    primary: false,
                });
                entries.push((id, "allow_always", true, d.clone()));
                continue;
            }
            if let Some(net) = obj
                .get("applyNetworkPolicyAmendment")
                .and_then(|v| v.get("network_policy_amendment"))
                .and_then(Value::as_object)
            {
                let host = net.get("host").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())?;
                let action = net.get("action").and_then(Value::as_str)?;
                let safe_host = crate::sessions::redact_sensitive_text(host);
                match action {
                    "allow" => {
                        dtos.push(ApprovalChoiceDto {
                            id: id.clone(),
                            label: format!("始终允许访问 {safe_host}"),
                            kind: "allow_always",
                            persistent: true,
                            title: Some(format!(
                                "允许这次，并将 {safe_host} 写入 Codex 网络允许规则；以后访问该域名不再问你"
                            )),
                            receipt: Some(format!("已允许，并记住允许访问 {safe_host}")),
                            primary: false,
                        });
                        entries.push((id, "allow_always", true, d.clone()));
                        continue;
                    }
                    "deny" => {
                        dtos.push(ApprovalChoiceDto {
                            id: id.clone(),
                            label: format!("始终禁止访问 {safe_host}"),
                            kind: "deny",
                            persistent: true,
                            title: Some(format!(
                                "拒绝这次，并将 {safe_host} 写入 Codex 网络禁止规则；以后访问该域名会自动拦截"
                            )),
                            receipt: Some(format!("已拒绝，并记住禁止访问 {safe_host}")),
                            primary: false,
                        });
                        entries.push((id, "deny", true, d.clone()));
                        continue;
                    }
                    _ => return None,
                }
            }
        }
        return None;
    }

    // 确认至少有允许项；避免异常空表误锁死原生卡
    if dtos.is_empty() {
        return None;
    }
    Some((dtos, entries))
}

fn codex_command_approval_choices(
    params: &Value,
) -> (Vec<ApprovalChoiceDto>, Vec<(String, &'static str, bool, Value)>) {
    if let Some(arr) = params.get("availableDecisions").and_then(Value::as_array) {
        if !arr.is_empty() {
            return codex_choices_from_decisions(arr, None).unwrap_or_default();
        }
    }
    // 兼容未下发 availableDecisions 的旧版 Codex：从稳定协议字段合成完整选项
    let mut synthesized: Vec<Value> = vec![json!("accept")];
    if let Some(amend) = params
        .get("proposedExecpolicyAmendment")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
    {
        synthesized.push(json!({
            "acceptWithExecpolicyAmendment": { "execpolicy_amendment": amend }
        }));
    }
    let mut net_denies = Vec::new();
    if let Some(nets) = params
        .get("proposedNetworkPolicyAmendments")
        .and_then(Value::as_array)
    {
        for item in nets {
            let Some(host) = item.get("host").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) else {
                continue;
            };
            match item.get("action").and_then(Value::as_str) {
                Some("allow") => synthesized.push(json!({
                    "applyNetworkPolicyAmendment": {
                        "network_policy_amendment": { "host": host, "action": "allow" }
                    }
                })),
                Some("deny") => net_denies.push(json!({
                    "applyNetworkPolicyAmendment": {
                        "network_policy_amendment": { "host": host, "action": "deny" }
                    }
                })),
                _ => {}
            }
        }
    }
    synthesized.push(json!("decline"));
    synthesized.extend(net_denies);
    codex_choices_from_decisions(&synthesized, None).unwrap_or_default()
}

fn codex_file_change_approval_choices(
    params: &Value,
) -> (Vec<ApprovalChoiceDto>, Vec<(String, &'static str, bool, Value)>) {
    let grant_root = params.get("grantRoot").and_then(Value::as_str);
    if let Some(arr) = params.get("availableDecisions").and_then(Value::as_array) {
        if !arr.is_empty() {
            return codex_choices_from_decisions(arr, grant_root).unwrap_or_default();
        }
    }
    let defaults = [json!("accept"), json!("acceptForSession"), json!("decline")];
    codex_choices_from_decisions(&defaults, grant_root).unwrap_or_default()
}

fn codex_resolve_decision(pending: &CodexPendingApproval, decision: &str) -> Result<Value, String> {
    if let Some((_, _, _, payload)) = pending.options.iter().find(|(id, _, _, _)| id == decision) {
        return Ok(payload.clone());
    }
    match decision {
        "allow" => Ok(pending
            .options
            .iter()
            .find(|(_, kind, _, _)| *kind == "allow")
            .map(|(_, _, _, v)| v.clone())
            .unwrap_or_else(|| json!("accept"))),
        "allow_always" => Ok(pending
            .options
            .iter()
            .find(|(_, kind, _, _)| *kind == "allow_always")
            .map(|(_, _, _, v)| v.clone())
            .unwrap_or_else(|| json!("acceptForSession"))),
        "deny" => Ok(pending
            .options
            .iter()
            .find(|(_, kind, persistent, v)| *kind == "deny" && !*persistent && v.as_str() == Some("decline"))
            .or_else(|| {
                pending
                    .options
                    .iter()
                    .find(|(_, kind, persistent, _)| *kind == "deny" && !*persistent)
            })
            .map(|(_, _, _, v)| v.clone())
            .unwrap_or_else(|| json!("decline"))),
        _ => Err(format!("不认识的选择: {decision}")),
    }
}

/// 解析 Codex `item/tool/requestUserInput` 的题目表：要求至少有一道带非空 `id` 与 `question` 的题目，
/// 才能在聊天层渲染原生提问表单并按协议映射 `{ answers: { [id]: { answers: [...] } } }` 回传；否则返回 None 退回终端兜底。
fn codex_request_user_input_questions(params: &Value) -> Option<(Value, Vec<(String, String)>)> {
    let arr = params.get("questions").and_then(Value::as_array)?;
    let mut normalized = Vec::new();
    let mut keys = Vec::new();
    for item in arr.iter().take(20) {
        let Some(obj) = item.as_object() else { continue };
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let question = obj
            .get("question")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let (Some(id), Some(question)) = (id, question) else { continue };

        let mut q = serde_json::Map::new();
        q.insert("id".into(), json!(id));
        q.insert("question".into(), json!(question));
        if let Some(h) = obj.get("header").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            q.insert("header".into(), json!(h));
        }
        if let Some(is_other) = obj.get("isOther").and_then(Value::as_bool) {
            q.insert("isOther".into(), json!(is_other));
        }
        if let Some(is_secret) = obj.get("isSecret").and_then(Value::as_bool) {
            q.insert("isSecret".into(), json!(is_secret));
        }
        let options: Vec<Value> = obj
            .get("options")
            .and_then(Value::as_array)
            .map(|opts| {
                opts.iter()
                    .take(20)
                    .filter_map(|o| {
                        if let Some(s) = o.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                            return Some(json!({ "label": s }));
                        }
                        let label = o
                            .get("label")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())?;
                        let mut opt = serde_json::Map::new();
                        opt.insert("label".into(), json!(label));
                        if let Some(desc) = o
                            .get("description")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            opt.insert("description".into(), json!(desc));
                        }
                        Some(Value::Object(opt))
                    })
                    .collect()
            })
            .unwrap_or_default();
        q.insert("options".into(), Value::Array(options));
        normalized.push(Value::Object(q));
        keys.push((id.to_string(), question.to_string()));
    }
    if keys.is_empty() {
        return None;
    }
    Some((Value::Array(normalized), keys))
}

/// 组装 Codex `item/tool/requestUserInput` 的 JSON-RPC 回包 `ToolRequestUserInputResponse`。
/// 用户取消/跳过（`decision == "deny"`）回 `{ "answers": {} }`，Codex 协议约定无答案时由模型按最佳判断继续推进。
fn codex_request_user_input_result(
    pending: &CodexPendingApproval,
    decision: &str,
    answers: Option<&Value>,
) -> Value {
    if decision == "deny" {
        return json!({ "answers": {} });
    }
    let mut mapped = serde_json::Map::new();
    if let Some(obj) = answers.and_then(Value::as_object) {
        for (qid, qtext) in &pending.question_keys {
            let raw = obj.get(qid).or_else(|| obj.get(qtext));
            let vals: Vec<String> = match raw {
                Some(Value::String(s)) => {
                    let t = s.trim();
                    if t.is_empty() { Vec::new() } else { vec![t.to_string()] }
                }
                Some(Value::Array(arr)) => arr
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .collect(),
                _ => Vec::new(),
            };
            if !vals.is_empty() {
                mapped.insert(qid.clone(), json!({ "answers": vals }));
            }
        }
    }
    json!({ "answers": mapped })
}

/// 返回（事件，要发出去的消息）
pub(crate) fn map_codex(msg: &Value, st: &mut CodexState) -> (Vec<ChannelEvent>, Vec<Value>) {
    let mut out = Vec::new();
    let mut send = Vec::new();
    let method = msg.get("method").and_then(|x| x.as_str());
    let params = msg.get("params").cloned().unwrap_or(Value::Null);
    let thread_of = |p: &Value| {
        p.get("threadId")
            .and_then(|x| x.as_str())
            .map(String::from)
    };
    let ours = |st: &CodexState, p: &Value| match (&st.thread, thread_of(p)) {
        (Some(t), Some(x)) => *t == x,
        (Some(_), None) => true,
        (None, _) => false,
    };
    let join = |st: &mut CodexState, id: String, path: Option<String>, out: &mut Vec<ChannelEvent>, send: &mut Vec<Value>| {
        st.calls.clear();
        st.pending.clear();
        st.summarized.clear();
        st.subscribed = false;
        st.plan_mode_applied = false;
        st.turn = None;
        st.thread = Some(id.clone());
        st.joined = true;
        out.push(ChannelEvent::Session {
            id: id.clone(),
            path,
            source: None,
        });
        send.push(st.call("thread/resume", json!({ "threadId": id }), "resume"));
    };
    match (method, msg.get("id")) {
        // 对我们请求的响应
        (None, Some(id)) => {
            if let Some(tx) = id.as_i64().and_then(|n| st.waiters.remove(&n)) {
                let _ = tx.send(msg.clone());
            }
            let purpose = id.as_i64().and_then(|n| st.calls.remove(&n));
            if purpose == Some("initialize") {
                if let Some(boot) = st.boot.take() {
                    let (boot_method, boot_params, boot_purpose) = codex_boot_request(&boot);
                    st.boot_pending = true;
                    send.push(st.call(boot_method, boot_params, boot_purpose));
                }
            }
            if matches!(purpose, Some("boot_start" | "boot_resume")) {
                st.boot_pending = false;
                if let Some(err) = msg.get("error") {
                    let detail = err
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("Codex 服务初始化会话失败");
                    out.push(ChannelEvent::NativeFallback {
                        kind: "compat",
                        reason: format!("Codex 无头连接失败（{detail}），已改用终端模式重开"),
                    });
                } else if let Some(res) = msg.get("result") {
                    let tid = res
                        .pointer("/thread/id")
                        .and_then(Value::as_str)
                        .map(String::from);
                    let path = res
                        .pointer("/thread/path")
                        .and_then(Value::as_str)
                        .map(String::from);
                    let model = res
                        .get("model")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from);
                    let effort = res
                        .get("reasoningEffort")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from);
                    if let Some(tid) = tid {
                        st.thread = Some(tid.clone());
                        st.joined = true;
                        st.subscribed = true;
                        st.plan_mode_applied = false;
                        st.has_rollout = purpose == Some("boot_resume");
                        st.awaiting_tui_takeover = false;
                        if model.is_some() {
                            st.current_model = model;
                        }
                        if effort.is_some() {
                            st.current_effort = effort;
                        }
                        out.push(ChannelEvent::Session {
                            id: tid,
                            path,
                            source: Some(
                                if purpose == Some("boot_resume") {
                                    "resume"
                                } else {
                                    "startup"
                                }
                                .into(),
                            ),
                        });
                        out.push(ChannelEvent::NativeConfig(codex_native_config(st)));
                    } else {
                        out.push(ChannelEvent::NativeFallback {
                            kind: "compat",
                            reason: "Codex 服务未返回有效线程编号，已改用终端模式重开".into(),
                        });
                    }
                }
            }
            if purpose == Some("loaded") && st.thread.is_none() {
                let first = msg
                    .get("result")
                    .and_then(|r| r.get("data"))
                    .and_then(|d| d.as_array())
                    .and_then(|a| a.first())
                    .and_then(|x| x.as_str().map(String::from).or_else(|| {
                        x.get("id").and_then(|i| i.as_str()).map(String::from)
                    }));
                if let Some(t) = first {
                    join(st, t, None, &mut out, &mut send);
                }
            }
            if purpose == Some("resume") {
                let ok = msg.get("error").is_none();
                st.subscribed = ok;
                if ok {
                    st.has_rollout = true;
                }
                let result = msg.get("result");
                let path = result
                    .and_then(|r| r.get("thread"))
                    .and_then(|t| t.get("path"))
                    .and_then(|x| x.as_str())
                    .map(String::from);
                if let (Some(path), Some(id)) = (path, st.thread.clone()) {
                    out.push(ChannelEvent::Session {
                        id,
                        path: Some(path),
                        source: None,
                    });
                }
                if ok {
                    if let Some(m) = result
                        .and_then(|r| r.get("model"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        st.current_model = Some(m.to_string());
                    }
                    if let Some(e) = result
                        .and_then(|r| r.get("reasoningEffort"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        st.current_effort = Some(e.to_string());
                    }
                    out.push(ChannelEvent::NativeConfig(codex_native_config(st)));
                }
            }
        }
        // 服务端请求（审批）
        (Some(m), Some(id)) => {
            if !ours(st, &params) {
                return (out, send);
            }
            let key = rpc_id_key(id);
            let item = params.get("itemId").and_then(|x| x.as_str()).map(String::from);
            let reason = params.get("reason").and_then(|x| x.as_str()).map(String::from);
            match m {
                "item/tool/requestUserInput" if params.get("isBlocking").and_then(Value::as_bool) != Some(false) => {
                    if let Some((questions, question_keys)) = codex_request_user_input_questions(&params) {
                        st.pending.insert(
                            key.clone(),
                            CodexPendingApproval {
                                rpc_id: id.clone(),
                                method: m.to_string(),
                                options: Vec::new(),
                                question_keys,
                            },
                        );
                        out.push(ChannelEvent::ApprovalAsked {
                            request_id: Some(key.clone()),
                            call_id: item,
                            name: Some("requestUserInput".into()),
                            input: params.clone(),
                            replyable: true,
                            detail: None,
                        });
                        out.push(ChannelEvent::ApprovalQuestions {
                            request_id: key,
                            questions,
                        });
                    } else {
                        st.pending.insert(
                            key.clone(),
                            CodexPendingApproval {
                                rpc_id: id.clone(),
                                method: m.to_string(),
                                options: Vec::new(),
                                question_keys: Vec::new(),
                            },
                        );
                        out.push(ChannelEvent::ApprovalAsked {
                            request_id: Some(key),
                            call_id: item,
                            name: Some("requestUserInput".into()),
                            input: params.clone(),
                            replyable: false,
                            detail: None,
                        });
                    }
                }
                "mcpServer/elicitation/request" => {
                    st.pending.insert(
                        key.clone(),
                        CodexPendingApproval {
                            rpc_id: id.clone(),
                            method: m.to_string(),
                            options: Vec::new(),
                            question_keys: Vec::new(),
                        },
                    );
                    out.push(ChannelEvent::ApprovalAsked { request_id: Some(key), call_id: item,
                        name: Some("elicitation".into()), input: params.clone(), replyable: false, detail: None });
                }
                "item/commandExecution/requestApproval" => {
                    let (choices, options) = codex_command_approval_choices(&params);
                    st.pending.insert(
                        key.clone(),
                        CodexPendingApproval {
                            rpc_id: id.clone(),
                            method: m.to_string(),
                            options,
                            question_keys: Vec::new(),
                        },
                    );
                    let detail = codex_network_detail(&params, reason.clone()).or(reason);
                    let mut input = json!({ "command": params.get("command").cloned().unwrap_or(Value::Null) });
                    if let Some(net) = params.get("networkApprovalContext").filter(|v| !v.is_null()) {
                        input["networkApprovalContext"] = net.clone();
                    }
                    // 先发 ApprovalAsked（可能触发 ensure_running → start_turn 清空旧表），再附 ApprovalChoices
                    out.push(ChannelEvent::ApprovalAsked {
                        request_id: Some(key.clone()),
                        call_id: item,
                        name: Some("commandExecution".into()),
                        input,
                        replyable: true,
                        detail,
                    });
                    if !choices.is_empty() {
                        out.push(ChannelEvent::ApprovalChoices { request_id: key, choices });
                    }
                }
                "item/fileChange/requestApproval" => {
                    let (choices, options) = codex_file_change_approval_choices(&params);
                    st.pending.insert(
                        key.clone(),
                        CodexPendingApproval {
                            rpc_id: id.clone(),
                            method: m.to_string(),
                            options,
                            question_keys: Vec::new(),
                        },
                    );
                    out.push(ChannelEvent::ApprovalAsked {
                        request_id: Some(key.clone()),
                        call_id: item,
                        name: Some("fileChange".into()),
                        input: Value::Null,
                        replyable: true,
                        detail: reason,
                    });
                    if !choices.is_empty() {
                        out.push(ChannelEvent::ApprovalChoices { request_id: key, choices });
                    }
                }
                m if m.ends_with("requestApproval") || m.ends_with("Approval") => {
                    st.pending.insert(
                        key.clone(),
                        CodexPendingApproval {
                            rpc_id: id.clone(),
                            method: m.to_string(),
                            options: Vec::new(),
                            question_keys: Vec::new(),
                        },
                    );
                    out.push(ChannelEvent::ApprovalAsked {
                        request_id: Some(key),
                        call_id: item,
                        name: None,
                        input: Value::Null,
                        replyable: false,
                        detail: reason,
                    })
                }
                _ => {}
            }
        }
        // 通知
        (Some(m), None) => match m {
            "thread/started" => {
                if st.boot_pending {
                    return (out, send);
                }
                let thread = params.get("thread").cloned().unwrap_or(Value::Null);
                let id = thread.get("id").and_then(|x| x.as_str()).map(String::from);
                let is_child = thread.get("parentThreadId").is_some_and(|x| !x.is_null())
                    || thread.get("source").and_then(|s| s.get("subAgent")).is_some();
                let ephemeral = thread.get("ephemeral").and_then(Value::as_bool) == Some(true);
                let source = thread.get("threadSource").and_then(Value::as_str);
                // 私有服务还会发起 thread_title 等后台线程；只跟用户在 TUI 打开的对话。
                // 老版本不报 threadSource 时仅允许初次绑定或 0 轮按需挂 TUI 接管，不能凭一个新根线程猜用户换了对话。
                let foreground = source == Some("user")
                    || (source.is_none() && (st.thread.is_none() || st.awaiting_tui_takeover));
                if let Some(id) = id.filter(|id| !is_child && !ephemeral && foreground && st.thread.as_ref() != Some(id)) {
                    let path = thread.get("path").and_then(|x| x.as_str()).map(String::from);
                    st.awaiting_tui_takeover = false;
                    st.has_rollout = false;
                    join(st, id, path, &mut out, &mut send);
                }
            }
            "serverRequest/resolved" => {
                if let Some(id) = params.get("requestId") {
                    let key = rpc_id_key(id);
                    st.pending.remove(&key);
                    out.push(ChannelEvent::ApprovalResolved {
                        request_id: Some(key),
                    });
                }
            }
            _ if !ours(st, &params) => {}
            "thread/status/changed" => {
                // 订阅前也会广播：用它补回合边界，并在线程开始干活时（rollout 已落盘）再订一次
                match params
                    .get("status")
                    .and_then(|s| s.get("type"))
                    .and_then(|x| x.as_str())
                {
                    Some("active") => {
                        st.has_rollout = true;
                        out.push(ChannelEvent::TurnStart);
                        if !st.subscribed {
                            if let Some(id) = st.thread.clone() {
                                send.push(st.call("thread/resume", json!({ "threadId": id }), "resume"));
                            }
                        }
                    }
                    Some("idle") => out.push(ChannelEvent::TurnEnd {
                        reason: Some("end_turn".into()),
                    }),
                    _ => {}
                }
            }
            "error" => {
                let message = params.pointer("/error/message").and_then(Value::as_str).unwrap_or("这次请求失败");
                if params.get("willRetry").and_then(Value::as_bool) == Some(true) {
                    out.push(ChannelEvent::Retrying(format!("正在重试：{message}")));
                } else {
                    out.push(ChannelEvent::TurnEnd { reason: Some("failed".into()) });
                    out.push(ChannelEvent::ErrorDetail(message.to_string()));
                }
            }
            "turn/started" => {
                st.has_rollout = true;
                st.turn = params.pointer("/turn/id").and_then(Value::as_str).map(String::from);
                out.push(ChannelEvent::TurnStart);
            }
            "turn/completed" => {
                st.turn = None;
                let status = params
                    .get("turn")
                    .and_then(|t| t.get("status"))
                    .and_then(|x| x.as_str())
                    .unwrap_or("completed");
                out.push(ChannelEvent::TurnEnd {
                    reason: Some(if status == "completed" {
                        "end_turn".into()
                    } else {
                        status.to_string()
                    }),
                });
                if let Some(message) = params.pointer("/turn/error/message").and_then(Value::as_str) {
                    out.push(ChannelEvent::ErrorDetail(message.to_string()));
                }
            }
            "item/agentMessage/delta" | "item/plan/delta" => {
                if let Some(d) = params.get("delta").and_then(|x| x.as_str()) {
                    out.push(ChannelEvent::TextDelta(d.to_string()));
                }
            }
            "turn/plan/updated" => {
                if let Some(arr) = params.get("plan").and_then(Value::as_array) {
                    let entries: Vec<ChannelPlanEntryDto> = arr
                        .iter()
                        .filter_map(|step| {
                            let text = step.get("step").and_then(Value::as_str)?.trim();
                            if text.is_empty() {
                                return None;
                            }
                            let status = match step.get("status").and_then(Value::as_str) {
                                Some("completed") => "completed",
                                Some("inProgress") | Some("in_progress") => "in_progress",
                                _ => "pending",
                            };
                            Some(ChannelPlanEntryDto {
                                text: text.to_string(),
                                status: status.to_string(),
                                priority: None,
                            })
                        })
                        .collect();
                    out.push(ChannelEvent::Plan(entries));
                }
            }
            // 推理摘要（`**小标题**` + 一段话；一个推理条目可分几段，每段开头先报 summaryPartAdded）。
            // 摘要没开（或模型不给）时只有原始推理增量（第三方模型经网关常见），拿它兜底
            "item/reasoning/summaryPartAdded" => out.push(ChannelEvent::ThinkingPartBreak),
            "item/reasoning/summaryTextDelta" => {
                if let Some(id) = params.get("itemId").and_then(|x| x.as_str()) {
                    st.summarized.insert(id.to_string());
                }
                if let Some(d) = params.get("delta").and_then(|x| x.as_str()) {
                    out.push(ChannelEvent::ThinkingDelta(d.to_string()));
                }
            }
            "item/reasoning/textDelta" => {
                let summarized = params
                    .get("itemId")
                    .and_then(|x| x.as_str())
                    .is_some_and(|id| st.summarized.contains(id));
                if let (false, Some(d)) = (summarized, params.get("delta").and_then(|x| x.as_str())) {
                    out.push(ChannelEvent::ThinkingDelta(d.to_string()));
                }
            }
            "item/started" | "item/completed" => {
                let item = params.get("item").cloned().unwrap_or(Value::Null);
                let id = item.get("id").and_then(|x| x.as_str()).map(String::from);
                let ty = item.get("type").and_then(|x| x.as_str()).unwrap_or("");
                let started = m == "item/started";
                match ty {
                    "agentMessage" | "plan" if started => out.push(ChannelEvent::TextBreak),
                    "reasoning" if started => out.push(ChannelEvent::ThinkingBreak),
                    "commandExecution" | "fileChange" | "mcpToolCall" | "dynamicToolCall" => {
                        if started {
                            let (name, input) = match ty {
                                "commandExecution" => (
                                    "commandExecution".to_string(),
                                    json!({ "command": item.get("command").cloned().unwrap_or(Value::Null) }),
                                ),
                                "fileChange" => (
                                    "fileChange".to_string(),
                                    json!({ "changes": item.get("changes").cloned().unwrap_or(Value::Null) }),
                                ),
                                _ => (
                                    item.get("tool")
                                        .and_then(|x| x.as_str())
                                        .unwrap_or(ty)
                                        .to_string(),
                                    item.get("arguments").cloned().unwrap_or(Value::Null),
                                ),
                            };
                            out.push(ChannelEvent::ToolStart {
                                call_id: id,
                                name,
                                input,
                            });
                        } else {
                            out.push(ChannelEvent::ToolEnd { call_id: id });
                        }
                    }
                    "contextCompaction" if started => {
                        out.push(ChannelEvent::Notice("正在压缩上下文".into()))
                    }
                    _ => {}
                }
            }
            _ => {}
        },
        (None, None) => {}
    }
    (out, send)
}

// ===== 最小 WebSocket 客户端（Codex app-server；不另引依赖） =====

fn ws_handshake(stream: &mut TcpStream, port: u16, token: &str) -> Result<(), String> {
    use base64::Engine;
    let key = base64::engine::general_purpose::STANDARD.encode(uuid::Uuid::new_v4().as_bytes());
    let req = format!(
        "GET /rpc HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\
         Authorization: Bearer {token}\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
    );
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("握手失败: {e}"))?;
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if head.len() > 8192 {
            return Err("握手响应过长".into());
        }
        stream
            .read_exact(&mut byte)
            .map_err(|e| format!("握手失败: {e}"))?;
        head.push(byte[0]);
    }
    let status = String::from_utf8_lossy(&head);
    if !status.starts_with("HTTP/1.1 101") {
        return Err(format!(
            "握手被拒: {}",
            status.lines().next().unwrap_or_default()
        ));
    }
    Ok(())
}

/// 客户端发帧必须加掩码（RFC 6455 5.3）
pub(crate) fn ws_encode_text(payload: &[u8]) -> Vec<u8> {
    let mask: [u8; 4] = uuid::Uuid::new_v4().as_bytes()[..4].try_into().unwrap();
    let mut frame = vec![0x81u8];
    let n = payload.len();
    if n < 126 {
        frame.push(0x80 | n as u8);
    } else if n < 65536 {
        frame.push(0x80 | 126);
        frame.extend_from_slice(&(n as u16).to_be_bytes());
    } else {
        frame.push(0x80 | 127);
        frame.extend_from_slice(&(n as u64).to_be_bytes());
    }
    frame.extend_from_slice(&mask);
    frame.extend(payload.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
    frame
}

fn ws_send(stream: &Mutex<TcpStream>, msg: &Value) -> Result<(), String> {
    let frame = ws_encode_text(msg.to_string().as_bytes());
    stream
        .lock()
        .map_err(|_| "连接已关闭".to_string())?
        .write_all(&frame)
        .map_err(|e| format!("发送失败: {e}"))
}

/// 读一条完整消息（拼接分片；ping 回 pong；close 返回 None）
pub(crate) fn ws_read_message(
    stream: &mut impl Read,
    pong: &mut dyn FnMut(&[u8]),
) -> std::io::Result<Option<Vec<u8>>> {
    let mut message = Vec::new();
    loop {
        let mut head = [0u8; 2];
        stream.read_exact(&mut head)?;
        let fin = head[0] & 0x80 != 0;
        let op = head[0] & 0x0F;
        let masked = head[1] & 0x80 != 0;
        let mut len = (head[1] & 0x7F) as u64;
        if len == 126 {
            let mut b = [0u8; 2];
            stream.read_exact(&mut b)?;
            len = u16::from_be_bytes(b) as u64;
        } else if len == 127 {
            let mut b = [0u8; 8];
            stream.read_exact(&mut b)?;
            len = u64::from_be_bytes(b);
        }
        if len > 64 * 1024 * 1024 {
            return Err(std::io::Error::other("帧过大"));
        }
        let mut mask = [0u8; 4];
        if masked {
            stream.read_exact(&mut mask)?;
        }
        let mut payload = vec![0u8; len as usize];
        stream.read_exact(&mut payload)?;
        if masked {
            for (i, b) in payload.iter_mut().enumerate() {
                *b ^= mask[i % 4];
            }
        }
        match op {
            0x8 => return Ok(None),
            0x9 => pong(&payload),
            0xA => {}
            _ => {
                message.extend_from_slice(&payload);
                if fin {
                    return Ok(Some(message));
                }
            }
        }
    }
}

// ===== 注册表与生命周期 =====

enum Replier {
    Qwen { input: PathBuf },
    OpenCode { port: u16, password: String },
    /// OpenCode 2.x：Mesa 自起的 `opencode serve` 地址（形如 http://127.0.0.1:端口）
    OpenCode2 { base: String, password: String },
    Codex { stream: Arc<Mutex<TcpStream>> },
    /// 原生模式经桥连回来的 ACP 连接（逐行 JSON-RPC）
    Acp { stream: Arc<Mutex<TcpStream>> },
}

struct Channel {
    /// 进程启动时的标签号（进了 CCODE_TAB_ID 与 hook 命令行，hooks 日志按它过滤，终身不变）
    tab_id: String,
    /// 现在由哪个前端标签持有：快照推给它、按标签查通道也认它。别的标签接回这个活进程时改过去（adopt_for_tab）
    ui_tab: Mutex<String>,
    stop: AtomicBool,
    tracker: Mutex<Tracker>,
    dirty: AtomicBool,
    replier: Mutex<Option<Replier>>,
    codex: Mutex<CodexState>,
    opencode: Mutex<OpenCodeRuntime>,
    acp: Mutex<acp::AcpState>,
    claude: Mutex<claude_native::ClaudeState>,
    sidecar_pid: Mutex<Option<u32>>,
    dir: Option<PathBuf>,
}

fn registry() -> &'static Mutex<HashMap<String, Arc<Channel>>> {
    static REG: OnceLock<Mutex<HashMap<String, Arc<Channel>>>> = OnceLock::new();
    REG.get_or_init(Default::default)
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn channels_root() -> Option<PathBuf> {
    Some(crate::storage::config_root()?.join("chat-channels"))
}

/// 标签号进环境变量与 hook 命令行：只留安全字符（hook 命令按空格切段）
fn sanitize_tab(tab: &str) -> String {
    tab.chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':' | '.'))
        .take(96)
        .collect()
}

/// 目录名以 Mesa 进程号开头：同一配置目录可能同时有打包版和 Mesa Dev 两个实例，启动清理只收已经不在的进程留下的
fn private_dir(tab: &str) -> Option<PathBuf> {
    let dir = channels_root()?.join(format!(
        "{}-{}-{}",
        std::process::id(),
        tab.replace(':', "_"),
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ));
    std::fs::create_dir_all(&dir).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    Some(dir)
}

fn private_file(path: &Path) -> std::io::Result<()> {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path).map(|_| ())
}

/// 启动时清掉上次没收尾的旁路目录（崩溃残留；只收进程已不在的，另一个 Mesa 实例的不动），顺手给 hooks 状态日志瘦身
pub(crate) fn prune_on_startup() {
    if let Some(root) = channels_root() {
        prune_channel_dirs(&root);
    }
    for agent in ["claude-code", "codebuddy", "qwen", "gemini", "kimi", "grok", "codex", "agy"] {
        if let Some(log) = crate::hooks::log_path_for(agent) {
            crate::hooks::rotate_log_if_large(&log);
        }
    }
}

/// 收已经不在的 Mesa 进程留下的旁路目录。目录里记着的 Codex app-server 先结束再删目录：
/// Mesa 被强行结束（开发版改 Rust 自动重启、崩溃、强制退出）时 close_channel 没跑，unix 上 app-server
/// 在自己的进程组里不会跟着走，原先只删目录、服务一直挂着（2026-11-10 本机实测：11 个，最早的挂了 6 天）
fn prune_channel_dirs(root: &Path) {
    let Ok(entries) = std::fs::read_dir(root) else { return };
    let mut sys = sysinfo::System::new();
    let mut alive = |pid: u32| {
        let pid = sysinfo::Pid::from_u32(pid);
        sys.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[pid]), true);
        sys.process(pid).map(|p| p.start_time())
    };
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let owner = name.split('-').next().and_then(|p| p.parse::<u32>().ok());
        if owner.is_some_and(|pid| alive(pid).is_some()) {
            continue;
        }
        // 进程号会被复用：启动时间也对得上才是当初那个服务
        if let Some((pid, started)) = std::fs::read_to_string(e.path().join(SERVER_PID_FILE))
            .ok()
            .and_then(|text| parse_server_pid(&text))
        {
            if alive(pid) == Some(started) {
                crate::pty::kill_process_tree(pid);
            }
        }
        let _ = std::fs::remove_dir_all(e.path());
    }
}

/// 旁路目录里记 app-server 的「进程号 启动时间」，供下次启动收拾
const SERVER_PID_FILE: &str = "codex-server.pid";

fn parse_server_pid(text: &str) -> Option<(u32, u64)> {
    let mut parts = text.split_whitespace();
    let pid = parts.next()?.parse().ok()?;
    let started = parts.next()?.parse().ok()?;
    Some((pid, started))
}

fn record_server_pid(dir: &Path, pid: u32) {
    let mut sys = sysinfo::System::new();
    let spid = sysinfo::Pid::from_u32(pid);
    sys.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[spid]), true);
    if let Some(p) = sys.process(spid) {
        let _ = std::fs::write(dir.join(SERVER_PID_FILE), format!("{pid} {}", p.start_time()));
    }
}

/// Codex 私有 app-server 准备句柄（双客户端与按需挂 TUI 共用）
struct CodexPrep {
    port: u16,
    token: String,
    pid: u32,
    boot: Option<CodexHeadlessBoot>,
    writable_roots: Vec<String>,
    on_exit: Option<Arc<dyn Fn() + Send + Sync>>,
}

/// OpenCode 无头私有服务准备句柄（1.x 与 2.x 共用）
struct OpenCodePrep {
    boot: Option<OpenCodeHeadlessBoot>,
    on_exit: Option<Arc<dyn Fn() + Send + Sync>>,
}

/// pty_spawn 准备好、还没起进程时的旁路
pub(crate) struct Prepared {
    agent: String,
    tab_id: String,
    kind: &'static str,
    dir: Option<PathBuf>,
    hooks_log: Option<(PathBuf, u64)>,
    qwen_events: Option<PathBuf>,
    replier: Option<Replier>,
    codex: Option<CodexPrep>,
    opencode: Option<OpenCodePrep>,
    /// 旁路自起的服务进程（OpenCode 1.x/2.x 的 serve）：标签关时连进程树一起收
    sidecar: Option<u32>,
    /// 原生模式（ACP）：等桥连回来的监听口与令牌（acp.rs）
    acp: Option<acp::AcpPrep>,
    /// 启动参数里已经定下的会话（OpenCode 接回 `--session <id>`）：旁路一开就认它，不必等第一条会话事件
    session: Option<String>,
}

impl Prepared {
    /// 这个标签用程序状态（OSC 7501）当旁路（或 agy 的 hooks 旁路靠 OSC 7501 补 Blocked 审批）：
    /// PTY 读线程要答探询、把报告交给 `program_status_report`
    pub(crate) fn program_status(&self) -> bool {
        self.kind == "program-status"
            || (self.kind == "hooks"
                && !cfg!(windows)
                && self.agent == "agy"
                && version_at_least("agy", (1, 5, 8)))
    }

    /// 进程没起来：收掉旁路进程与目录
    pub(crate) fn abort(self) {
        if let Some(c) = self.codex {
            crate::pty::kill_process_tree(c.pid);
        }
        if let Some(pid) = self.sidecar {
            crate::pty::kill_process_tree(pid);
        }
        if let Some(dir) = self.dir {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

/// 为无头 Codex / OpenCode 挂接服务意外退出时的收尾回调（仅在 TUI 尚未挂载时关闭无头 PtyEntry）
pub(crate) fn set_headless_on_exit(prepared: &mut Prepared, cb: Arc<dyn Fn() + Send + Sync>) {
    if let Some(c) = prepared.codex.as_mut() {
        c.on_exit = Some(cb);
    } else if let Some(o) = prepared.opencode.as_mut() {
        o.on_exit = Some(cb);
    }
}

/// 查询 OpenCode 通道当前已绑定的会话 id（供按需挂 TUI 拼 `--session <sid>`）
pub(crate) fn opencode_session_id(pty_id: &str) -> Option<String> {
    let ch = registry().lock().ok()?.get(pty_id)?.clone();
    ch.tracker.lock().ok().and_then(|t| t.snap.session_id.clone())
}

fn version_at_least(agent: &str, min: (u32, u32, u32)) -> bool {
    crate::agents::cli_version(agent).is_some_and(|v| v >= min)
}

/// 把 hooks 并进 Claude Code 的 `--settings`：参数是 Mesa 刚写的 0600 覆盖文件就改文件，是内联 JSON 就改内联，
/// 没有这个参数就加一个内联的
fn merge_settings_hooks(args: &mut Vec<String>, hooks: &Value) -> bool {
    merge_settings_key(args, "hooks", hooks["hooks"].clone())
}

/// 往 Claude Code / CodeBuddy 的 `--settings` 里并一个顶层键（同上：覆盖文件改文件、内联改内联、没有就加内联）
pub(crate) fn merge_settings_key(args: &mut Vec<String>, key: &str, value: Value) -> bool {
    if let Some(i) = args.iter().position(|a| a == "--settings") {
        let Some(current) = args.get(i + 1).cloned() else {
            return false;
        };
        let path = Path::new(&current);
        let from_file = !current.trim_start().starts_with('{') && path.is_file();
        let text = if from_file {
            match std::fs::read_to_string(path) {
                Ok(t) => t,
                Err(_) => return false,
            }
        } else {
            current.clone()
        };
        let Ok(mut v) = serde_json::from_str::<Value>(&text) else {
            return false;
        };
        let Some(obj) = v.as_object_mut() else {
            return false;
        };
        obj.insert(key.into(), value);
        let merged = v.to_string();
        if from_file {
            // 覆盖文件含密钥：原地改写保留 0600
            if std::fs::write(path, merged).is_err() {
                return false;
            }
        } else {
            args[i + 1] = merged;
        }
        return true;
    }
    let mut obj = serde_json::Map::new();
    obj.insert(key.into(), value);
    args.insert(0, Value::Object(obj).to_string());
    args.insert(0, "--settings".into());
    true
}

/// Codex 参数拆两半：`-c` / `--enable` / `--disable` 配置给 app-server，其余给 TUI；
/// TUI 加 `--remote` 连私有服务（`resume <id>` 子命令之后）。
/// 例外：TUI 自己读的配置（更新提示）留给 TUI——远程 TUI 照样按本地配置弹「Update available」，
/// 只给 app-server 关不掉（2026-10-29 本机 0.165 远程模式 PTY 实测）。
/// 思考档两边都给：只给 app-server 时回合确实按注入的档跑（rollout turn_context 记 medium），远程 TUI 却不知道，
/// 底栏画「<模型> default」，Mesa 读屏把聊天芯片显示成「默认」（2026-10-30 用户：发出前选 medium、发出后变默认）
pub(crate) fn split_codex_args(args: &[String], port: u16) -> (Vec<String>, Vec<String>) {
    const TUI_CONFIG_KEYS: &[&str] = &["check_for_update_on_startup"];
    const BOTH_CONFIG_KEYS: &[&str] = &["model_reasoning_effort"];
    let config_key = |v: &str, keys: &[&str]| keys.iter().any(|k| v.split('=').next().map(str::trim) == Some(*k));
    let mut server = Vec::new();
    let mut tui = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        let cfg = matches!(a.as_str(), "-c" | "--config");
        if cfg && args.get(i + 1).is_some_and(|v| config_key(v, TUI_CONFIG_KEYS)) {
            tui.push(a.clone());
            tui.push(args[i + 1].clone());
            i += 2;
            continue;
        }
        if cfg && args.get(i + 1).is_some_and(|v| config_key(v, BOTH_CONFIG_KEYS)) {
            for side in [&mut server, &mut tui] {
                side.push(a.clone());
                side.push(args[i + 1].clone());
            }
            i += 2;
            continue;
        }
        if matches!(a.as_str(), "-c" | "--config" | "--enable" | "--disable") && i + 1 < args.len()
        {
            server.push(a.clone());
            server.push(args[i + 1].clone());
            i += 2;
            continue;
        }
        if a == "--no-daemon" {
            i += 1;
            continue;
        }
        tui.push(a.clone());
        i += 1;
    }
    // 恢复时远程 TUI 拒收权限参数（「Permission overrides are not supported when resuming a remote task」，
    // 0.163 端到端实测）：改成 app-server 的配置，效果相同。分叉（`codex fork`）同样是接一段已有任务
    if matches!(tui.first().map(String::as_str), Some("resume" | "fork")) {
        let mut kept = Vec::new();
        let mut j = 0;
        while j < tui.len() {
            let a = tui[j].as_str();
            let next = tui.get(j + 1).cloned();
            let mut cfg = |k: &str, v: &str| {
                server.push("-c".into());
                server.push(format!("{k}=\"{v}\""));
            };
            match (a, next) {
                ("-s" | "--sandbox", Some(v)) => {
                    cfg("sandbox_mode", &v);
                    j += 2;
                }
                ("-a" | "--ask-for-approval", Some(v)) => {
                    cfg("approval_policy", &v);
                    j += 2;
                }
                ("--approve-for-me", _) => {
                    cfg("approvals_reviewer", "auto_review");
                    cfg("sandbox_mode", "workspace-write");
                    j += 1;
                }
                ("--dangerously-bypass-approvals-and-sandbox", _) => {
                    cfg("approval_policy", "never");
                    cfg("sandbox_mode", "danger-full-access");
                    j += 1;
                }
                _ => {
                    kept.push(tui[j].clone());
                    j += 1;
                }
            }
        }
        tui = kept;
    }
    let at = if matches!(tui.first().map(String::as_str), Some("resume" | "fork")) {
        tui.len().min(2)
    } else {
        0
    };
    let remote = [
        "--remote".to_string(),
        format!("ws://127.0.0.1:{port}"),
        "--remote-auth-token-env".to_string(),
        "CCODE_CODEX_TOKEN".to_string(),
    ];
    for (k, a) in remote.into_iter().enumerate() {
        tui.insert(at + k, a);
    }
    (server, tui)
}

fn free_port() -> Option<u16> {
    std::net::TcpListener::bind(("127.0.0.1", 0))
        .ok()?
        .local_addr()
        .ok()
        .map(|a| a.port())
}

fn sha256_hex(text: &str) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(text.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// 拉起私有 app-server 并等它开始监听；失败返回 None（照旧启动 Codex）
fn start_codex_server(
    binary: &Path,
    cwd: &str,
    server_args: &[String],
    env: &[(String, String)],
    env_remove: &[String],
    dir: &Path,
) -> Option<(u16, String, u32)> {
    let port = free_port()?;
    let token = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let mut cmd = crate::process::background_command(binary);
    let listen: Vec<String> = vec![
        "app-server".into(),
        "--listen".into(),
        format!("ws://127.0.0.1:{port}"),
        "--ws-auth".into(),
        "capability-token".into(),
        "--ws-token-sha256".into(),
        sha256_hex(&token),
    ];
    cmd.args(&listen);
    cmd.args(server_args);
    cmd.current_dir(cwd);
    for (k, v) in env {
        cmd.env(k, v);
    }
    for k in env_remove {
        cmd.env_remove(k);
    }
    cmd.env_remove("CCODE_CODEX_TOKEN");
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null());
    match std::fs::File::create(dir.join("codex-server.log")) {
        Ok(f) => {
            cmd.stderr(f);
        }
        Err(_) => {
            cmd.stderr(std::process::Stdio::null());
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    // Windows：挂进「Mesa 一退就全杀」的任务组，Mesa 崩溃 / 被强杀也不留占端口、占会话写锁的 app-server
    #[cfg(windows)]
    let mut child = cmd.spawn_tied_to_app().ok()?;
    #[cfg(not(windows))]
    let mut child = cmd.spawn().ok()?;
    let pid = child.id();
    let deadline = Instant::now() + CODEX_READY_TIMEOUT;
    loop {
        if TcpStream::connect_timeout(
            &std::net::SocketAddr::from(([127, 0, 0, 1], port)),
            Duration::from_millis(100),
        )
        .is_ok()
        {
            break;
        }
        if matches!(child.try_wait(), Ok(Some(_))) || Instant::now() > deadline {
            crate::pty::kill_process_tree(pid);
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        std::thread::sleep(Duration::from_millis(30));
    }
    // Mesa 被强行结束时 close_for_pty 跑不到：记下来，下次启动 prune_channel_dirs 收
    record_server_pid(dir, pid);
    // 回收进程（退出后不留僵尸）；结束由 close_for_pty 按进程组杀
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Some((port, token, pid))
}

/// OpenCode 2.x 的私有服务：`opencode serve --stdio --port 0`，口令走 OPENCODE_PASSWORD，就绪时 stdout 首行打 `{"url": …}`；
/// stdin 管道是租约——管道一断（标签收掉、Mesa 退出或崩溃）服务自己退出（2.2.5 `services/standalone.ts` 同法）。
/// 服务带着 Mesa 注入的配置与密钥跑工具，环境与 PTY 同一份。返回 (地址, 进程号)
fn start_opencode2_server(
    binary: &Path,
    cwd: &str,
    env: &[(String, String)],
    env_remove: &[String],
    password: &str,
) -> Option<(String, u32)> {
    use std::io::BufRead;
    let mut cmd = crate::process::background_command(binary);
    cmd.args(["serve", "--stdio", "--port", "0"]);
    cmd.current_dir(cwd);
    for (k, v) in env {
        cmd.env(k, v);
    }
    for k in env_remove {
        cmd.env_remove(k);
    }
    cmd.env("OPENCODE_PASSWORD", password);
    cmd.env_remove("OPENCODE_SERVER_PASSWORD");
    cmd.stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(windows)]
    let mut child = cmd.spawn_tied_to_app().ok()?;
    #[cfg(not(windows))]
    let mut child = cmd.spawn().ok()?;
    let pid = child.id();
    let lease = child.stdin.take();
    let stdout = child.stdout.take();
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    if let Some(out) = stdout {
        // 读到首行交出去，之后接着读空，免得服务往满了的管道写卡住
        std::thread::spawn(move || {
            let mut lines = std::io::BufReader::new(out).lines();
            if let Some(Ok(first)) = lines.next() {
                let _ = tx.send(first);
            }
            for _ in lines {}
        });
    }
    let url = rx
        .recv_timeout(OPENCODE2_READY_TIMEOUT)
        .ok()
        .and_then(|line| serde_json::from_str::<Value>(&line).ok())
        .and_then(|v| v.get("url").and_then(Value::as_str).map(|u| u.trim_end_matches('/').to_string()))
        .filter(|u| u.starts_with("http://127.0.0.1:") || u.starts_with("http://localhost:"));
    let Some(url) = url else {
        crate::pty::kill_process_tree(pid);
        let _ = child.kill();
        let _ = child.wait();
        return None;
    };
    // 租约随回收线程活到服务退出；结束由 close_for_pty 按进程组杀
    std::thread::spawn(move || {
        let _lease = lease;
        let _ = child.wait();
    });
    Some((url, pid))
}

/// OpenCode 1.x 的无头私有服务：`opencode serve --hostname 127.0.0.1 --port <p>`，
/// 口令走 `OPENCODE_SERVER_PASSWORD`，写入 `SERVER_PID_FILE` 供崩溃重启后清孤儿。
fn start_opencode1_server(
    binary: &Path,
    cwd: &str,
    env: &[(String, String)],
    env_remove: &[String],
    password: &str,
    dir: &Path,
) -> Option<(u16, u32)> {
    let port = free_port()?;
    let mut cmd = crate::process::background_command(binary);
    cmd.args(["serve", "--hostname", "127.0.0.1", "--port", &port.to_string()]);
    cmd.current_dir(cwd);
    for (k, v) in env {
        cmd.env(k, v);
    }
    for k in env_remove {
        cmd.env_remove(k);
    }
    cmd.env("OPENCODE_SERVER_PASSWORD", password);
    cmd.env_remove("OPENCODE_PASSWORD");
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(windows)]
    let mut child = cmd.spawn_tied_to_app().ok()?;
    #[cfg(not(windows))]
    let mut child = cmd.spawn().ok()?;
    let pid = child.id();
    record_server_pid(dir, pid);
    let started = Instant::now();
    let mut ready = false;
    while started.elapsed() < OPENCODE2_READY_TIMEOUT {
        if child.try_wait().ok().flatten().is_some() {
            break;
        }
        if TcpStream::connect(("127.0.0.1", port)).is_ok() {
            ready = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    if !ready {
        crate::pty::kill_process_tree(pid);
        let _ = child.kill();
        let _ = child.wait();
        return None;
    }
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Some((port, pid))
}

/// pty_spawn 在起进程前调用：按这家改启动参数（`args` 不含末尾的初始 prompt）、返回要加给 PTY 的环境变量
/// 与旁路句柄。`server_env` = 交给 PTY 的完整环境（Codex 的 app-server 跑工具，要同一份）。
pub(crate) fn prepare(
    agent: &str,
    tab_id: Option<&str>,
    cwd: &str,
    binary: &Path,
    args: &mut Vec<String>,
    server_env: &[(String, String)],
    env_remove: &[String],
) -> (Vec<(String, String)>, Option<Prepared>) {
    let (env, prepared) = prepare_structured(agent, tab_id, cwd, binary, args, server_env, env_remove);
    if prepared.is_some() {
        return (env, prepared);
    }
    // 没有别的旁路：CLI 支持程序状态（OSC 7501）就用它——不写任何配置，PTY 读线程答探询、读报告。
    // Windows 不用：ConPTY 两个方向都吞 OSC（terminal.md「OSC 底色握手被 ConPTY 双向封死」），Grok 的探询到不了 Mesa、
    // 报告也出不来（2026-10-25 本机 Grok 1.0.67 实测输出里只有 OSC 0 / 12），开了只会让聊天层等一条永远不来的旁路
    let tab = tab_id.map(sanitize_tab).filter(|t| !t.is_empty());
    let supported = !cfg!(windows)
        && PROGRAM_STATUS_MIN
            .iter()
            .any(|(a, min)| *a == agent && version_at_least(agent, *min));
    match tab {
        Some(tab) if supported => (
            env,
            Some(Prepared {
                agent: agent.to_string(),
                tab_id: tab,
                kind: "program-status",
                dir: None,
                hooks_log: None,
                qwen_events: None,
                replier: None,
                codex: None,
                opencode: None,
                sidecar: None,
                acp: None,
                session: None,
            }),
        ),
        _ => (env, None),
    }
}

fn prepare_structured(
    agent: &str,
    tab_id: Option<&str>,
    cwd: &str,
    binary: &Path,
    args: &mut Vec<String>,
    server_env: &[(String, String)],
    env_remove: &[String],
) -> (Vec<(String, String)>, Option<Prepared>) {
    let Some(tab) = tab_id.map(sanitize_tab).filter(|t| !t.is_empty()) else {
        return (Vec::new(), None);
    };
    let mut env = vec![("CCODE_TAB_ID".to_string(), tab.clone())];
    let base = |kind: &'static str| Prepared {
        agent: agent.to_string(),
        tab_id: tab.clone(),
        kind,
        dir: None,
        hooks_log: None,
        qwen_events: None,
        replier: None,
        codex: None,
        opencode: None,
        sidecar: None,
        acp: None,
        session: None,
    };
    let hooks_channel = |p: &mut Prepared| {
        let log = crate::hooks::log_path_for(agent)?;
        let offset = std::fs::metadata(&log).map(|m| m.len()).unwrap_or(0);
        p.hooks_log = Some((log, offset));
        Some(())
    };
    match agent {
        "claude-code" | "codebuddy" => {
            if agent == "codebuddy" && !version_at_least(agent, CODEBUDDY_SETTINGS_MIN) {
                return (env, None);
            }
            let Some(hooks) = crate::hooks::launch_hooks_value(agent) else {
                return (env, None);
            };
            let mut p = base("hooks");
            if hooks_channel(&mut p).is_none() {
                return (env, None);
            }
            // Windows：没有网关的覆盖文件时（官方账号）不内联 JSON——经 .cmd 包装起的 CLI 参数要过 cmd，
            // hooks 里 matcher 的 `|` 会被当管道，Claude 直接起不来（2026-10-20 实测「文件名、目录名或卷标语法不正确」）。
            // 另起一份 Mesa 自己的设置文件，标签关掉随旁路目录删
            #[cfg(windows)]
            if !args.iter().any(|a| a == "--settings") {
                let Some(dir) = private_dir(&tab) else {
                    return (env, None);
                };
                let file = dir.join("settings.json");
                if std::fs::write(&file, "{}").is_err() {
                    let _ = std::fs::remove_dir_all(&dir);
                    return (env, None);
                }
                args.insert(0, file.to_string_lossy().into_owned());
                args.insert(0, "--settings".into());
                p.dir = Some(dir);
            }
            if !merge_settings_hooks(args, &hooks) {
                if let Some(dir) = p.dir.take() {
                    // 去掉刚加的 --settings（文件随目录删了，留着 CLI 会找不到）
                    args.drain(0..2);
                    let _ = std::fs::remove_dir_all(dir);
                }
                return (env, None);
            }
            (env, Some(p))
        }
        "qwen" if version_at_least(agent, QWEN_DUAL_MIN) => {
            let Some(dir) = private_dir(&tab) else {
                return (env, None);
            };
            let events = dir.join("events.jsonl");
            let input = dir.join("input.jsonl");
            if private_file(&events).is_err() || private_file(&input).is_err() {
                let _ = std::fs::remove_dir_all(&dir);
                return (env, None);
            }
            args.push("--json-file".into());
            args.push(events.to_string_lossy().into_owned());
            args.push("--input-file".into());
            args.push(input.to_string_lossy().into_owned());
            let mut p = base("qwen");
            p.qwen_events = Some(events);
            p.replier = Some(Replier::Qwen { input });
            p.dir = Some(dir);
            (env, Some(p))
        }
        // 2.x 主命令不认 --port：Mesa 自己起 `opencode serve`（口令自定），TUI 用 --server 连它。
        // 2.x 的 --standalone 也是这么做的，只是口令随机、Mesa 拿不到
        "opencode" if crate::agents::opencode_v2() => {
            let password = format!(
                "{}{}",
                uuid::Uuid::new_v4().simple(),
                uuid::Uuid::new_v4().simple()
            );
            let Some((server_url, pid)) = start_opencode2_server(binary, cwd, server_env, env_remove, &password) else {
                return (env, None);
            };
            args.retain(|a| a != "--standalone");
            args.push("--server".into());
            args.push(server_url.clone());
            env.push(("OPENCODE_PASSWORD".into(), password.clone()));
            let mut p = base("opencode");
            p.replier = Some(Replier::OpenCode2 { base: server_url, password });
            p.sidecar = Some(pid);
            p.session = args
                .iter()
                .position(|a| a == "--session" || a == "-s")
                .and_then(|i| args.get(i + 1))
                .filter(|v| !v.starts_with('-'))
                .cloned();
            (env, Some(p))
        }
        "opencode" if version_at_least(agent, OPENCODE_PORT_MIN) => {
            let Some(port) = free_port() else {
                return (env, None);
            };
            let password = format!(
                "{}{}",
                uuid::Uuid::new_v4().simple(),
                uuid::Uuid::new_v4().simple()
            );
            args.push("--port".into());
            args.push(port.to_string());
            env.push(("OPENCODE_SERVER_PASSWORD".into(), password.clone()));
            let mut p = base("opencode");
            p.replier = Some(Replier::OpenCode { port, password });
            p.session = args
                .iter()
                .position(|a| a == "--session" || a == "-s")
                .and_then(|i| args.get(i + 1))
                .filter(|v| !v.starts_with('-'))
                .cloned();
            (env, Some(p))
        }
        "codex" if version_at_least(agent, CODEX_REMOTE_MIN) => {
            let Some(dir) = private_dir(&tab) else {
                return (env, None);
            };
            let mut probe_args = args.clone();
            let (server_args, _) = split_codex_args(&probe_args, 0);
            let mut server_env: Vec<(String, String)> = server_env.to_vec();
            server_env.push(("CCODE_TAB_ID".into(), tab.clone()));
            let Some((port, token, pid)) =
                start_codex_server(binary, cwd, &server_args, &server_env, env_remove, &dir)
            else {
                let _ = std::fs::remove_dir_all(&dir);
                return (env, None);
            };
            let (_, tui) = split_codex_args(&probe_args, port);
            probe_args = tui;
            *args = probe_args;
            env.push(("CCODE_CODEX_TOKEN".into(), token.clone()));
            let mut p = base("codex");
            p.codex = Some(CodexPrep {
                port,
                token,
                pid,
                boot: None,
                writable_roots: crate::workspaces::papers_dir_for_worktree(cwd).into_iter().collect(),
                on_exit: None,
            });
            p.dir = Some(dir);
            (env, Some(p))
        }
        _ => {
            // 开了全局 hooks 开关的家：hook 命令也记标签号，按标签过滤同一份状态日志
            if crate::hooks::log_path_for(agent).is_none()
                || !crate::settings::hooks_attention_enabled(&crate::settings::read_current(), agent)
            {
                return (env, None);
            }
            let mut p = base("hooks");
            if hooks_channel(&mut p).is_none() {
                return (env, None);
            }
            (env, Some(p))
        }
    }
}

/// 无头 Codex（按需挂 TUI）：只拉起私有 `codex app-server`，不建 PTY、不起 TUI；
/// 由 `codex_loop` 经 WebSocket 主动发 `thread/start` 或 `thread/resume`，并返回后续按需挂 TUI 所需的启动材料
#[allow(clippy::too_many_arguments)]
pub(crate) fn prepare_codex_headless(
    tab_id: Option<&str>,
    cwd: &str,
    binary: &Path,
    command_args: &[String],
    server_env: &[(String, String)],
    tui_env: &[(String, String)],
    env_remove: &[String],
    permission_tier: Option<&str>,
    resume_session_id: Option<&str>,
) -> Option<(Prepared, u32, CodexLazyTuiConfig)> {
    if !version_at_least("codex", CODEX_REMOTE_MIN) {
        return None;
    }
    let tab = tab_id.map(sanitize_tab).filter(|t| !t.is_empty())?;
    let dir = private_dir(&tab)?;
    let (server_args, tui_probe) = split_codex_args(command_args, 0);
    let mut full_server_env: Vec<(String, String)> = server_env.to_vec();
    full_server_env.push(("CCODE_TAB_ID".into(), tab.clone()));
    let Some((port, token, pid)) =
        start_codex_server(binary, cwd, &server_args, &full_server_env, env_remove, &dir)
    else {
        let _ = std::fs::remove_dir_all(&dir);
        return None;
    };
    let mut full_tui_env: Vec<(String, String)> = tui_env.to_vec();
    full_tui_env.push(("CCODE_TAB_ID".into(), tab.clone()));
    full_tui_env.push(("CCODE_CODEX_TOKEN".into(), token.clone()));
    let attach_cfg = CodexLazyTuiConfig {
        binary: binary.to_path_buf(),
        cwd: cwd.to_string(),
        port,
        tui_base_args: strip_codex_remote_and_resume(&tui_probe),
        env: full_tui_env,
        env_remove: env_remove.to_vec(),
    };
    let boot = CodexHeadlessBoot {
        cwd: cwd.to_string(),
        model: codex_extract_model(command_args),
        effort: codex_extract_effort(command_args),
        permission_tier: permission_tier.map(String::from),
        resume_session_id: resume_session_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from),
    };
    let prepared = Prepared {
        agent: "codex".into(),
        tab_id: tab,
        kind: "codex",
        dir: Some(dir),
        hooks_log: None,
        qwen_events: None,
        replier: None,
        codex: Some(CodexPrep {
            port,
            token,
            pid,
            boot: Some(boot),
            writable_roots: crate::workspaces::papers_dir_for_worktree(cwd).into_iter().collect(),
            on_exit: None,
        }),
        opencode: None,
        sidecar: None,
        acp: None,
        // 不得提前把 resume_session_id 填进 Prepared.session：必须等 boot_resume 回包真正绑定 st.thread 后
        // 再经 ChannelEvent::Session 放出，否则 Connected 一到前端就立刻发首句，撞上 st.thread == None
        // 报「还没认出这段对话，稍等一下再试」（2026-12-01 真机复现）
        session: None,
    };
    Some((prepared, pid, attach_cfg))
}

/// OpenCode 无头按需挂 TUI 启动准备（1.x 与 2.x 统一支持）：
/// 只拉起私有 `opencode serve`（1.x：`--hostname 127.0.0.1 --port <p>`；2.x：`--stdio --port 0`），不建 PTY、不起后台 TUI；
/// SSE 连上后再由 `opencode_loop` 主动建会话或核实接回会话，并返回后续按需挂 TUI 所需的启动材料
#[allow(clippy::too_many_arguments)]
pub(crate) fn prepare_opencode_headless(
    tab_id: Option<&str>,
    cwd: &str,
    binary: &Path,
    command_args: &[String],
    server_env: &[(String, String)],
    tui_env: &[(String, String)],
    env_remove: &[String],
    discuss: bool,
    permission_tier: Option<&str>,
    resume_session_id: Option<&str>,
) -> Option<(Prepared, u32, OpenCodeLazyTuiConfig)> {
    let is_v2 = crate::agents::opencode_v2();
    if !is_v2 && !version_at_least("opencode", OPENCODE_PORT_MIN) {
        return None;
    }
    let tab = tab_id.map(sanitize_tab).filter(|t| !t.is_empty())?;
    let password = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let mut full_server_env = opencode_headless_server_env(server_env, discuss, permission_tier);
    full_server_env.push(("CCODE_TAB_ID".into(), tab.clone()));
    let (provider_id, model_id, available_models) = opencode_parse_inline_config(&full_server_env);

    let (dir, server_url, pid, replier, pw_env_key) = if is_v2 {
        let (url, pid) = start_opencode2_server(binary, cwd, &full_server_env, env_remove, &password)?;
        (
            None,
            url.clone(),
            pid,
            Replier::OpenCode2 {
                base: url,
                password: password.clone(),
            },
            "OPENCODE_PASSWORD",
        )
    } else {
        let dir = private_dir(&tab)?;
        let Some((port, pid)) =
            start_opencode1_server(binary, cwd, &full_server_env, env_remove, &password, &dir)
        else {
            let _ = std::fs::remove_dir_all(&dir);
            return None;
        };
        (
            Some(dir),
            format!("http://127.0.0.1:{port}"),
            pid,
            Replier::OpenCode {
                port,
                password: password.clone(),
            },
            "OPENCODE_SERVER_PASSWORD",
        )
    };

    let mut full_tui_env = opencode_headless_server_env(tui_env, discuss, permission_tier);
    full_tui_env.push(("CCODE_TAB_ID".into(), tab.clone()));
    full_tui_env.push((pw_env_key.into(), password));
    let attach_cfg = OpenCodeLazyTuiConfig {
        binary: binary.to_path_buf(),
        cwd: cwd.to_string(),
        is_v2,
        server_url,
        tui_base_args: command_args.to_vec(),
        env: full_tui_env,
        env_remove: env_remove.to_vec(),
    };
    let boot = OpenCodeHeadlessBoot {
        resume_session_id: resume_session_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from),
        discuss,
        provider_id,
        model_id,
        available_models,
    };
    let prepared = Prepared {
        agent: "opencode".into(),
        tab_id: tab,
        kind: "opencode",
        dir,
        hooks_log: None,
        qwen_events: None,
        replier: Some(replier),
        codex: None,
        opencode: Some(OpenCodePrep {
            boot: Some(boot),
            on_exit: None,
        }),
        sidecar: Some(pid),
        acp: None,
        // 无头态不得提前暴露 session：必须等 SSE 连上且 POST/GET session 确认后再放出，防止首句竞态
        session: None,
    };
    Some((prepared, pid, attach_cfg))
}

/// 查询 Codex 通道当前的线程挂载状态（供 `pty_attach_codex_tui` 决定带不带 `resume <tid>` 与对齐热切设置）
pub(crate) fn codex_thread_attach_state(pty_id: &str) -> Option<CodexAttachState> {
    let ch = registry().lock().ok()?.get(pty_id)?.clone();
    let st = ch.codex.lock().ok()?;
    Some(CodexAttachState {
        thread_id: st.thread.clone(),
        has_rollout: st.has_rollout,
        current_model: st.current_model.clone(),
        current_effort: st.current_effort.clone(),
        current_permission: st.current_permission.clone(),
    })
}

/// 0 轮空白线程按需挂全新 TUI 前置位 / 失败回退：等 TUI 建出新主线程时切过去接管
pub(crate) fn set_codex_tui_takeover(pty_id: &str, awaiting: bool) {
    if let Some(ch) = registry().lock().ok().and_then(|r| r.get(pty_id).cloned()) {
        if let Ok(mut st) = ch.codex.lock() {
            st.awaiting_tui_takeover = awaiting;
        }
    }
}

/// 快照推到哪里（第一个参数是当前持有的标签号）：应用里是 `chat-channel-<tabId>` 事件；端到端测试收进一个列表。None = 旁路已关闭
pub(crate) type Sink = Arc<dyn Fn(&str, Option<ChannelSnapshot>) + Send + Sync>;

/// PTY 起来后：登记并开始盯旁路
pub(crate) fn start(app: &AppHandle, pty_id: &str, prepared: Prepared) {
    let app = app.clone();
    let sink: Sink = Arc::new(move |tab, snap| {
        let event = format!("chat-channel-{tab}");
        let _ = match snap {
            Some(s) => app.emit(&event, s),
            None => app.emit(&event, Value::Null),
        };
    });
    start_with_sink(pty_id, prepared, sink);
}

pub(crate) fn start_with_sink(pty_id: &str, prepared: Prepared, sink: Sink) {
    let Prepared {
        agent,
        tab_id,
        kind,
        dir,
        hooks_log,
        qwen_events,
        replier,
        codex,
        opencode,
        sidecar,
        acp,
        session,
    } = prepared;
    // 能经旁路发话的：Codex / Qwen / ACP / Claude 原生 / OpenCode 1.x（prompt_async）与 2.x（/api/session/<id>/prompt）
    let can_send = matches!(kind, "codex" | "qwen" | "acp" | "claude-native")
        || (kind == "opencode"
            && matches!(replier, Some(Replier::OpenCode { .. } | Replier::OpenCode2 { .. })));
    let initial_codex_state = {
        let mut st = CodexState::default();
        if let Some(c) = &codex {
            st.writable_roots = c.writable_roots.clone();
            if let Some(b) = &c.boot {
                st.current_model = b.model.clone();
                st.current_effort = b.effort.clone();
                st.current_permission = b.permission_tier.clone();
                st.boot = Some(b.clone());
            }
        }
        st
    };
    let initial_opencode_runtime = {
        let mut rt = OpenCodeRuntime::default();
        if let Some(b) = opencode.as_ref().and_then(|o| o.boot.as_ref()) {
            rt.provider_id = b.provider_id.clone();
            rt.model_id = b.model_id.clone();
            rt.available_models = b.available_models.clone();
            rt.discuss = b.discuss;
        }
        rt
    };
    let channel = Arc::new(Channel {
        tab_id: tab_id.clone(),
        ui_tab: Mutex::new(tab_id.clone()),
        stop: AtomicBool::new(false),
        tracker: Mutex::new({
            let mut t = Tracker::new(&tab_id, &agent, kind);
            t.async_hooks = kind == "hooks" && crate::hooks::launch_hooks_async(&agent);
            t.snap.can_send = can_send;
            t.snap.session_id = session;
            t
        }),
        dirty: AtomicBool::new(true),
        replier: Mutex::new(replier),
        codex: Mutex::new(initial_codex_state),
        opencode: Mutex::new(initial_opencode_runtime),
        acp: Mutex::new(acp::AcpState::default()),
        claude: Mutex::new(claude_native::ClaudeState::default()),
        sidecar_pid: Mutex::new(codex.as_ref().map(|c| c.pid).or(sidecar)),
        dir,
    });
    // 同一标签之前的旁路（重启 Agent 时旧进程还没走完退出流程）先收掉
    let stale: Vec<String> = registry()
        .lock()
        .map(|reg| {
            reg.iter()
                .filter(|(_, c)| c.ui_tab() == tab_id)
                .map(|(k, _)| k.clone())
                .collect()
        })
        .unwrap_or_default();
    for old in stale {
        close_for_pty(&old);
    }
    if let Ok(mut reg) = registry().lock() {
        reg.insert(pty_id.to_string(), channel.clone());
    }
    spawn_flusher(sink, channel.clone());
    if let Some((log, offset)) = hooks_log {
        let ch = channel.clone();
        let tab = tab_id.clone();
        std::thread::spawn(move || {
            tail_file(&ch, &log, offset, |chunk, tracker, now| {
                let mut changed = false;
                for rec in crate::hooks::parse_log_records(chunk) {
                    if rec.tab.as_deref() != Some(tab.as_str()) {
                        continue;
                    }
                    // 没收到 SessionStart（Mesa 接回已在跑的进程）时，从任一事件认出会话
                    if tracker.snap.session_id.is_none() {
                        changed |= tracker.apply(
                            ChannelEvent::Session {
                                id: rec.session_id.clone(),
                                path: rec.transcript_path.clone(),
                                source: None,
                            },
                            now,
                        );
                    }
                    for ev in map_hook(&rec) {
                        changed |= tracker.apply(ev, now);
                    }
                }
                changed
            });
        });
    }
    if let Some(events) = qwen_events {
        let ch = channel.clone();
        std::thread::spawn(move || {
            tail_file(&ch, &events, 0, |chunk, tracker, now| {
                let mut changed = false;
                for line in chunk.lines() {
                    if let Ok(v) = serde_json::from_str::<Value>(line) {
                        for ev in map_qwen(&v) {
                            changed |= tracker.apply(ev, now);
                        }
                    }
                }
                changed
            });
        });
    }
    if kind == "opencode" {
        let ch = channel.clone();
        tauri::async_runtime::spawn(async move { opencode_loop(ch, opencode).await });
    }
    if let Some(c) = codex {
        let ch = channel.clone();
        let headless = c.boot.is_some();
        std::thread::spawn(move || codex_loop(ch, c.port, c.token, headless, c.on_exit));
    }
    if let Some(prep) = acp {
        let ch = channel.clone();
        if kind == "claude-native" {
            std::thread::spawn(move || claude_native::run(ch, prep));
        } else {
            std::thread::spawn(move || acp::run(ch, prep));
        }
    }
}

fn spawn_flusher(sink: Sink, ch: Arc<Channel>) {
    std::thread::spawn(move || {
        while !ch.stop.load(Ordering::Acquire) {
            if ch.dirty.swap(false, Ordering::AcqRel) {
                let snap = ch.tracker.lock().ok().map(|t| outbound(&t.snap));
                if let Some(snap) = snap {
                    sink(&ch.ui_tab(), Some(snap));
                }
            }
            std::thread::sleep(EMIT_INTERVAL);
        }
        // 关闭前若还有刚写入的快照（如子进程秒退触发的 NativeFallback），先推最后一次再发 None
        if ch.dirty.swap(false, Ordering::AcqRel) {
            let snap = ch.tracker.lock().ok().map(|t| outbound(&t.snap));
            if let Some(snap) = snap {
                sink(&ch.ui_tab(), Some(snap));
            }
        }
        // 重启接回时旧旁路晚一拍退出：同一标签已有新旁路在发快照，这个 None 会把新的盖掉（快照只在变化时才再发）
        if !superseded(&ch) {
            sink(&ch.ui_tab(), None);
        }
    });
}

/// 同一标签已经登记了另一条旁路（这条是被它顶替掉的旧的）
fn superseded(ch: &Arc<Channel>) -> bool {
    registry()
        .lock()
        .map(|reg| {
            let tab = ch.ui_tab();
            reg.values().any(|c| !Arc::ptr_eq(c, ch) && c.ui_tab() == tab)
        })
        .unwrap_or(false)
}

impl Channel {
    fn ui_tab(&self) -> String {
        self.ui_tab.lock().map(|t| t.clone()).unwrap_or_else(|_| self.tab_id.clone())
    }
}

/// 别的标签接回这个 PTY 上已在跑的进程（按 Run 交回 / 页面重载后重挂）：通道改归它持有。
/// 原持有的标签已关掉或换了号时，快照仍推给旧标签号、按新标签号也查不到通道，原生模式就永远「还没连上」
/// （2026-11-28 实测：纯协议原生标签关闭时进程漏收，侧栏重开同一段对话接回了它，发一句等 12 秒后报错）。
/// 新标签名下若还挂着别的旧通道就收掉；返回接管后的快照，没有通道时为 None
pub(crate) fn adopt_for_tab(pty_id: &str, tab_id: &str) -> Option<ChannelSnapshot> {
    let tab = sanitize_tab(tab_id);
    if tab.is_empty() {
        return None;
    }
    let (ch, stale) = {
        let reg = registry().lock().ok()?;
        let ch = reg.get(pty_id)?.clone();
        let stale: Vec<String> = reg
            .iter()
            .filter(|(k, c)| k.as_str() != pty_id && c.ui_tab() == tab)
            .map(|(k, _)| k.clone())
            .collect();
        (ch, stale)
    };
    for old in stale {
        close_for_pty(&old);
    }
    if let Ok(mut t) = ch.ui_tab.lock() {
        *t = tab;
    }
    ch.dirty.store(true, Ordering::Release);
    let snap = outbound(&ch.tracker.lock().ok()?.snap);
    Some(snap)
}

fn feed(ch: &Channel, events: Vec<ChannelEvent>) {
    if events.is_empty() {
        return;
    }
    let now = now_ms();
    if let Ok(mut t) = ch.tracker.lock() {
        let mut changed = false;
        for ev in events {
            changed |= t.apply(ev, now);
        }
        if changed {
            ch.dirty.store(true, Ordering::Release);
        }
    }
}

/// 网络流有缺口后不能继续把旧快照当真值；保留会话身份给文件读取，撤掉官方回复入口。
fn disconnect(ch: &Channel) {
    if ch.stop.load(Ordering::Acquire) { return; }
    if let Ok(mut r) = ch.replier.lock() { *r = None; }
    feed(ch, vec![ChannelEvent::Disconnected]);
}

/// 追加读文件：只处理完整的行；文件变短（被轮转）就从头读
fn tail_file(
    ch: &Channel,
    path: &Path,
    mut offset: u64,
    mut on_chunk: impl FnMut(&str, &mut Tracker, i64) -> bool,
) {
    let mut carry = String::new();
    while !ch.stop.load(Ordering::Acquire) {
        if let Ok(mut f) = std::fs::File::open(path) {
            let len = f.metadata().map(|m| m.len()).unwrap_or(0);
            if len < offset {
                offset = 0;
                carry.clear();
            }
            if len > offset && f.seek(SeekFrom::Start(offset)).is_ok() {
                let mut buf = Vec::new();
                if f.take(len - offset).read_to_end(&mut buf).is_ok() {
                    offset += buf.len() as u64;
                    carry.push_str(&String::from_utf8_lossy(&buf));
                    if let Some(end) = carry.rfind('\n') {
                        let complete: String = carry.drain(..=end).collect();
                        let now = now_ms();
                        if let Ok(mut t) = ch.tracker.lock() {
                            if on_chunk(&complete, &mut t, now) {
                                ch.dirty.store(true, Ordering::Release);
                            }
                        }
                    }
                }
            }
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

fn basic_auth(password: &str) -> String {
    use base64::Engine;
    format!(
        "Basic {}",
        base64::engine::general_purpose::STANDARD.encode(format!("opencode:{password}"))
    )
}

async fn opencode_headless_boot_session(
    client: &reqwest::Client,
    base: &str,
    password: &str,
    is_v2: bool,
    boot: &OpenCodeHeadlessBoot,
) -> Result<(String, &'static str), String> {
    let base = base.trim_end_matches('/');
    if let Some(sid) = boot
        .resume_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let mut url = reqwest::Url::parse(&format!("{base}/")).map_err(|e| e.to_string())?;
        {
            let mut segs = url.path_segments_mut().map_err(|_| "无法构造接回地址")?;
            if is_v2 {
                segs.push("api");
            }
            segs.extend(["session", sid]);
        }
        let resp = client
            .get(url)
            .header("Authorization", basic_auth(password))
            .timeout(Duration::from_secs(10))
            .send()
            .await
            .map_err(|e| format!("OpenCode 无头服务接回失败：{e}"))?;
        if !resp.status().is_success() {
            return Err(format!("OpenCode 无头接回会话失败（{}）", resp.status()));
        }
        return Ok((sid.to_string(), "resume"));
    }
    let url = if is_v2 {
        format!("{base}/api/session")
    } else {
        format!("{base}/session")
    };
    let body = if boot.discuss {
        json!({ "agent": "plan" })
    } else {
        json!({})
    };
    let resp = client
        .post(&url)
        .header("Authorization", basic_auth(password))
        .timeout(Duration::from_secs(10))
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("OpenCode 无头建会话失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("OpenCode 无头建会话失败（{}）", resp.status()));
    }
    let v: Value = resp
        .json()
        .await
        .map_err(|e| format!("OpenCode 无头建会话回包异常：{e}"))?;
    let sid = v
        .get("id")
        .or_else(|| v.pointer("/session/id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .ok_or_else(|| "OpenCode 无头建会话未返回会话编号".to_string())?;
    Ok((sid, "startup"))
}

async fn opencode_loop(ch: Arc<Channel>, prep: Option<OpenCodePrep>) {
    let finish = |ch: &Arc<Channel>, on_exit: Option<Arc<dyn Fn() + Send + Sync>>| {
        disconnect(ch);
        if !ch.stop.load(Ordering::Acquire) {
            if let Some(cb) = on_exit {
                cb();
            }
        }
    };
    let v2 = ch.replier.lock().ok().and_then(|r| match r.as_ref() {
        Some(Replier::OpenCode2 { base, password }) => Some((base.clone(), password.clone())),
        _ => None,
    });
    if let Some((base, password)) = v2 {
        return opencode2_loop(ch, base, password, prep).await;
    }
    let (mut boot, on_exit) = match prep {
        Some(p) => (p.boot, p.on_exit),
        None => (None, None),
    };
    let (port, password) = match ch.replier.lock().ok().and_then(|r| match r.as_ref() {
        Some(Replier::OpenCode { port, password }) => Some((*port, password.clone())),
        _ => None,
    }) {
        Some(x) => x,
        None => {
            finish(&ch, on_exit);
            return;
        }
    };
    let client = match reqwest::Client::builder().no_proxy().build() {
        Ok(c) => c,
        Err(_) => {
            finish(&ch, on_exit);
            return;
        }
    };
    let mut state = OpenCodeState::default();
    let started = Instant::now();
    let base = format!("http://127.0.0.1:{port}");
    while !ch.stop.load(Ordering::Acquire) {
        let resp = client
            .get(format!("{base}/event"))
            .header("Authorization", basic_auth(&password))
            .send()
            .await;
        let Ok(mut resp) = resp else {
            if started.elapsed() >= Duration::from_secs(60) {
                finish(&ch, on_exit);
                return;
            }
            // TUI 的服务还没起来：开头 60 秒内重试，之后回退
            let wait = if started.elapsed() < Duration::from_secs(60) {
                300
            } else {
                3000
            };
            tokio_sleep(wait).await;
            continue;
        };
        if !resp.status().is_success() {
            if started.elapsed() >= Duration::from_secs(60) {
                finish(&ch, on_exit);
                return;
            }
            tokio_sleep(1000).await;
            continue;
        }
        if let Some(b) = boot.take() {
            match opencode_headless_boot_session(&client, &base, &password, false, &b).await {
                Ok((sid, src)) => {
                    state.session = Some(sid.clone());
                    let cfg = ch
                        .opencode
                        .lock()
                        .map(|rt| opencode_native_config(&rt))
                        .unwrap_or_default();
                    feed(
                        &ch,
                        vec![
                            ChannelEvent::Connected,
                            ChannelEvent::Session {
                                id: sid,
                                path: None,
                                source: Some(src.into()),
                            },
                            ChannelEvent::NativeConfig(cfg),
                        ],
                    );
                }
                Err(detail) => {
                    feed(
                        &ch,
                        vec![ChannelEvent::NativeFallback {
                            kind: "compat",
                            reason: format!("{detail}，已改用终端模式重开"),
                        }],
                    );
                    tokio_sleep(250).await;
                    finish(&ch, on_exit);
                    return;
                }
            }
        } else {
            feed(&ch, vec![ChannelEvent::Connected]);
        }
        // 按字节攒、整行再解码：一个汉字可能被切在两块网络数据之间，逐块解码会变成「�」
        let mut buf: Vec<u8> = Vec::new();
        while !ch.stop.load(Ordering::Acquire) {
            match resp.chunk().await {
                Ok(Some(bytes)) => {
                    buf.extend_from_slice(&bytes);
                    while let Some(end) = buf.iter().position(|&b| b == b'\n') {
                        let raw: Vec<u8> = buf.drain(..=end).collect();
                        let line = String::from_utf8_lossy(&raw);
                        if let Some(data) = line.trim_end().strip_prefix("data:") {
                            if let Ok(v) = serde_json::from_str::<Value>(data.trim()) {
                                feed(&ch, map_opencode(&v, &mut state));
                            }
                        }
                    }
                }
                _ => break,
            }
        }
        // SSE 没有可重放的游标，重连会漏掉断线期间的审批与收尾，不能继续沿用旧状态。
        finish(&ch, on_exit);
        return;
    }
}

/// OpenCode 2.x 的事件流：`/api/event`（SSE，每帧 `{id, type, data}`）。服务是 Mesa 起的、PTY 前就绪，连不上多半是已经退了
async fn opencode2_loop(
    ch: Arc<Channel>,
    base: String,
    password: String,
    prep: Option<OpenCodePrep>,
) {
    let finish = |ch: &Arc<Channel>, on_exit: Option<Arc<dyn Fn() + Send + Sync>>| {
        disconnect(ch);
        if !ch.stop.load(Ordering::Acquire) {
            if let Some(cb) = on_exit {
                cb();
            }
        }
    };
    let (mut boot, on_exit) = match prep {
        Some(p) => (p.boot, p.on_exit),
        None => (None, None),
    };
    let Ok(client) = reqwest::Client::builder().no_proxy().build() else {
        finish(&ch, on_exit);
        return;
    };
    let mut state = OpenCode2State::default();
    let started = Instant::now();
    while !ch.stop.load(Ordering::Acquire) {
        let resp = client
            .get(format!("{base}/api/event"))
            .header("Authorization", basic_auth(&password))
            .send()
            .await;
        let mut resp = match resp {
            Ok(r) if r.status().is_success() => r,
            _ => {
                if started.elapsed() >= Duration::from_secs(30) {
                    finish(&ch, on_exit);
                    return;
                }
                tokio_sleep(300).await;
                continue;
            }
        };
        if let Some(b) = boot.take() {
            match opencode_headless_boot_session(&client, &base, &password, true, &b).await {
                Ok((sid, src)) => {
                    state.session = Some(sid.clone());
                    let cfg = ch
                        .opencode
                        .lock()
                        .map(|rt| opencode_native_config(&rt))
                        .unwrap_or_default();
                    feed(
                        &ch,
                        vec![
                            ChannelEvent::Connected,
                            ChannelEvent::Session {
                                id: sid,
                                path: None,
                                source: Some(src.into()),
                            },
                            ChannelEvent::NativeConfig(cfg),
                        ],
                    );
                }
                Err(detail) => {
                    feed(
                        &ch,
                        vec![ChannelEvent::NativeFallback {
                            kind: "compat",
                            reason: format!("{detail}，已改用终端模式重开"),
                        }],
                    );
                    tokio_sleep(250).await;
                    finish(&ch, on_exit);
                    return;
                }
            }
        } else {
            feed(&ch, vec![ChannelEvent::Connected]);
        }
        let mut buf: Vec<u8> = Vec::new();
        while !ch.stop.load(Ordering::Acquire) {
            match resp.chunk().await {
                Ok(Some(bytes)) => {
                    buf.extend_from_slice(&bytes);
                    while let Some(end) = buf.iter().position(|&b| b == b'\n') {
                        let raw: Vec<u8> = buf.drain(..=end).collect();
                        let line = String::from_utf8_lossy(&raw);
                        if let Some(data) = line.trim_end().strip_prefix("data:") {
                            if let Ok(v) = serde_json::from_str::<Value>(data.trim()) {
                                feed(&ch, map_opencode2(&v, &mut state));
                            }
                        }
                    }
                }
                _ => break,
            }
        }
        // 2.x 的事件流同样没有续传游标（官方说明「断线期间的事件会丢」）：断了就交回读屏
        finish(&ch, on_exit);
        return;
    }
}

/// 异步里等一会儿（没有直接依赖 tokio，借阻塞线程池睡）
async fn tokio_sleep(ms: u64) {
    let _ = tauri::async_runtime::spawn_blocking(move || {
        std::thread::sleep(Duration::from_millis(ms))
    })
    .await;
}

fn codex_loop(
    ch: Arc<Channel>,
    port: u16,
    token: String,
    headless: bool,
    on_exit: Option<Arc<dyn Fn() + Send + Sync>>,
) {
    let finish = |ch: &Arc<Channel>, on_exit: Option<Arc<dyn Fn() + Send + Sync>>| {
        if let Ok(mut st) = ch.codex.lock() {
            st.server_endpoint = None;
        }
        disconnect(ch);
        if !ch.stop.load(Ordering::Acquire) {
            if let Some(cb) = on_exit {
                cb();
            }
        }
    };
    // TUI 连上来之前服务就在了；这里连接失败只重试几次
    let mut stream = None;
    for _ in 0..20 {
        if ch.stop.load(Ordering::Acquire) {
            return;
        }
        if let Ok(mut s) = TcpStream::connect(("127.0.0.1", port)) {
            if ws_handshake(&mut s, port, &token).is_ok() {
                stream = Some(s);
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    let Some(stream) = stream else {
        finish(&ch, on_exit);
        return;
    };
    if let Ok(mut st) = ch.codex.lock() {
        st.server_endpoint = Some((port, token.clone()));
    }
    let Ok(writer) = stream.try_clone() else {
        finish(&ch, on_exit);
        return;
    };
    let writer = Arc::new(Mutex::new(writer));
    if let Ok(mut r) = ch.replier.lock() {
        *r = Some(Replier::Codex {
            stream: writer.clone(),
        });
    }
    let init = {
        let mut st = ch.codex.lock().unwrap_or_else(|e| e.into_inner());
        st.call(
            "initialize",
            json!({
                "clientInfo": { "name": "mesa", "title": "Mesa", "version": env!("CARGO_PKG_VERSION") },
                // 声明 experimentalApi 以接收 Codex 审批请求里的完整 availableDecisions 选项清单
                "capabilities": { "experimentalApi": true },
            }),
            "initialize",
        )
    };
    if ws_send(&writer, &init).is_err() {
        finish(&ch, on_exit);
        return;
    }
    let _ = ws_send(&writer, &json!({ "jsonrpc": "2.0", "method": "initialized" }));
    feed(&ch, vec![ChannelEvent::Connected]);
    // 只有双客户端模式才轮询 thread/loaded/list 等 TUI 建线程；无头模式由 Mesa 自己发 thread/start / thread/resume
    if !headless {
        let ch = ch.clone();
        let writer = writer.clone();
        std::thread::spawn(move || {
            for _ in 0..120 {
                if ch.stop.load(Ordering::Acquire) {
                    return;
                }
                let msg = {
                    let mut st = ch.codex.lock().unwrap_or_else(|e| e.into_inner());
                    if st.joined {
                        return;
                    }
                    st.call("thread/loaded/list", json!({}), "loaded")
                };
                if ws_send(&writer, &msg).is_err() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(1000));
            }
        });
    }
    let mut reader = stream;
    let pong_writer = writer.clone();
    let mut pong = move |payload: &[u8]| {
        let mut frame = ws_encode_text(payload);
        frame[0] = 0x8A;
        if let Ok(mut s) = pong_writer.lock() {
            let _ = s.write_all(&frame);
        }
    };
    while !ch.stop.load(Ordering::Acquire) {
        match ws_read_message(&mut reader, &mut pong) {
            Ok(Some(bytes)) => {
                let Ok(v) = serde_json::from_slice::<Value>(&bytes) else {
                    continue;
                };
                if std::env::var("MESA_CHANNEL_DEBUG").is_ok() {
                    eprintln!("codex← {}", v.to_string().chars().take(300).collect::<String>());
                }
                let (events, outgoing) = {
                    let mut st = ch.codex.lock().unwrap_or_else(|e| e.into_inner());
                    map_codex(&v, &mut st)
                };
                let fallback_triggered = events
                    .iter()
                    .any(|e| matches!(e, ChannelEvent::NativeFallback { .. }));
                for msg in outgoing {
                    let _ = ws_send(&writer, &msg);
                }
                feed(&ch, events);
                if fallback_triggered {
                    // 等 flusher（150ms 周期）把 NativeFallback 快照推给前端再触发退出收尾，让前端顺畅改走兼容模式重开
                    std::thread::sleep(Duration::from_millis(250));
                    break;
                }
            }
            _ => break,
        }
    }
    finish(&ch, on_exit);
}

/// PTY 读线程读到程序状态报告（program-status 旁路，或 agy 的 hooks 旁路补 Blocked 审批）
pub(crate) fn program_status_report(pty_id: &str, report: &crate::program_status::Report) {
    let Some(ch) = registry().lock().ok().and_then(|r| r.get(pty_id).cloned()) else {
        // 旁路还没登记（进程刚起、启动时的那一报）：启动时的状态不开回合，丢了无妨
        return;
    };
    let events = match ch.tracker.lock() {
        Ok(t) if t.snap.kind == "program-status" => map_program_status(report, is_open(&t.snap.turn)),
        Ok(t) if t.snap.kind == "hooks" && t.snap.agent == "agy" => {
            map_agy_hooks_program_status(report, &t.snap.turn)
        }
        _ => return,
    };
    feed(&ch, events);
}

/// agy 开了全局 hooks 时（SessionStart / PreInvocation / PreToolUse / PostToolUse / Stop）缺 Notification /
/// PermissionRequest：取 OSC 7501 的 Blocked 补审批提醒、Working 收掉已答的审批，并在 Done / Idle / Error 时同步收尾
/// （避免 agy 漏发 Stop hook 或带非 end_turn reason 时回合永远卡在「还在回复」，2026-11-23 用户截图）
pub(crate) fn map_agy_hooks_program_status(
    r: &crate::program_status::Report,
    turn: &Option<TurnDto>,
) -> Vec<ChannelEvent> {
    use crate::program_status::State;
    match r.state {
        State::Blocked if is_open(turn) => vec![ChannelEvent::ApprovalAsked {
            request_id: None,
            call_id: None,
            name: None,
            input: Value::Null,
            replyable: false,
            detail: r.msg.clone(),
        }],
        State::Working if turn.as_ref().is_some_and(|tr| tr.status == "awaiting_approval") => {
            vec![ChannelEvent::ApprovalResolved { request_id: None }]
        }
        State::Done | State::Idle if is_open(turn) => vec![ChannelEvent::TurnEnd { reason: None }],
        State::Error if is_open(turn) => vec![ChannelEvent::TurnEnd {
            reason: Some("error".into()),
        }],
        _ => Vec::new(),
    }
}

/// PTY 退出（或标签重启 Agent）：收掉旁路进程、连接与目录
pub(crate) fn close_for_pty(pty_id: &str) {
    let _ = close_channel(pty_id);
}

/// 收旁路；Windows 上返回收尾线程（应用退出时要等它杀完进程）
fn close_channel(pty_id: &str) -> Option<std::thread::JoinHandle<()>> {
    let ch = registry().lock().ok().and_then(|mut r| r.remove(pty_id))?;
    ch.stop.store(true, Ordering::Release);
    if let Ok(mut r) = ch.replier.lock() {
        if let Some(Replier::Codex { stream } | Replier::Acp { stream }) = r.take() {
            if let Ok(s) = stream.lock() {
                let _ = s.shutdown(std::net::Shutdown::Both);
            }
        }
    }
    let pid = ch.sidecar_pid.lock().ok().and_then(|mut p| p.take());
    #[cfg(windows)]
    {
        // Windows 上进程开着的文件删不掉（Codex app-server 的 stderr 就写在旁路目录里）：先杀进程树再删目录，
        // 句柄释放慢一拍就稍等重试
        let dir = ch.dir.clone();
        if pid.is_none() && dir.is_none() {
            return None;
        }
        Some(std::thread::spawn(move || {
            if let Some(pid) = pid {
                crate::pty::kill_process_tree(pid);
            }
            if let Some(dir) = dir {
                for _ in 0..10 {
                    if std::fs::remove_dir_all(&dir).is_ok() || !dir.exists() {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
        }))
    }
    #[cfg(not(windows))]
    {
        if let Some(pid) = pid {
            std::thread::spawn(move || crate::pty::kill_process_tree(pid));
        }
        if let Some(dir) = &ch.dir {
            let _ = std::fs::remove_dir_all(dir);
        }
        None
    }
}

/// 应用退出
pub(crate) fn shutdown_all() {
    let ids: Vec<String> = registry()
        .lock()
        .map(|r| r.keys().cloned().collect())
        .unwrap_or_default();
    let pending: Vec<_> = ids.iter().filter_map(|id| close_channel(id)).collect();
    // Windows：等收尾线程把 app-server 杀完再让应用退出（任务组是崩溃时的兜底），最多等 3 秒
    let deadline = Instant::now() + Duration::from_secs(3);
    for handle in pending {
        while !handle.is_finished() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

fn channel_for_tab(tab_id: &str) -> Option<Arc<Channel>> {
    let tab = sanitize_tab(tab_id);
    registry()
        .lock()
        .ok()?
        .values()
        .find(|c| c.ui_tab() == tab)
        .cloned()
}

// ===== Tauri commands =====

/// 前端挂载 / 热更新后取一次当前快照（之后靠 chat-channel-<tabId> 事件）
#[tauri::command]
pub fn chat_channel_snapshot(tab_id: String) -> Option<ChannelSnapshot> {
    let ch = channel_for_tab(&tab_id)?;
    let snap = outbound(&ch.tracker.lock().ok()?.snap);
    Some(snap)
}

/// hooks 家（Claude Code / Kimi / agy）或 agy 的 program-status 旁路在会话文件里已经收尾、旁路却还开着时收掉它：
/// - Claude 在审批菜单里拒绝工具或按 Esc 打断不触发 Stop hook；
/// - Kimi Code 2.6.1 起一轮说完不触发 Stop hook（sessions::kimi_turn_end_after）；
/// - Antigravity CLI 1.5.14 在长回合或生成 artifact 后偶发未发 Stop / OSC 7501 Idle（2026-11-23 用户截图），
///   `program-status` 旁路本身不带会话路径，由前端透传 `file_path` 经 `sessions::agy_turn_end_after` 核对时间戳后收掉。
#[tauri::command]
pub async fn chat_channel_settle_from_transcript(tab_id: String, file_path: Option<String>) -> bool {
    tauri::async_runtime::spawn_blocking(move || settle_from_transcript(&tab_id, file_path.as_deref()))
        .await
        .unwrap_or(false)
}

fn settle_from_transcript(tab_id: &str, hint_path: Option<&str>) -> bool {
    let Some(ch) = channel_for_tab(tab_id) else {
        return false;
    };
    let (agent, path, session_id, started) = {
        let Ok(t) = ch.tracker.lock() else {
            return false;
        };
        let open = t.snap.turn.as_ref().filter(|turn| turn.ended_at.is_none());
        match (t.snap.kind, open) {
            ("hooks", Some(turn))
                if matches!(t.snap.agent.as_str(), "claude-code" | "kimi" | "agy") =>
            {
                (
                    t.snap.agent.clone(),
                    t.snap.transcript_path.clone(),
                    t.snap.session_id.clone(),
                    turn.started_at,
                )
            }
            ("program-status", Some(turn)) if t.snap.agent == "agy" => (
                t.snap.agent.clone(),
                t.snap.transcript_path.clone(),
                t.snap.session_id.clone(),
                turn.started_at,
            ),
            _ => return false,
        }
    };
    let reason = if agent == "kimi" {
        let Some(path) = session_id
            .and_then(|sid| crate::sessions::find_session_sync("kimi", &sid))
            .map(|meta| meta.file_path)
        else {
            return false;
        };
        crate::sessions::kimi_turn_end_after(Path::new(&path), started)
    } else if agent == "agy" {
        let resolved = path
            .or_else(|| hint_path.filter(|p| !p.trim().is_empty()).map(str::to_string))
            .or_else(|| {
                session_id
                    .and_then(|sid| crate::sessions::find_session_sync("agy", &sid))
                    .map(|meta| meta.file_path)
            });
        resolved.and_then(|p| crate::sessions::agy_turn_end_after(Path::new(&p), started))
    } else {
        // 只认这一轮开始之后的标记：上一轮的 turn_duration 一定早于这一轮的 UserPromptSubmit
        path.and_then(|path| crate::sessions::claude_turn_end_after(Path::new(&path), started))
    };
    let Some(reason) = reason else {
        return false;
    };
    feed(&ch, vec![ChannelEvent::TurnEnd { reason: Some(reason.into()) }]);
    true
}

/// 人按了 Esc 打断 Claude、屏上「esc to interrupt」也没了（前端看屏确认后调）：收掉还开着的这一轮（interrupted）。
/// 还没出字就打断时 Claude 把这句退回输入框，会话文件里只留这句提问——没有打断标记、没有 turn_duration，也不发 Stop，
/// [`chat_channel_settle_from_transcript`] 等不到东西，聊天层停下后过一会又被旁路的「在回复」点亮成「思考中」
/// （2026-10-26 用户 Windows 实测 + 抓屏，Claude Code 2.1.310）。只认 hooks 家的 Claude、回合还开着；收了返回 true
#[tauri::command]
pub fn chat_channel_settle_interrupted(tab_id: String) -> bool {
    let Some(ch) = channel_for_tab(&tab_id) else {
        return false;
    };
    {
        let Ok(t) = ch.tracker.lock() else {
            return false;
        };
        let open = t.snap.turn.as_ref().is_some_and(|turn| turn.ended_at.is_none());
        if !(open && t.snap.kind == "hooks" && t.snap.agent == "claude-code") {
            return false;
        }
    }
    feed(&ch, vec![ChannelEvent::TurnEnd { reason: Some("interrupted".into()) }]);
    true
}

/// OpenCode 的单次 Esc 只进入取消提示；通过官方接口停止已核对的这一轮。
#[tauri::command]
pub async fn chat_channel_interrupt(tab_id: String, session_id: String, turn_seq: u32) -> Result<(), String> {
    interrupt_impl(&tab_id, &session_id, turn_seq).await
}

async fn interrupt_impl(tab_id: &str, session_id: &str, turn_seq: u32) -> Result<(), String> {
    let ch = channel_for_tab(tab_id).ok_or("实时通道不可用，请到终端停止")?;
    let kind = {
        let t = ch.tracker.lock().map_err(|_| "实时通道不可用")?;
        if !matches!(t.snap.kind, "opencode" | "codex" | "acp" | "claude-native") || t.snap.connection != Some("connected") {
            return Err("这条实时通道不支持停止，请到终端处理".into());
        }
        // Claude 原生模式在首句 system:init 到达前 session_id 可能为空，此时前端传空串也允许立刻发 interrupt
        let session_matches = t.snap.session_id.as_deref() == Some(session_id)
            || (t.snap.kind == "claude-native" && t.snap.session_id.is_none() && session_id.is_empty());
        if !session_matches
            || t.snap.turn.as_ref().map(|t| t.seq) != Some(turn_seq)
            || !is_open(&t.snap.turn)
        {
            return Err("当前回合已经变化，请按最新状态操作".into());
        }
        t.snap.kind
    };
    if kind == "acp" {
        return acp::cancel(&ch);
    }
    if kind == "claude-native" {
        return claude_native::cancel(&ch);
    }
    if kind == "codex" {
        // 原生模式：turn/interrupt 停的是这一轮，不退出会话；回合由随后的 turn/completed（interrupted）收
        let turn = ch
            .codex
            .lock()
            .map_err(|_| "实时通道不可用")?
            .turn
            .clone()
            .ok_or("找不到正在跑的这一轮，请到终端停止")?;
        let ch2 = ch.clone();
        tauri::async_runtime::spawn_blocking(move || {
            codex_request(&ch2, "turn/interrupt", |thread| json!({ "threadId": thread, "turnId": turn }))
        })
        .await
        .map_err(|e| e.to_string())??;
        return Ok(());
    }
    // 1.x：POST /session/<id>/abort；2.x：POST /api/session/<id>/interrupt
    let (root, password, segments) = {
        let r = ch.replier.lock().map_err(|_| "实时通道不可用")?;
        match r.as_ref() {
            Some(Replier::OpenCode { port, password }) => {
                (format!("http://127.0.0.1:{port}/"), password.clone(), ["session", session_id, "abort"].map(String::from).to_vec())
            }
            Some(Replier::OpenCode2 { base, password }) => (
                format!("{base}/"),
                password.clone(),
                ["api", "session", session_id, "interrupt"].map(String::from).to_vec(),
            ),
            _ => return Err("实时通道已断开，请到终端停止".into()),
        }
    };
    let mut url = reqwest::Url::parse(&root).map_err(|e| e.to_string())?;
    url.path_segments_mut().map_err(|_| "无法构造停止请求")?.extend(segments);
    let response = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(5))
        .build().map_err(|e| e.to_string())?.post(url)
        .header("Authorization", basic_auth(&password)).json(&json!({})).send().await
        .map_err(|e| format!("停止请求失败：{e}"))?;
    if !response.status().is_success() { return Err(format!("停止请求失败（{}）", response.status())); }
    // 官方确认后才收回合；响应到达前已切会话 / 开新一轮时，不触碰新状态。
    if let Ok(mut t) = ch.tracker.lock() {
        if t.snap.session_id.as_deref() == Some(session_id)
            && t.snap.turn.as_ref().map(|t| t.seq) == Some(turn_seq)
            && t.snap.connection == Some("connected") {
            if t.apply(ChannelEvent::TurnEnd { reason: Some("cancelled".into()) }, now_ms()) {
                ch.dirty.store(true, Ordering::Release);
            }
        }
    }
    Ok(())
}

/// Codex 经通道发请求等回包的上限（turn/start、turn/interrupt 本机实测都在 0.1 秒内回）
const CODEX_CALL_TIMEOUT: Duration = Duration::from_secs(10);

/// 原生模式会话内热切权限（不重启进程、不打断后台任务）：Kimi ACP 走 session/set_mode，Claude 走 set_permission_mode
#[tauri::command]
pub async fn chat_channel_set_permission(tab_id: String, tier: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || set_permission_impl(&tab_id, &tier))
        .await
        .map_err(|e| e.to_string())?
}

fn set_permission_impl(tab_id: &str, tier: &str) -> Result<(), String> {
    let ch = channel_for_tab(tab_id).ok_or("实时通道不可用")?;
    let kind = {
        let t = ch.tracker.lock().map_err(|_| "实时通道不可用")?;
        if t.snap.connection != Some("connected") {
            return Err("实时通道未连上，请稍后再试".into());
        }
        t.snap.kind
    };
    match kind {
        "acp" => acp::set_permission(&ch, tier),
        "claude-native" => claude_native::set_permission(&ch, tier),
        "codex" => codex_set_permission(&ch, tier),
        _ => Err("当前模式不支持经通道热切权限".into()),
    }
}

/// 发 Codex 请求并在附带 `collaborationMode` 时兼容旧版 app-server：
/// 返回 `(result, collaboration_mode_applied)`；若服务端因不认识实验字段报错，自动去掉 `collaborationMode` 重试一次。
fn codex_request_with_collaboration_mode(
    ch: &Channel,
    method: &str,
    build_base: impl Fn(&str) -> Value,
    collaboration_mode: Option<&Value>,
) -> Result<(Value, bool), String> {
    if let Some(cm) = collaboration_mode {
        let res = codex_request(ch, method, |thread| {
            let mut body = build_base(thread);
            if let Some(obj) = body.as_object_mut() {
                obj.insert("collaborationMode".into(), cm.clone());
            }
            body
        });
        match res {
            Ok(v) => return Ok((v, true)),
            Err(e) if codex_rejects_collaboration_mode(&e) => {}
            Err(e) => return Err(e),
        }
    }
    codex_request(ch, method, build_base).map(|v| (v, false))
}

fn codex_set_permission(ch: &Channel, tier: &str) -> Result<(), String> {
    let (writable_roots, model, effort, prev_perm, was_plan) = {
        let st = ch.codex.lock().map_err(|_| "实时通道不可用")?;
        (
            st.writable_roots.clone(),
            st.current_model.clone(),
            st.current_effort.clone(),
            st.current_permission.clone(),
            st.plan_mode_applied,
        )
    };
    let next_tier = tier.trim();
    let base_patch = codex_permission_settings(next_tier, &writable_roots)?;
    let want_cm =
        next_tier == "discuss" || was_plan || prev_perm.as_deref() == Some("discuss");
    let cm = want_cm
        .then(|| codex_collaboration_mode(Some(next_tier), model.as_deref(), effort.as_deref()))
        .flatten();
    let (_, cm_applied) = codex_request_with_collaboration_mode(
        ch,
        "thread/settings/update",
        |thread| {
            let mut patch = base_patch.clone();
            if let Some(obj) = patch.as_object_mut() {
                obj.insert("threadId".into(), json!(thread));
            }
            patch
        },
        cm.as_ref(),
    )?;
    if let Ok(mut st) = ch.codex.lock() {
        st.current_permission = Some(next_tier.to_string());
        if next_tier == "discuss" {
            st.plan_mode_applied = cm_applied;
        } else if cm_applied {
            st.plan_mode_applied = false;
        }
    }
    Ok(())
}

/// 原生模式会话内热切模型（不重启进程、不打断后台任务）：ACP 走 session/set_config_option 或 v1 session/set_model，Claude 走 set_model，Codex 走 thread/settings/update
#[tauri::command]
pub async fn chat_channel_set_model(tab_id: String, model: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || set_model_impl(&tab_id, &model))
        .await
        .map_err(|e| e.to_string())?
}

fn set_model_impl(tab_id: &str, model: &str) -> Result<String, String> {
    let ch = channel_for_tab(tab_id).ok_or("实时通道不可用")?;
    let kind = {
        let t = ch.tracker.lock().map_err(|_| "实时通道不可用")?;
        if t.snap.connection != Some("connected") {
            return Err("实时通道未连上，请稍后再试".into());
        }
        t.snap.kind
    };
    match kind {
        "acp" => acp::set_model(&ch, model),
        "claude-native" => claude_native::set_model(&ch, model),
        "codex" => codex_set_model(&ch, model),
        "opencode" => opencode_set_model(&ch, model),
        _ => Err("当前模式不支持经通道热切模型".into()),
    }
}

fn codex_set_model(ch: &Channel, model: &str) -> Result<String, String> {
    let model = model.trim();
    if model.is_empty() {
        return Err("模型名不能为空".into());
    }
    let (perm, effort, was_plan) = {
        let st = ch.codex.lock().map_err(|_| "实时通道不可用")?;
        (
            st.current_permission.clone(),
            st.current_effort.clone(),
            st.plan_mode_applied,
        )
    };
    let cm = (perm.as_deref() == Some("discuss") || was_plan)
        .then(|| codex_collaboration_mode(perm.as_deref().or(Some("discuss")), Some(model), effort.as_deref()))
        .flatten();
    let (_, cm_applied) = codex_request_with_collaboration_mode(
        ch,
        "thread/settings/update",
        |thread| json!({ "threadId": thread, "model": model }),
        cm.as_ref(),
    )?;
    let cfg = {
        let mut st = ch.codex.lock().map_err(|_| "实时通道不可用")?;
        st.current_model = Some(model.to_string());
        if cm_applied {
            st.plan_mode_applied = st.current_permission.as_deref() == Some("discuss");
        }
        codex_native_config(&st)
    };
    feed(ch, vec![ChannelEvent::NativeConfig(cfg)]);
    Ok(model.to_string())
}

/// 原生模式会话内热切思考档（不重启进程、不打断后台任务）：ACP 走 session/set_config_option，Codex 走 thread/settings/update
#[tauri::command]
pub async fn chat_channel_set_effort(tab_id: String, effort: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || set_effort_impl(&tab_id, &effort))
        .await
        .map_err(|e| e.to_string())?
}

fn set_effort_impl(tab_id: &str, effort: &str) -> Result<String, String> {
    let ch = channel_for_tab(tab_id).ok_or("实时通道不可用")?;
    let kind = {
        let t = ch.tracker.lock().map_err(|_| "实时通道不可用")?;
        if t.snap.connection != Some("connected") {
            return Err("实时通道未连上，请稍后再试".into());
        }
        t.snap.kind
    };
    match kind {
        "acp" => acp::set_effort(&ch, effort),
        "codex" => codex_set_effort(&ch, effort),
        _ => Err("当前模式不支持经通道热切思考档".into()),
    }
}

fn codex_set_effort(ch: &Channel, effort: &str) -> Result<String, String> {
    let trimmed = effort.trim();
    let (wire, stored, returned) =
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("default") {
            (Value::Null, "default".to_string(), "default".to_string())
        } else if trimmed.eq_ignore_ascii_case("off") || trimmed.eq_ignore_ascii_case("none") {
            (json!("none"), "none".to_string(), "off".to_string())
        } else {
            (json!(trimmed), trimmed.to_string(), trimmed.to_string())
        };
    let (perm, model, was_plan) = {
        let st = ch.codex.lock().map_err(|_| "实时通道不可用")?;
        (
            st.current_permission.clone(),
            st.current_model.clone(),
            st.plan_mode_applied,
        )
    };
    let cm = (perm.as_deref() == Some("discuss") || was_plan)
        .then(|| codex_collaboration_mode(perm.as_deref().or(Some("discuss")), model.as_deref(), Some(&stored)))
        .flatten();
    let (_, cm_applied) = codex_request_with_collaboration_mode(
        ch,
        "thread/settings/update",
        |thread| json!({ "threadId": thread, "effort": wire }),
        cm.as_ref(),
    )?;
    let cfg = {
        let mut st = ch.codex.lock().map_err(|_| "实时通道不可用")?;
        st.current_effort = Some(stored);
        if cm_applied {
            st.plan_mode_applied = st.current_permission.as_deref() == Some("discuss");
        }
        codex_native_config(&st)
    };
    feed(ch, vec![ChannelEvent::NativeConfig(cfg)]);
    Ok(returned)
}

/// 原生模式（docs/design-chat-native-mode.md）：聊天层经 Codex 官方通道发起这一轮，不往终端里敲键。
/// 终端里的远程 TUI 是同一线程的另一个客户端，照样显示这一轮、照样能答审批（2026-11-26 0.172 实测）
#[tauri::command]
pub async fn chat_channel_send(tab_id: String, text: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || send_impl(&tab_id, &text))
        .await
        .map_err(|e| e.to_string())?
}

fn send_impl(tab_id: &str, text: &str) -> Result<(), String> {
    let text = text.trim();
    if text.is_empty() {
        return Ok(());
    }
    let ch = channel_for_tab(tab_id).ok_or("实时通道不可用，请切到终端发送")?;
    match ch.tracker.lock().map(|t| t.snap.kind).unwrap_or("") {
        "acp" => return acp::send(&ch, text),
        "claude-native" => return claude_native::send(&ch, text),
        "qwen" => return qwen_submit(&ch, text),
        "opencode" => return opencode_prompt(&ch, text),
        _ => {}
    }
    let running = {
        let t = ch.tracker.lock().map_err(|_| "实时通道不可用")?;
        if t.snap.kind != "codex" || t.snap.connection != Some("connected") {
            return Err("实时通道不可用，请切到终端发送".into());
        }
        is_open(&t.snap.turn)
    };
    if text == "/compact" {
        if running {
            return Err("这一轮还没结束，等它结束再压缩上下文".into());
        }
        codex_request(&ch, "thread/compact/start", |thread| {
            json!({ "threadId": thread })
        })?;
        feed(&ch, vec![ChannelEvent::Notice("正在压缩上下文".into())]);
        return Ok(());
    }
    if running {
        // 这一轮还在跑：同终端里回合中按回车，插进正在跑的这一轮（turn/steer，带当前回合 id 作前提，
        // 回合刚好换了就被拒、不会插错轮）
        let turn = ch
            .codex
            .lock()
            .map_err(|_| "实时通道不可用")?
            .turn
            .clone()
            .ok_or("这一轮还没结束，等它结束或先停止再发")?;
        codex_request(&ch, "turn/steer", |thread| {
            json!({ "threadId": thread, "expectedTurnId": turn, "input": [{ "type": "text", "text": text }] })
        })?;
        return Ok(());
    }
    let (perm, model, effort, was_plan) = {
        let st = ch.codex.lock().map_err(|_| "实时通道不可用")?;
        (
            st.current_permission.clone(),
            st.current_model.clone(),
            st.current_effort.clone(),
            st.plan_mode_applied,
        )
    };
    let want_plan = perm.as_deref() == Some("discuss");
    let cm = if want_plan {
        codex_collaboration_mode(Some("discuss"), model.as_deref(), effort.as_deref())
    } else if was_plan {
        codex_collaboration_mode(perm.as_deref().or(Some("ask")), model.as_deref(), effort.as_deref())
    } else {
        None
    };
    let (result, cm_applied) = codex_request_with_collaboration_mode(
        &ch,
        "turn/start",
        |thread| json!({ "threadId": thread, "input": [{ "type": "text", "text": text }] }),
        cm.as_ref(),
    )?;
    if let Ok(mut st) = ch.codex.lock() {
        st.has_rollout = true;
        if cm_applied {
            st.plan_mode_applied = want_plan;
        }
        if let Some(id) = result.pointer("/turn/id").and_then(Value::as_str) {
            st.turn = Some(id.to_string());
        }
    }
    // 新线程第一轮之前订阅不上（还没有 rollout），turn/started 可能收不到：回包到了就是回合已开，这里先开；
    // 订阅由随后的 thread/status/changed（active）补上
    feed(&ch, vec![ChannelEvent::TurnStart]);
    Ok(())
}

/// Qwen：命令文件追加一条 submit（Dual Output 官方命令，忙时 Qwen 自己排到下一轮；只有 submit 与确认回复两种命令，没有停止）
fn qwen_submit(ch: &Channel, text: &str) -> Result<(), String> {
    let input = match ch.replier.lock().map_err(|_| "实时通道已关闭")?.as_ref() {
        Some(Replier::Qwen { input }) => input.clone(),
        _ => return Err("实时通道不可用，请切到终端发送".into()),
    };
    let line = json!({ "type": "submit", "text": text }).to_string();
    let mut f = std::fs::OpenOptions::new().append(true).open(&input).map_err(|e| format!("没发出去：{e}"))?;
    writeln!(f, "{line}").map_err(|e| format!("没发出去：{e}"))?;
    Ok(())
}

/// OpenCode 1.x / 2.x 原地热切模型（同 provider 内已注册的模型零重启切换）
fn opencode_set_model(ch: &Channel, model: &str) -> Result<String, String> {
    let trimmed = model.trim();
    if trimmed.is_empty() {
        return Err("模型名不能为空".into());
    }
    let (provider_id, model_id) = {
        let rt = ch.opencode.lock().map_err(|_| "实时通道不可用")?;
        let (pid, mid) = if let Some((p, m)) = trimmed.split_once('/') {
            (p.trim().to_string(), m.trim().to_string())
        } else {
            let p = rt
                .provider_id
                .clone()
                .ok_or("当前 OpenCode 连接缺少 provider 配置，请重开切模型")?;
            (p, trimmed.to_string())
        };
        if pid.is_empty() || mid.is_empty() {
            return Err("模型名不能为空".into());
        }
        if !rt.available_models.is_empty() && !rt.available_models.iter().any(|m| m == &mid) {
            return Err(format!("模型 {mid} 不在当前连接清单内，需要重开切换"));
        }
        (pid, mid)
    };
    let v2 = ch
        .replier
        .lock()
        .map_err(|_| "实时通道已关闭")?
        .as_ref()
        .and_then(|r| match r {
            Replier::OpenCode2 { base, password } => Some((base.clone(), password.clone())),
            _ => None,
        });
    if let Some((base, password)) = v2 {
        let sid = ch
            .tracker
            .lock()
            .ok()
            .and_then(|t| t.snap.session_id.clone())
            .ok_or("还没认出这段对话，稍等一下再试")?;
        let mut url =
            reqwest::Url::parse(&format!("{}/", base.trim_end_matches('/'))).map_err(|e| e.to_string())?;
        url.path_segments_mut()
            .map_err(|_| "无法构造切模型请求")?
            .extend(["api", "session", sid.as_str(), "model"]);
        let body = json!({ "model": { "providerID": provider_id, "id": model_id } });
        let status = tauri::async_runtime::block_on(async move {
            reqwest::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(10))
                .build()
                .map_err(|e| e.to_string())?
                .post(url)
                .header("Authorization", basic_auth(&password))
                .json(&body)
                .send()
                .await
                .map(|r| r.status())
                .map_err(|e| format!("切模型失败：{e}"))
        })?;
        if !status.is_success() {
            return Err(format!("切模型失败（{status}）"));
        }
    }
    let cfg = {
        let mut rt = ch.opencode.lock().map_err(|_| "实时通道不可用")?;
        rt.provider_id = Some(provider_id);
        rt.model_id = Some(model_id.clone());
        opencode_native_config(&rt)
    };
    feed(ch, vec![ChannelEvent::NativeConfig(cfg)]);
    Ok(model_id)
}

/// OpenCode 1.x（`POST /session/<id>/prompt_async` / `/summarize`）与 2.x（`POST /api/session/<id>/prompt` / `/compact`）
/// 发送请求的 URL 与请求体（纯函数，单测钉住）
fn opencode_prompt_request(
    replier: &Replier,
    sid: &str,
    text: &str,
) -> Result<(reqwest::Url, String, Value), String> {
    opencode_prompt_request_with_runtime(replier, sid, text, &OpenCodeRuntime::default())
}

fn opencode_prompt_request_with_runtime(
    replier: &Replier,
    sid: &str,
    text: &str,
    rt: &OpenCodeRuntime,
) -> Result<(reqwest::Url, String, Value), String> {
    let compact = text.trim() == "/compact";
    let (root, password, segments, body) = match replier {
        Replier::OpenCode { port, password } => {
            if compact {
                let (Some(pid), Some(mid)) = (rt.provider_id.as_deref(), rt.model_id.as_deref()) else {
                    return Err("当前连接缺少模型信息，请改用终端执行 /compact".into());
                };
                (
                    format!("http://127.0.0.1:{port}/"),
                    password.clone(),
                    vec!["session", sid, "summarize"],
                    json!({ "providerID": pid, "modelID": mid }),
                )
            } else {
                let mut obj = serde_json::Map::new();
                obj.insert("parts".into(), json!([{ "type": "text", "text": text }]));
                if let (Some(pid), Some(mid)) = (rt.provider_id.as_deref(), rt.model_id.as_deref()) {
                    obj.insert("model".into(), json!({ "providerID": pid, "modelID": mid }));
                }
                if rt.discuss {
                    obj.insert("agent".into(), json!("plan"));
                }
                (
                    format!("http://127.0.0.1:{port}/"),
                    password.clone(),
                    vec!["session", sid, "prompt_async"],
                    Value::Object(obj),
                )
            }
        }
        Replier::OpenCode2 { base, password } => {
            if compact {
                (
                    format!("{}/", base.trim_end_matches('/')),
                    password.clone(),
                    vec!["api", "session", sid, "compact"],
                    json!({}),
                )
            } else {
                (
                    format!("{}/", base.trim_end_matches('/')),
                    password.clone(),
                    vec!["api", "session", sid, "prompt"],
                    json!({ "text": text }),
                )
            }
        }
        _ => return Err("这版 OpenCode 还不能从聊天直接发，请改用终端模式打开".into()),
    };
    let mut url = reqwest::Url::parse(&root).map_err(|e| e.to_string())?;
    url.path_segments_mut()
        .map_err(|_| "无法构造发送请求")?
        .extend(segments);
    Ok((url, password, body))
}

/// OpenCode 1.x / 2.x 原生发话（1.x：1.19.5 OpenAPI `prompt_async` / `summarize`；2.x：2.4.2 OpenAPI `/api/session/<id>/prompt` / `compact`）
fn opencode_prompt(ch: &Channel, text: &str) -> Result<(), String> {
    let (sid, running) = {
        let t = ch.tracker.lock().map_err(|_| "实时通道不可用")?;
        (
            t.snap
                .session_id
                .clone()
                .ok_or("还没认出这段对话，稍等一下再发")?,
            is_open(&t.snap.turn),
        )
    };
    let compact = text.trim() == "/compact";
    if compact && running {
        return Err("这一轮还没结束，等它结束再压缩上下文".into());
    }
    let rt = ch.opencode.lock().map(|r| r.clone()).unwrap_or_default();
    let (url, password, body) = {
        let guard = ch.replier.lock().map_err(|_| "实时通道已关闭")?;
        let replier = guard
            .as_ref()
            .ok_or_else(|| "这版 OpenCode 还不能从聊天直接发，请改用终端模式打开".to_string())?;
        opencode_prompt_request_with_runtime(replier, &sid, text, &rt)?
    };
    let status = tauri::async_runtime::block_on(async move {
        reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| e.to_string())?
            .post(url)
            .header("Authorization", basic_auth(&password))
            .json(&body)
            .send()
            .await
            .map(|r| r.status())
            .map_err(|e| format!("没发出去：{e}"))
    })?;
    if !status.is_success() {
        return Err(format!("没发出去（{status}）"));
    }
    if compact {
        feed(ch, vec![ChannelEvent::Notice("正在压缩上下文".into())]);
    }
    Ok(())
}

/// 经 Codex 通道发一个请求并等它的回包；返回 result，出错时用 CLI 的原话（脱敏）。`params` 拿到当前线程 id
fn codex_request(ch: &Channel, method: &str, params: impl FnOnce(&str) -> Value) -> Result<Value, String> {
    let writer = match ch.replier.lock().map_err(|_| "实时通道已关闭")?.as_ref() {
        Some(Replier::Codex { stream }) => stream.clone(),
        _ => return Err("实时通道已断开，请切到终端".into()),
    };
    let (tx, rx) = std::sync::mpsc::channel();
    let (msg, id) = {
        let mut st = ch.codex.lock().map_err(|_| "实时通道已关闭")?;
        let thread = st.thread.clone().ok_or("还没认出这段对话，稍等一下再试")?;
        let msg = st.call(method, params(&thread), "native");
        let id = msg.get("id").and_then(Value::as_i64).unwrap_or_default();
        st.waiters.insert(id, tx);
        (msg, id)
    };
    let waited = ws_send(&writer, &msg).and_then(|_| {
        rx.recv_timeout(CODEX_CALL_TIMEOUT)
            .map_err(|_| "Codex 没有回应，请切到终端查看".to_string())
    });
    if let Ok(mut st) = ch.codex.lock() {
        st.waiters.remove(&id);
    }
    codex_reply_result(waited?)
}

fn codex_reply_result(reply: Value) -> Result<Value, String> {
    if let Some(e) = reply.get("error") {
        let text = e.get("message").and_then(Value::as_str).unwrap_or("Codex 拒绝了这次请求");
        return Err(crate::sessions::redact_sensitive_text(text));
    }
    Ok(reply.get("result").cloned().unwrap_or(Value::Null))
}

/// 聊天层「等你决定」卡上点了按钮：经这家官方的回复通道送回（decision = allow | allow_always | deny）。
/// 只送用户点的那一项；终端里已经答过的，CLI 会回「已处理」并丢掉这条，不会出错。
#[tauri::command]
pub async fn chat_channel_reply(
    tab_id: String,
    request_id: String,
    decision: String,
    // 原生提问表单的答案（Claude 按题目文本、Codex 按 question.id 映射答案）；其余审批不带
    answers: Option<Value>,
    // 原生模式 Claude 拒绝时交给模型的话（「接着改方案」写的意见）；不带用默认的一句
    message: Option<String>,
) -> Result<(), String> {
    reply_impl(&tab_id, &request_id, &decision, answers.as_ref(), message.as_deref()).await
}

async fn reply_impl(
    tab_id: &str,
    request_id: &str,
    decision: &str,
    answers: Option<&Value>,
    message: Option<&str>,
) -> Result<(), String> {
    let (tab_id, request_id, decision) = (tab_id.to_string(), request_id.to_string(), decision.to_string());
    let ch = channel_for_tab(&tab_id).ok_or("这个标签没有可回复的旁路")?;
    let allow = matches!(decision.as_str(), "allow" | "allow_always");
    let always = decision == "allow_always";
    let is_codex_choice = decision.starts_with("codex:");
    if !allow && decision != "deny" && !is_codex_choice {
        return Err(format!("不认识的选择: {decision}"));
    }
    enum Plan {
        Qwen(PathBuf),
        OpenCode(u16, String),
        OpenCode2(String, String),
        Codex(Arc<Mutex<TcpStream>>),
        Acp,
    }
    let plan = {
        let r = ch.replier.lock().map_err(|_| "旁路已关闭")?;
        match r.as_ref() {
            Some(Replier::Qwen { input }) => Plan::Qwen(input.clone()),
            Some(Replier::OpenCode { port, password }) => Plan::OpenCode(*port, password.clone()),
            Some(Replier::OpenCode2 { base, password }) => Plan::OpenCode2(base.clone(), password.clone()),
            Some(Replier::Codex { stream }) => Plan::Codex(stream.clone()),
            Some(Replier::Acp { .. }) => Plan::Acp,
            None => return Err("这一家只能在终端菜单里回答".into()),
        }
    };
    if is_codex_choice && !matches!(plan, Plan::Codex(_)) {
        return Err(format!("不认识的选择: {decision}"));
    }
    match plan {
        Plan::Acp => {
            if ch.tracker.lock().map(|t| t.snap.kind == "claude-native").unwrap_or(false) {
                claude_native::reply(&ch, &request_id, &decision, answers, message)?
            } else {
                acp::reply(&ch, &request_id, &decision)?
            }
        }
        Plan::Qwen(input) => {
            let line = json!({ "type": "confirmation_response", "request_id": request_id, "allowed": allow })
                .to_string();
            let mut f = std::fs::OpenOptions::new()
                .append(true)
                .open(&input)
                .map_err(|e| format!("写入回复失败: {e}"))?;
            writeln!(f, "{line}").map_err(|e| format!("写入回复失败: {e}"))?;
        }
        Plan::OpenCode(port, password) => {
            let reply = if always {
                "always"
            } else if allow {
                "once"
            } else {
                "reject"
            };
            let client = reqwest::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(5))
                .build()
                .map_err(|e| e.to_string())?;
            let resp = client
                .post(format!("http://127.0.0.1:{port}/permission/{request_id}/reply"))
                .header("Authorization", basic_auth(&password))
                .json(&json!({ "reply": reply }))
                .send()
                .await
                .map_err(|e| format!("回复失败: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("回复失败（{}）", resp.status()));
            }
        }
        Plan::OpenCode2(base, password) => {
            // 2.x 的回复挂在会话下：审批卡只出自正在跟的会话
            let sid = ch
                .tracker
                .lock()
                .ok()
                .and_then(|t| t.snap.session_id.clone())
                .ok_or("还没认出这段对话，请到终端里回答")?;
            let decision = if always {
                "always"
            } else if allow {
                "once"
            } else {
                "reject"
            };
            let mut url = reqwest::Url::parse(&format!("{base}/")).map_err(|e| e.to_string())?;
            url.path_segments_mut()
                .map_err(|_| "无法构造回复请求")?
                .extend(["api", "session", sid.as_str(), "permission", request_id.as_str(), "reply"]);
            let resp = reqwest::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(5))
                .build()
                .map_err(|e| e.to_string())?
                .post(url)
                .header("Authorization", basic_auth(&password))
                .json(&json!({ "decision": decision }))
                .send()
                .await
                .map_err(|e| format!("回复失败: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("回复失败（{}）", resp.status()));
            }
        }
        Plan::Codex(stream) => {
            let pending = {
                let st = ch.codex.lock().map_err(|_| "旁路已关闭")?;
                st.pending
                    .get(&request_id)
                    .cloned()
                    .ok_or("这条请求已经处理过了")?
            };
            if pending.method == "item/tool/requestUserInput" {
                if pending.question_keys.is_empty() {
                    return Err("这类请求请在终端里回答".into());
                }
                let result = codex_request_user_input_result(&pending, &decision, answers);
                ws_send(
                    &stream,
                    &json!({ "jsonrpc": "2.0", "id": pending.rpc_id, "result": result }),
                )?;
                if let Ok(mut st) = ch.codex.lock() {
                    st.pending.remove(&request_id);
                }
                // 提问表单回包已送出：立即清掉卡片（同 claude_native::reply），避免短时变为 replyable=false 闪现终端兜底卡或误拉起延迟 TUI
                feed(&ch, vec![ChannelEvent::ApprovalResolved { request_id: Some(request_id.clone()) }]);
                return Ok(());
            }
            if !pending.method.ends_with("requestApproval") {
                return Err("这类请求请在终端里回答".into());
            }
            let resolved = codex_resolve_decision(&pending, &decision)?;
            ws_send(
                &stream,
                &json!({ "jsonrpc": "2.0", "id": pending.rpc_id, "result": { "decision": resolved } }),
            )?;
        }
    }
    // 卡片等 CLI 回「已处理」再撤；这里先标一下，免得用户连点
    if let Ok(mut t) = ch.tracker.lock() {
        if let Some(a) = t.snap.approval.as_mut() {
            if a.request_id.as_deref() == Some(request_id.as_str()) {
                a.replyable = false;
                ch.dirty.store(true, Ordering::Release);
            }
        }
    }
    Ok(())
}

/// 运行中 Codex 私有 `app-server` 连接信息（供侧边提问复用，避免另起 `codex exec` 冷启动）
#[derive(Debug, Clone)]
pub(crate) struct CodexRunningServer {
    pub(crate) port: u16,
    pub(crate) token: String,
    pub(crate) model: Option<String>,
    pub(crate) has_rollout: bool,
}

/// 按主会话 thread id 查找当前正在运行的私有 `codex app-server`
pub(crate) fn codex_server_for_session(session_id: &str) -> Option<CodexRunningServer> {
    let want = session_id.trim();
    if want.is_empty() {
        return None;
    }
    let channels: Vec<Arc<Channel>> = registry().lock().ok()?.values().cloned().collect();
    for ch in channels {
        if ch.stop.load(Ordering::Acquire) {
            continue;
        }
        let Ok(st) = ch.codex.lock() else { continue };
        if st.thread.as_deref() == Some(want) {
            if let Some((port, ref token)) = st.server_endpoint {
                return Some(CodexRunningServer {
                    port,
                    token: token.clone(),
                    model: st.current_model.clone(),
                    has_rollout: st.has_rollout,
                });
            }
        }
    }
    None
}

pub(crate) struct CodexAsideForkReq {
    pub(crate) port: u16,
    pub(crate) token: String,
    pub(crate) thread_id: String,
    pub(crate) cwd: String,
    pub(crate) model: Option<String>,
    pub(crate) prompt: String,
}

pub(crate) struct CodexForkAnswer {
    pub(crate) text: String,
    pub(crate) events: Vec<crate::usage::UsageEvent>,
}

pub(crate) enum CodexForkError {
    /// 服务端不支持或无法分叉（如旧版 Codex / 未落盘线程 / 连接瞬间失效），调用方应静默回落 `codex exec --ephemeral`
    Fallback(String),
    /// 用户主动停止取消
    Cancelled,
    /// 回合已启动后模型/服务端报错
    Failed(String),
}

pub(crate) fn codex_fork_params(thread_id: &str, cwd: &str, model: Option<&str>) -> Value {
    let mut params = serde_json::Map::new();
    params.insert("threadId".into(), json!(thread_id));
    params.insert("ephemeral".into(), json!(true));
    params.insert("sandbox".into(), json!("read-only"));
    params.insert("approvalPolicy".into(), json!("never"));
    params.insert("excludeTurns".into(), json!(true));
    params.insert("cwd".into(), json!(cwd));
    if let Some(m) = model.map(str::trim).filter(|s| !s.is_empty()) {
        params.insert("model".into(), json!(m));
    }
    Value::Object(params)
}

pub(crate) fn codex_token_usage_event(
    last: &Value,
    model: Option<&str>,
    day: &str,
) -> Option<crate::usage::UsageEvent> {
    let num = |k: &str| last.get(k).and_then(Value::as_u64).unwrap_or(0);
    let raw_input = num("inputTokens");
    let cache_read = num("cachedInputTokens");
    let cache_write = num("cacheWriteInputTokens");
    let output = num("outputTokens");
    let input = crate::usage::uncached_input(raw_input, cache_read, cache_write);
    if input + output + cache_read + cache_write == 0 {
        return None;
    }
    Some(crate::usage::UsageEvent {
        day: day.to_string(),
        model: model.unwrap_or("").to_string(),
        input,
        output,
        cache_read,
        cache_write,
        ..Default::default()
    })
}

/// 复用主对话已常驻的 Codex `app-server`，经独立短连 WebSocket 发起 `ephemeral + read-only` 线程分叉问答：
/// - 继承主线程完整上下文、零额外进程冷启动、不写任何 rollout 文件、不打断正在运行的主线程；
/// - 实时推送脱敏正文与只读工具步骤；取消时立刻 `turn/interrupt` + `thread/unsubscribe`。
pub(crate) fn codex_ephemeral_fork_ask(
    req: CodexAsideForkReq,
    cancel: Arc<AtomicBool>,
    mut on_update: Option<&mut (dyn FnMut(crate::project_assistant::StreamUpdate) + '_)>,
) -> Result<CodexForkAnswer, CodexForkError> {
    use std::net::SocketAddr;
    use std::sync::mpsc;

    if cancel.load(Ordering::Acquire) {
        return Err(CodexForkError::Cancelled);
    }
    let addr = SocketAddr::from(([127, 0, 0, 1], req.port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(3))
        .map_err(|e| CodexForkError::Fallback(format!("连接 Codex app-server 失败: {e}")))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    ws_handshake(&mut stream, req.port, &req.token)
        .map_err(|e| CodexForkError::Fallback(format!("Codex app-server 握手失败: {e}")))?;
    let _ = stream.set_read_timeout(None);

    let writer = stream
        .try_clone()
        .map_err(|e| CodexForkError::Fallback(format!("复制连接失败: {e}")))?;
    let writer = Arc::new(Mutex::new(writer));
    let (tx, rx) = mpsc::channel::<Value>();
    let pong_writer = writer.clone();
    let reader_handle = std::thread::spawn(move || {
        let mut reader = stream;
        let mut pong = move |payload: &[u8]| {
            let mut frame = ws_encode_text(payload);
            frame[0] = 0x8A;
            if let Ok(mut s) = pong_writer.lock() {
                let _ = s.write_all(&frame);
            }
        };
        while let Ok(Some(bytes)) = ws_read_message(&mut reader, &mut pong) {
            if let Ok(v) = serde_json::from_slice::<Value>(&bytes) {
                if tx.send(v).is_err() {
                    break;
                }
            }
        }
    });

    struct SocketCloser {
        writer: Arc<Mutex<TcpStream>>,
        fork_tid: Option<String>,
        reader: Option<std::thread::JoinHandle<()>>,
    }
    impl Drop for SocketCloser {
        fn drop(&mut self) {
            if let Some(ref tid) = self.fork_tid {
                let _ = ws_send(
                    &self.writer,
                    &json!({ "jsonrpc": "2.0", "id": 99, "method": "thread/unsubscribe", "params": { "threadId": tid } }),
                );
            }
            if let Ok(s) = self.writer.lock() {
                let _ = s.shutdown(std::net::Shutdown::Both);
            }
            if let Some(h) = self.reader.take() {
                let _ = h.join();
            }
        }
    }
    let mut closer = SocketCloser {
        writer: writer.clone(),
        fork_tid: None,
        reader: Some(reader_handle),
    };

    let wait_reply = |target_id: i64, timeout: Duration, cancel: &AtomicBool, rx: &mpsc::Receiver<Value>| -> Result<Value, CodexForkError> {
        let deadline = Instant::now() + timeout;
        loop {
            if cancel.load(Ordering::Acquire) {
                return Err(CodexForkError::Cancelled);
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(CodexForkError::Fallback("等待 Codex app-server 回包超时".into()));
            }
            match rx.recv_timeout(left.min(Duration::from_millis(100))) {
                Ok(v) if v.get("id").and_then(Value::as_i64) == Some(target_id) => return Ok(v),
                Ok(_) => continue,
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(CodexForkError::Fallback("Codex app-server 连接已断开".into()));
                }
            }
        }
    };

    // 1. initialize + initialized
    ws_send(
        &writer,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "clientInfo": { "name": "mesa-aside", "title": "Mesa Aside", "version": env!("CARGO_PKG_VERSION") },
                "capabilities": { "experimentalApi": true },
            }
        }),
    )
    .map_err(CodexForkError::Fallback)?;
    let init_res = wait_reply(1, Duration::from_secs(10), &cancel, &rx)?;
    if init_res.get("error").is_some() {
        return Err(CodexForkError::Fallback("Codex app-server initialize 失败".into()));
    }
    ws_send(&writer, &json!({ "jsonrpc": "2.0", "method": "initialized", "params": {} }))
        .map_err(CodexForkError::Fallback)?;

    // 2. thread/fork（ephemeral + read-only + approvalPolicy=never）
    let fork_params = codex_fork_params(&req.thread_id, &req.cwd, req.model.as_deref());
    ws_send(
        &writer,
        &json!({ "jsonrpc": "2.0", "id": 2, "method": "thread/fork", "params": fork_params }),
    )
    .map_err(CodexForkError::Fallback)?;
    let fork_res = wait_reply(2, Duration::from_secs(15), &cancel, &rx)?;
    if let Some(err) = fork_res.get("error") {
        let msg = err.get("message").and_then(Value::as_str).unwrap_or("thread/fork 失败");
        return Err(CodexForkError::Fallback(msg.to_string()));
    }
    let fork_tid = fork_res
        .pointer("/result/thread/id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| CodexForkError::Fallback("thread/fork 未返回新线程 id".into()))?
        .to_string();
    closer.fork_tid = Some(fork_tid.clone());

    // 3. turn/start
    ws_send(
        &writer,
        &json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "turn/start",
            "params": {
                "threadId": fork_tid,
                "input": [{ "type": "text", "text": req.prompt }],
            }
        }),
    )
    .map_err(|e| CodexForkError::Failed(format!("发起侧边问答失败: {e}")))?;

    let secrets = crate::profiles::stored_secrets();
    let today = crate::usage::today_local();
    let deadline = Instant::now() + Duration::from_secs(240);
    let mut turn_id: Option<String> = None;
    let mut live_text = String::new();
    let mut final_text: Option<String> = None;
    let mut last_emit: Option<Instant> = None;
    let mut last_step: Option<String> = None;
    let mut usage_events: Vec<crate::usage::UsageEvent> = Vec::new();
    let mut interrupt_sent = false;
    let mut cancel_grace: Option<Instant> = None;

    loop {
        if cancel.load(Ordering::Acquire) {
            if !interrupt_sent {
                interrupt_sent = true;
                if let Some(ref tid) = turn_id {
                    let _ = ws_send(
                        &writer,
                        &json!({ "jsonrpc": "2.0", "id": 4, "method": "turn/interrupt", "params": { "threadId": fork_tid, "turnId": tid } }),
                    );
                }
                cancel_grace = Some(Instant::now() + Duration::from_secs(2));
            }
            if cancel_grace.is_some_and(|g| Instant::now() >= g) || turn_id.is_none() {
                return Err(CodexForkError::Cancelled);
            }
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            if let Some(ref tid) = turn_id {
                let _ = ws_send(
                    &writer,
                    &json!({ "jsonrpc": "2.0", "id": 4, "method": "turn/interrupt", "params": { "threadId": fork_tid, "turnId": tid } }),
                );
            }
            return Err(CodexForkError::Failed("侧边提问超时（超过 4 分钟）".into()));
        }
        let msg = match rx.recv_timeout(left.min(Duration::from_millis(100))) {
            Ok(v) => v,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                if cancel.load(Ordering::Acquire) {
                    return Err(CodexForkError::Cancelled);
                }
                return Err(CodexForkError::Failed("Codex 服务中途断开连接".into()));
            }
        };

        if msg.get("id").and_then(Value::as_i64) == Some(3) {
            if let Some(err) = msg.get("error") {
                let emsg = err
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("Codex 拒绝了这次侧边提问");
                return Err(CodexForkError::Failed(crate::sessions::redact_sensitive_text(emsg)));
            }
            if let Some(tid) = msg.pointer("/result/turn/id").and_then(Value::as_str) {
                turn_id = Some(tid.to_string());
            }
            continue;
        }

        let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
        let params = msg.get("params").unwrap_or(&Value::Null);
        if params.get("threadId").and_then(Value::as_str) != Some(fork_tid.as_str()) {
            continue;
        }

        match method {
            "turn/started" => {
                if let Some(tid) = params.pointer("/turn/id").and_then(Value::as_str) {
                    turn_id = Some(tid.to_string());
                }
            }
            "item/agentMessage/delta" => {
                if let Some(delta) = params.get("delta").and_then(Value::as_str) {
                    if !delta.is_empty() {
                        let was_empty = live_text.is_empty();
                        live_text.push_str(delta);
                        let due = was_empty
                            || last_emit.is_none_or(|t| t.elapsed() >= Duration::from_millis(120));
                        if due {
                            last_emit = Some(Instant::now());
                            if let Some(cb) = on_update.as_deref_mut() {
                                cb(crate::project_assistant::StreamUpdate {
                                    text: Some(crate::sessions::redact_sensitive_text_with(&live_text, &secrets)),
                                    step: None,
                                });
                            }
                        }
                    }
                }
            }
            "item/started" | "item/completed" => {
                let item = params.get("item").unwrap_or(&Value::Null);
                let kind = item.get("type").and_then(Value::as_str).unwrap_or("");
                match kind {
                    "commandExecution" => {
                        if !live_text.is_empty() {
                            live_text.clear();
                            if let Some(cb) = on_update.as_deref_mut() {
                                cb(crate::project_assistant::StreamUpdate {
                                    text: Some(String::new()),
                                    step: None,
                                });
                            }
                        }
                        let cmd = item
                            .get("command")
                            .and_then(|v| {
                                v.as_str().map(str::to_string).or_else(|| {
                                    v.as_array().map(|arr| {
                                        arr.iter()
                                            .filter_map(Value::as_str)
                                            .collect::<Vec<_>>()
                                            .join(" ")
                                    })
                                })
                            })
                            .unwrap_or_default();
                        if !cmd.is_empty() {
                            let step = crate::project_assistant::describe_shell_step(&req.cwd, &cmd);
                            if last_step.as_deref() != Some(step.as_str()) {
                                last_step = Some(step.clone());
                                if let Some(cb) = on_update.as_deref_mut() {
                                    cb(crate::project_assistant::StreamUpdate {
                                        text: None,
                                        step: Some(crate::sessions::redact_sensitive_text_with(&step, &secrets)),
                                    });
                                }
                            }
                        }
                    }
                    "reasoning" if method == "item/completed" => {
                        let summary = item
                            .get("summary")
                            .and_then(Value::as_array)
                            .and_then(|arr| arr.iter().find_map(Value::as_str))
                            .or_else(|| item.get("text").and_then(Value::as_str))
                            .unwrap_or("");
                        let first = summary
                            .lines()
                            .find(|l| !l.trim().is_empty())
                            .unwrap_or("")
                            .trim()
                            .trim_matches('*');
                        if !first.is_empty() {
                            let step = format!("在想：{}", first.chars().take(40).collect::<String>());
                            if last_step.as_deref() != Some(step.as_str()) {
                                last_step = Some(step.clone());
                                if let Some(cb) = on_update.as_deref_mut() {
                                    cb(crate::project_assistant::StreamUpdate {
                                        text: None,
                                        step: Some(crate::sessions::redact_sensitive_text_with(&step, &secrets)),
                                    });
                                }
                            }
                        }
                    }
                    "agentMessage" if method == "item/completed" => {
                        if let Some(t) = item.get("text").and_then(Value::as_str) {
                            let trimmed = t.trim();
                            if !trimmed.is_empty() {
                                final_text = Some(trimmed.to_string());
                            }
                        }
                    }
                    _ => {}
                }
            }
            "thread/tokenUsage/updated" => {
                if let Some(last) = params.pointer("/tokenUsage/last") {
                    if let Some(ev) = codex_token_usage_event(last, req.model.as_deref(), &today) {
                        usage_events = vec![ev];
                    }
                }
            }
            "turn/completed" => {
                let status = params
                    .pointer("/turn/status")
                    .and_then(Value::as_str)
                    .unwrap_or("completed");
                if status == "interrupted" || cancel.load(Ordering::Acquire) {
                    return Err(CodexForkError::Cancelled);
                }
                if status == "failed" {
                    let emsg = params
                        .pointer("/turn/error/message")
                        .and_then(Value::as_str)
                        .unwrap_or("Codex 侧边提问失败");
                    return Err(CodexForkError::Failed(crate::sessions::redact_sensitive_text(emsg)));
                }
                let text = final_text
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| live_text.trim().to_string());
                if text.is_empty() {
                    return Err(CodexForkError::Failed("AI 返回为空（无文本输出）".into()));
                }
                return Ok(CodexForkAnswer {
                    text,
                    events: usage_events,
                });
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_fork_params_and_usage_event_shapes() {
        let p = codex_fork_params("thr-1", "/repo/demo", Some("gpt-5.2"));
        assert_eq!(p["threadId"], "thr-1");
        assert_eq!(p["ephemeral"], true);
        assert_eq!(p["sandbox"], "read-only");
        assert_eq!(p["approvalPolicy"], "never");
        assert_eq!(p["excludeTurns"], true);
        assert_eq!(p["cwd"], "/repo/demo");
        assert_eq!(p["model"], "gpt-5.2");

        let p2 = codex_fork_params("thr-2", "/repo/demo", Some("  "));
        assert!(p2.get("model").is_none());

        let ev = codex_token_usage_event(
            &json!({
                "inputTokens": 1200,
                "cachedInputTokens": 800,
                "cacheWriteInputTokens": 0,
                "outputTokens": 150
            }),
            Some("gpt-5.2"),
            "2026-12-01",
        )
        .expect("应生成用量事件");
        assert_eq!(ev.input, 400);
        assert_eq!(ev.cache_read, 800);
        assert_eq!(ev.output, 150);
        assert_eq!(ev.model, "gpt-5.2");
    }

    #[test]
    fn codex_ephemeral_fork_ask_streams_and_unsubscribes_over_mock_ws() {
        use std::net::TcpListener;
        fn ws_server_text_frame(payload: &[u8]) -> Vec<u8> {
            let mut out = vec![0x81u8];
            let n = payload.len();
            if n < 126 {
                out.push(n as u8);
            } else {
                out.push(126);
                out.extend_from_slice(&(n as u16).to_be_bytes());
            }
            out.extend_from_slice(payload);
            out
        }
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let saw_unsub = Arc::new(AtomicBool::new(false));
        let saw_unsub_bg = saw_unsub.clone();
        let srv = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut head = Vec::new();
            let mut b = [0u8; 1];
            while !head.ends_with(b"\r\n\r\n") {
                s.read_exact(&mut b).unwrap();
                head.push(b[0]);
            }
            s.write_all(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
                .unwrap();
            let mut s_write = s.try_clone().unwrap();
            let mut send_json = |v: Value| {
                let frame = ws_server_text_frame(v.to_string().as_bytes());
                let _ = s_write.write_all(&frame);
            };
            while let Ok(Some(bytes)) = ws_read_message(&mut s, &mut |_| {}) {
                let msg: Value = serde_json::from_slice(&bytes).unwrap();
                let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
                let id = msg.get("id").and_then(Value::as_i64);
                match method {
                    "initialize" => send_json(json!({ "id": id, "result": {} })),
                    "thread/fork" => {
                        assert_eq!(msg.pointer("/params/ephemeral"), Some(&json!(true)));
                        assert_eq!(msg.pointer("/params/sandbox"), Some(&json!("read-only")));
                        assert_eq!(msg.pointer("/params/approvalPolicy"), Some(&json!("never")));
                        send_json(json!({ "id": id, "result": { "thread": { "id": "fork-99", "ephemeral": true } } }));
                    }
                    "turn/start" => {
                        send_json(json!({ "id": id, "result": { "turn": { "id": "turn-1" } } }));
                        send_json(json!({
                            "method": "item/started",
                            "params": { "threadId": "fork-99", "item": { "type": "commandExecution", "command": "cat src/main.rs" } }
                        }));
                        send_json(json!({
                            "method": "item/agentMessage/delta",
                            "params": { "threadId": "fork-99", "delta": "原会话记住了 " }
                        }));
                        send_json(json!({
                            "method": "item/agentMessage/delta",
                            "params": { "threadId": "fork-99", "delta": "7319。" }
                        }));
                        send_json(json!({
                            "method": "thread/tokenUsage/updated",
                            "params": {
                                "threadId": "fork-99",
                                "turnId": "turn-1",
                                "tokenUsage": { "last": { "inputTokens": 500, "cachedInputTokens": 200, "outputTokens": 40, "reasoningOutputTokens": 0, "totalTokens": 540 } }
                            }
                        }));
                        send_json(json!({
                            "method": "item/completed",
                            "params": { "threadId": "fork-99", "item": { "type": "agentMessage", "text": "原会话记住了 7319。" } }
                        }));
                        send_json(json!({
                            "method": "turn/completed",
                            "params": { "threadId": "fork-99", "turn": { "id": "turn-1", "status": "completed" } }
                        }));
                    }
                    "thread/unsubscribe" => {
                        if msg.pointer("/params/threadId") == Some(&json!("fork-99")) {
                            saw_unsub_bg.store(true, Ordering::Release);
                        }
                        break;
                    }
                    _ => {}
                }
            }
        });

        let mut updates = Vec::new();
        let mut cb = |u: crate::project_assistant::StreamUpdate| updates.push(u);
        let ans = codex_ephemeral_fork_ask(
            CodexAsideForkReq {
                port,
                token: "tok".into(),
                thread_id: "main-1".into(),
                cwd: "/repo/demo".into(),
                model: Some("gpt-5.2".into()),
                prompt: "刚才的数是？".into(),
            },
            Arc::new(AtomicBool::new(false)),
            Some(&mut cb),
        )
        .unwrap_or_else(|_| panic!("应成功完成 ephemeral 分叉问答"));
        let _ = srv.join();
        assert_eq!(ans.text, "原会话记住了 7319。");
        assert_eq!(ans.events.len(), 1);
        assert_eq!(ans.events[0].input, 300);
        assert_eq!(ans.events[0].cache_read, 200);
        assert!(updates.iter().any(|u| u.step.as_deref().is_some_and(|s| s.contains("src/main.rs"))));
        assert!(updates.iter().any(|u| u.text.as_deref().is_some_and(|t| t.contains("原会话记住了"))));
        assert!(saw_unsub.load(Ordering::Acquire), "收尾应发送 thread/unsubscribe");
    }

    #[cfg(unix)]
    #[test]
    fn prune_kills_recorded_server_of_dead_owner_only_when_start_time_matches() {
        use std::os::unix::process::CommandExt;
        let root_dir = std::env::temp_dir().join(format!("cc-prune-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&root_dir).unwrap();
        let root = &root_dir;
        let spawn = || {
            let mut cmd = std::process::Command::new("sleep");
            cmd.arg("30").process_group(0);
            cmd.spawn().unwrap()
        };
        // 主人不在（目录名开头不是进程号）、记录对得上：结束并删目录
        let mut orphan = spawn();
        let gone = root.join("nopid-tab-aaaa");
        std::fs::create_dir_all(&gone).unwrap();
        record_server_pid(&gone, orphan.id());
        // 记录的启动时间对不上（进程号被复用）：不碰
        let mut other = spawn();
        let reused = root.join("nopid-tab-bbbb");
        std::fs::create_dir_all(&reused).unwrap();
        std::fs::write(reused.join(SERVER_PID_FILE), format!("{} 1", other.id())).unwrap();
        prune_channel_dirs(root);
        assert!(!orphan.wait().unwrap().success(), "记录对得上的服务被结束");
        assert!(other.try_wait().unwrap().is_none(), "启动时间对不上的不碰");
        assert!(!gone.exists() && !reused.exists());
        let _ = other.kill();
        let _ = other.wait();
        assert_eq!(parse_server_pid("123 456\n"), Some((123, 456)));
        assert_eq!(parse_server_pid("123"), None);
        let _ = std::fs::remove_dir_all(root);
    }

    fn tracker() -> Tracker {
        Tracker::new("tab-1", "claude-code", "hooks")
    }

    fn rec(line: &str) -> crate::hooks::HookRecord {
        crate::hooks::parse_log_records(line).into_iter().next().unwrap()
    }

    fn ps(state: crate::program_status::State, kind: Option<crate::program_status::BlockedKind>, msg: Option<&str>) -> crate::program_status::Report {
        crate::program_status::Report { state, kind, msg: msg.map(str::to_string) }
    }

    /// 把一串程序状态报告喂给 program-status 旁路（与 program_status_report 同一套：先按「这一轮开着没有」映射再应用）
    fn feed_ps(t: &mut Tracker, reports: &[crate::program_status::Report]) {
        for (i, r) in reports.iter().enumerate() {
            for ev in map_program_status(r, is_open(&t.snap.turn)) {
                t.apply(ev, i as i64);
            }
        }
    }

    #[test]
    fn final_failure_overrides_early_idle_and_preserves_redacted_error() {
        let mut st = CodexState::default();
        st.thread = Some("s".into());
        let mut t = tracker();
        t.apply(ChannelEvent::TurnStart, 1);
        for msg in [
            json!({"method":"thread/status/changed","params":{"threadId":"s","status":{"type":"idle"}}}),
            json!({"method":"turn/completed","params":{"threadId":"s","turn":{"status":"failed","error":{"message":"Bearer sk-live-secret-987654"}}}}),
            json!({"method":"thread/status/changed","params":{"threadId":"s","status":{"type":"idle"}}}),
        ] { for ev in map_codex(&msg, &mut st).0 { t.apply(ev, 2); } }
        let turn = t.snap.turn.as_ref().unwrap();
        assert_eq!(turn.status, "failed");
        assert!(!turn.error.as_ref().unwrap().contains("sk-live-secret-987654"));
        t.apply(ChannelEvent::TurnStart, 3);
        assert!(t.snap.turn.as_ref().unwrap().error.is_none());
    }

    #[test]
    fn retry_and_question_events_keep_truthful_waiting_state() {
        let mut st = OpenCodeState::default();
        let mut t = tracker();
        for ev in map_opencode(&json!({"type":"session.status","properties":{"sessionID":"s","status":{"type":"retry","attempt":2,"message":"rate limited"}}}), &mut st) { t.apply(ev, 1); }
        assert!(t.snap.retry.as_ref().unwrap().contains("第 2 次"));
        assert_eq!(t.snap.turn.as_ref().unwrap().status, "running");
        for ev in map_opencode(&json!({"type":"question.asked","properties":{"sessionID":"s","id":"q","questions":[{"question":"选择哪种？","options":[{"label":"A"},{"label":"B"}]}]}}), &mut st) { t.apply(ev, 2); }
        assert_eq!(t.snap.turn.as_ref().unwrap().status, "awaiting_approval");
        let a = t.snap.approval.as_ref().unwrap();
        assert!(!a.replyable);
        assert!(a.detail.as_ref().unwrap().contains("选择哪种？"));
        for ev in map_opencode(&json!({"type":"question.replied","properties":{"sessionID":"s","requestID":"other"}}), &mut st) { t.apply(ev, 3); }
        assert!(t.snap.approval.is_some());
        for ev in map_opencode(&json!({"type":"question.replied","properties":{"sessionID":"s","requestID":"q"}}), &mut st) { t.apply(ev, 4); }
        assert!(t.snap.approval.is_none());
        for ev in map_opencode(&json!({"type":"session.error","properties":{"sessionID":"s","error":{"name":"APIError","data":{"message":"quota exceeded"}}}}), &mut st) { t.apply(ev, 5); }
        assert_eq!(t.snap.turn.as_ref().unwrap().error.as_deref(), Some("quota exceeded"));
        assert!(t.snap.retry.is_none());
    }

    #[test]
    fn codex_blocking_input_and_mcp_forms_wait_without_fabricated_approval_choices() {
        for method in ["item/tool/requestUserInput", "mcpServer/elicitation/request"] {
            let mut st = CodexState::default();
            st.thread = Some("s".into());
            let mut t = tracker();
            let req = json!({"id":9,"method":method,"params":{"threadId":"s","itemId":"i","isBlocking":true,
                "message":"请补充信息", "questions":[{"question":"选择哪种？"}]}});
            for ev in map_codex(&req, &mut st).0 { t.apply(ev, 1); }
            assert_eq!(t.snap.turn.as_ref().unwrap().status, "awaiting_approval");
            assert!(!t.snap.approval.as_ref().unwrap().replyable);
            for ev in map_codex(&json!({"method":"serverRequest/resolved","params":{"threadId":"s","requestId":9}}), &mut st).0 { t.apply(ev, 2); }
            assert!(t.snap.approval.is_none());
        }
        let mut st = CodexState::default();
        st.thread = Some("s".into());
        assert!(map_codex(&json!({"id":10,"method":"item/tool/requestUserInput","params":{"threadId":"s","isBlocking":false}}), &mut st).0.is_empty());
        let events = map_codex(&json!({"method":"error","params":{"threadId":"s","willRetry":true,"error":{"message":"busy"}}}), &mut st).0;
        assert!(matches!(&events[0], ChannelEvent::Retrying(message) if message.contains("busy")));
    }

    #[test]
    fn codex_follows_user_thread_without_following_title_or_child_threads() {
        let mut st = CodexState::default();
        let started = |id: &str, source: &str, ephemeral: bool, parent: Value| json!({
            "method":"thread/started", "params":{"thread":{"id":id,"threadSource":source,
            "ephemeral":ephemeral,"parentThreadId":parent}}
        });
        let (_, first) = map_codex(&started("a", "user", false, Value::Null), &mut st);
        assert_eq!(st.thread.as_deref(), Some("a"));
        assert!(map_codex(&started("title", "thread_title", true, Value::Null), &mut st).0.is_empty());
        assert!(map_codex(&started("child", "user", false, json!("a")), &mut st).0.is_empty());
        st.pending.insert(
            "old".into(),
            CodexPendingApproval {
                rpc_id: json!(1),
                method: "item/fileChange/requestApproval".into(),
                options: Vec::new(),
                question_keys: Vec::new(),
            },
        );
        let (events, _) = map_codex(&started("b", "user", false, Value::Null), &mut st);
        assert!(matches!(&events[0], ChannelEvent::Session { id, .. } if id == "b"));
        assert!(st.pending.is_empty());
        assert!(!st.subscribed);
        let (late, _) = map_codex(&json!({"id":first[0]["id"],"result":{"thread":{"id":"a","path":"/old"}}}), &mut st);
        assert!(late.is_empty(), "旧订阅响应不能把旧路径绑给新线程");
        assert!(map_codex(&started("b", "user", false, Value::Null), &mut st).1.is_empty(), "resume 重播不重复订阅");
    }

    #[test]
    fn switching_session_drops_previous_path_and_turn() {
        let mut t = tracker();
        t.apply(ChannelEvent::Session { id: "a".into(), path: Some("/a".into()), source: None }, 1);
        t.apply(ChannelEvent::TextDelta("old".into()), 2);
        t.apply(ChannelEvent::Session { id: "b".into(), path: None, source: None }, 3);
        assert_eq!(t.snap.session_id.as_deref(), Some("b"));
        assert!(t.snap.transcript_path.is_none());
        assert!(t.snap.turn.is_none());
        assert!(t.snap.live_text.is_none());
        assert_eq!(t.snap.session_seq, 1);
    }

    fn test_channel(tab: &str) -> Arc<Channel> {
        Arc::new(Channel {
            tab_id: tab.into(),
            ui_tab: Mutex::new(tab.into()),
            stop: AtomicBool::new(false),
            tracker: Mutex::new(Tracker::new(tab, "codex", "codex")),
            dirty: AtomicBool::new(false),
            replier: Mutex::new(None),
            codex: Mutex::new(CodexState::default()),
            opencode: Mutex::new(OpenCodeRuntime::default()),
            acp: Mutex::new(acp::AcpState::default()),
            claude: Mutex::new(claude_native::ClaudeState::default()),
            sidecar_pid: Mutex::new(None),
            dir: None,
        })
    }

    /// 重启接回：旧旁路晚一拍退出，不能在新旁路已登记时再向同一标签发 None 盖掉新快照
    #[test]
    fn replaced_channel_must_not_clear_the_new_snapshot() {
        let (old, new, other_tab) = (test_channel("sup-tab"), test_channel("sup-tab"), test_channel("sup-other"));
        let key = |s: &str| format!("sup-pty-{s}");
        assert!(!superseded(&old), "没有新旁路：正常关闭照发 None");
        registry().lock().unwrap().insert(key("new"), new.clone());
        registry().lock().unwrap().insert(key("other"), other_tab.clone());
        assert!(superseded(&old), "同一标签已有新旁路");
        assert!(!superseded(&new), "新旁路自己不算被顶替");
        assert!(!superseded(&other_tab), "别的标签不相干");
        registry().lock().unwrap().remove(&key("new"));
        registry().lock().unwrap().remove(&key("other"));
    }

    /// 别的标签接回活进程：通道改归新标签（按新标签号查得到、快照推给它），hooks 过滤用的启动标签号不变
    #[test]
    fn adopting_tab_takes_over_a_live_channel() {
        let ch = test_channel("adopt-old");
        ch.tracker.lock().unwrap().snap.connection = Some("connected");
        registry().lock().unwrap().insert("adopt-pty".into(), ch.clone());
        assert!(channel_for_tab("adopt-new").is_none(), "接管前按新标签号查不到——即原生模式一直「还没连上」");
        let snap = adopt_for_tab("adopt-pty", "adopt-new").expect("接管后回当前快照");
        assert_eq!(snap.connection, Some("connected"));
        assert!(channel_for_tab("adopt-new").is_some_and(|c| Arc::ptr_eq(&c, &ch)));
        assert!(channel_for_tab("adopt-old").is_none());
        assert_eq!(ch.tab_id, "adopt-old", "进程环境里的标签号不跟着改");
        assert!(ch.dirty.load(Ordering::Acquire), "接管后要给新标签补推一帧");
        assert!(adopt_for_tab("adopt-missing", "adopt-new").is_none());
        registry().lock().unwrap().remove("adopt-pty");
    }

    /// ACP 的 tool_call_update 补参数：同一 call_id 再报一次合并进去，名字 / 参数缺哪半沿用先前的，审批卡跟着补上命令
    #[test]
    fn repeated_tool_start_merges_late_params_into_same_tool() {
        let mut t = Tracker::new("t", "kimi", "acp");
        t.apply(ChannelEvent::TurnStart, 1);
        t.apply(ChannelEvent::ToolStart { call_id: Some("c1".into()), name: "Bash".into(), input: Value::Null }, 2);
        t.apply(
            ChannelEvent::ApprovalAsked {
                request_id: Some("r1".into()),
                call_id: Some("c1".into()),
                name: None,
                input: Value::Null,
                replyable: true,
                detail: None,
            },
            3,
        );
        t.apply(ChannelEvent::ToolStart { call_id: Some("c1".into()), name: "tool".into(), input: json!({"command":"npm test"}) }, 4);
        assert_eq!(t.tools.get("c1"), Some(&("Bash".to_string(), json!({"command":"npm test"}))));
        let a = t.snap.approval.clone().expect("审批卡还在");
        assert_eq!(a.request_id.as_deref(), Some("r1"), "补参数不换掉请求号");
        assert!(serde_json::to_string(&a).unwrap().contains("npm test"), "卡上补上了命令：{a:?}");
    }

    #[test]
    fn disconnect_withdraws_stale_authority_without_finishing_the_turn() {
        let mut t = Tracker::new("t", "codex", "codex");
        t.apply(ChannelEvent::Session { id: "s".into(), path: Some("/s".into()), source: None }, 1);
        t.apply(ChannelEvent::Connected, 2);
        t.apply(ChannelEvent::ToolStart { call_id: Some("c".into()), name: "shell".into(), input: json!({}) }, 3);
        t.apply(ChannelEvent::ApprovalAsked { request_id: Some("r".into()), call_id: Some("c".into()), name: Some("shell".into()), input: json!({}), replyable: true, detail: None }, 4);
        t.apply(ChannelEvent::Disconnected, 5);
        assert_eq!(t.snap.connection, Some("disconnected"));
        assert_eq!(t.snap.session_id.as_deref(), Some("s"));
        assert!(t.snap.turn.is_none());
        assert!(t.snap.approval.is_none());
        assert!(t.snap.activity.is_none());
        assert!(t.snap.live_text.is_none());
        assert!(t.queued.is_empty());
    }

    #[test]
    fn program_status_turn_lifecycle() {
        use crate::program_status::{BlockedKind::*, State::*};
        let mut t = Tracker::new("tab-1", "grok", "program-status");
        // 启动时的信任菜单 / 空闲：不开回合（启动不转圈，信任菜单交给读屏）
        feed_ps(&mut t, &[ps(Blocked, Some(Permission), Some("Trust this folder?")), ps(Idle, None, None)]);
        assert!(t.snap.turn.is_none());
        assert!(t.snap.approval.is_none());
        // 干活：开一轮，msg 是现状一句
        feed_ps(&mut t, &[ps(Working, None, Some("Waiting for response…"))]);
        assert_eq!(t.snap.turn.as_ref().unwrap().status, "running");
        assert_eq!(t.snap.status_line.as_deref(), Some("Waiting for response…"));
        feed_ps(&mut t, &[ps(Working, None, Some("Connection failed | Retrying (1/15)"))]);
        assert_eq!(t.snap.turn.as_ref().unwrap().seq, 1, "同一轮里的进度不另开一轮");
        assert_eq!(t.snap.status_line.as_deref(), Some("Connection failed | Retrying (1/15)"));
        // 卡住要批准 → 等确认，卡上只有 msg；答完回到干活
        feed_ps(&mut t, &[ps(Blocked, Some(Permission), Some("approve Write: notes.md"))]);
        assert_eq!(t.snap.turn.as_ref().unwrap().status, "awaiting_approval");
        let a = t.snap.approval.clone().unwrap();
        assert!(!a.replyable);
        assert_eq!(a.detail.as_deref(), Some("approve Write: notes.md"));
        feed_ps(&mut t, &[ps(Working, None, None)]);
        assert_eq!(t.snap.turn.as_ref().unwrap().status, "running");
        assert!(t.snap.approval.is_none());
        // 完成：收这一轮、清掉现状；之后的 idle 不再动
        feed_ps(&mut t, &[ps(Done, None, Some("Turn complete in 19s.")), ps(Idle, None, None)]);
        let turn = t.snap.turn.clone().unwrap();
        assert_eq!(turn.status, "completed");
        assert!(t.snap.status_line.is_none());
        // 下一轮出错
        feed_ps(&mut t, &[ps(Working, None, None), ps(Error, None, Some("boom"))]);
        let turn = t.snap.turn.clone().unwrap();
        assert_eq!((turn.seq, turn.status), (2, "failed"));
    }

    #[test]
    fn hooks_turn_lifecycle_with_approval_detail() {
        let mut t = tracker();
        let lines = [
            r#"1792430325 tab-1 {"session_id":"s1","transcript_path":"/p/s1.jsonl","hook_event_name":"SessionStart","source":"startup"}"#,
            r#"1792430340 tab-1 {"session_id":"s1","hook_event_name":"UserPromptSubmit","prompt":"跑一下"}"#,
            r#"1792430340 tab-1 {"session_id":"s1","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"echo mesa > mesa_probe.txt","description":"写一个探针文件"},"tool_use_id":"toolu_1"}"#,
            r#"1792430346 tab-1 {"session_id":"s1","hook_event_name":"Notification","message":"Claude needs your permission","notification_type":"permission_prompt"}"#,
        ];
        for (i, l) in lines.iter().enumerate() {
            for ev in map_hook(&rec(l)) {
                t.apply(ev, i as i64);
            }
        }
        assert_eq!(t.snap.session_id.as_deref(), Some("s1"));
        assert_eq!(t.snap.transcript_path.as_deref(), Some("/p/s1.jsonl"));
        let turn = t.snap.turn.clone().unwrap();
        assert_eq!(turn.status, "awaiting_approval");
        let a = t.snap.approval.clone().unwrap();
        assert_eq!(a.kind, "execute");
        assert_eq!(a.command.as_deref(), Some("echo mesa > mesa_probe.txt"));
        assert_eq!(a.detail.as_deref(), Some("写一个探针文件"));
        assert!(!a.replyable, "Claude 的审批只能在终端菜单里答");
        // 批准后工具结束 → 回到运行中；Stop → 完成
        for l in [
            r#"1792430348 tab-1 {"session_id":"s1","hook_event_name":"PostToolUse","tool_name":"Bash","tool_use_id":"toolu_1"}"#,
        ] {
            for ev in map_hook(&rec(l)) {
                t.apply(ev, 10);
            }
        }
        assert!(t.snap.approval.is_none());
        assert_eq!(t.snap.turn.as_ref().unwrap().status, "running");
        for ev in map_hook(&rec(r#"1792430349 tab-1 {"session_id":"s1","hook_event_name":"Stop","stop_hook_active":false}"#)) {
            t.apply(ev, 11);
        }
        let turn = t.snap.turn.clone().unwrap();
        assert_eq!(turn.status, "completed");
        assert_eq!(turn.ended_at, Some(11));
        // 重复的结束不再改动
        assert!(!t.apply(ChannelEvent::TurnEnd { reason: None }, 12));
    }

    /// 2026-11-09 hooks 日志实证（Claude 2.1.311）：一轮进行中又发一句，UserPromptSubmit 在排进队时就到；
    /// 上一轮的 Stop 之后它当新一轮处理，不再发 UserPromptSubmit。第一个收尾不认，交给会话文件核对后再收
    #[test]
    fn hooks_queued_prompt_keeps_turn_open_past_first_stop() {
        let mut t = tracker();
        let feed_line = |t: &mut Tracker, l: &str, now: i64| {
            for ev in map_hook(&rec(l)) {
                t.apply(ev, now);
            }
        };
        feed_line(&mut t, r#"1794210600 tab-1 {"session_id":"s1","hook_event_name":"UserPromptSubmit","prompt":"做检索"}"#, 1);
        feed_line(&mut t, r#"1794210686 tab-1 {"session_id":"s1","hook_event_name":"UserPromptSubmit","prompt":"我在 Mesa 里答了"}"#, 2);
        feed_line(&mut t, r#"1794210695 tab-1 {"session_id":"s1","hook_event_name":"Stop","stop_hook_active":false}"#, 3);
        let turn = t.snap.turn.clone().unwrap();
        assert_eq!((turn.seq, turn.status), (1, "running"), "排着的那句接着处理，这一轮不收");
        // 会话文件核对说收尾了（chat_channel_settle_from_transcript）→ 收
        t.apply(ChannelEvent::TurnEnd { reason: Some("end_turn".into()) }, 4);
        assert_eq!(t.snap.turn.as_ref().unwrap().status, "completed");
        // 没排过的轮次照常一个 Stop 就收
        feed_line(&mut t, r#"1794210800 tab-1 {"session_id":"s1","hook_event_name":"UserPromptSubmit","prompt":"下一句"}"#, 5);
        feed_line(&mut t, r#"1794210810 tab-1 {"session_id":"s1","hook_event_name":"Stop","stop_hook_active":false}"#, 6);
        let turn = t.snap.turn.clone().unwrap();
        assert_eq!((turn.seq, turn.status), (2, "completed"));
    }

    /// 带请求 id 的审批（Codex / Qwen / OpenCode）：同一回复里并行的另一个工具开始、结束都不撤卡，
    /// 只认「已处理」或它自己那个工具结束；第二张审批排在第一张后面（2026-10-21 用户 Codex 实录：
    /// 跑命令要提权的同时调了 MCP，MCP 一结束卡就没了，读屏又出一张英文的）
    #[test]
    fn id_approvals_survive_parallel_tools_and_queue() {
        let mut t = Tracker::new("tab-1", "codex", "codex");
        let tool = |id: &str, cmd: &str| ChannelEvent::ToolStart {
            call_id: Some(id.into()),
            name: "commandExecution".into(),
            input: json!({ "command": cmd }),
        };
        let ask = |req: &str, call: &str, cmd: &str| ChannelEvent::ApprovalAsked {
            request_id: Some(req.into()),
            call_id: Some(call.into()),
            name: Some("commandExecution".into()),
            input: json!({ "command": cmd }),
            replyable: true,
            detail: None,
        };
        t.apply(ChannelEvent::TurnStart, 0);
        t.apply(tool("c1", "curl a"), 1);
        t.apply(ask("r1", "c1", "curl a"), 2);
        // 并行的 MCP 调用开始又结束：卡还在
        t.apply(ChannelEvent::ToolStart { call_id: Some("m1".into()), name: "js".into(), input: json!({}) }, 3);
        t.apply(ChannelEvent::ToolEnd { call_id: Some("m1".into()) }, 4);
        assert_eq!(t.snap.approval.as_ref().unwrap().request_id.as_deref(), Some("r1"));
        assert_eq!(t.snap.turn.as_ref().unwrap().status, "awaiting_approval");
        // 第二个要批准的排在后面，不顶掉第一张
        t.apply(tool("c2", "curl b"), 5);
        t.apply(ask("r2", "c2", "curl b"), 6);
        assert_eq!(t.snap.approval.as_ref().unwrap().command.as_deref(), Some("curl a"));
        // 第一张答完，换上第二张
        t.apply(ChannelEvent::ApprovalResolved { request_id: Some("r1".into()) }, 7);
        assert_eq!(t.snap.approval.as_ref().unwrap().command.as_deref(), Some("curl b"));
        assert_eq!(t.snap.turn.as_ref().unwrap().status, "awaiting_approval");
        // 「已处理」丢了：它自己那个工具结束也算答过
        t.apply(ChannelEvent::ToolEnd { call_id: Some("c2".into()) }, 8);
        assert!(t.snap.approval.is_none());
        assert_eq!(t.snap.turn.as_ref().unwrap().status, "running");
    }

    #[test]
    fn clear_switches_session_and_bumps_seq() {
        let mut t = tracker();
        t.apply(
            ChannelEvent::Session { id: "a".into(), path: Some("/a.jsonl".into()), source: Some("startup".into()) },
            0,
        );
        assert_eq!(t.snap.session_seq, 0);
        t.apply(
            ChannelEvent::Session { id: "b".into(), path: Some("/b.jsonl".into()), source: Some("clear".into()) },
            1,
        );
        assert_eq!(t.snap.session_seq, 1);
        assert_eq!(t.snap.transcript_path.as_deref(), Some("/b.jsonl"));
        assert_eq!(t.snap.session_source.as_deref(), Some("clear"));
        // 同一会话再报一次（compact）不算换
        t.apply(
            ChannelEvent::Session { id: "b".into(), path: Some("/b.jsonl".into()), source: Some("compact".into()) },
            2,
        );
        assert_eq!(t.snap.session_seq, 1);
    }

    #[test]
    fn idle_notification_is_not_an_approval() {
        let r = rec(r#"1 tab-1 {"session_id":"s","hook_event_name":"Notification","message":"Claude is waiting for your input","notification_type":"idle_prompt"}"#);
        assert!(map_hook(&r).is_empty());
    }

    #[test]
    fn grok_shutdown_stop_is_ignored() {
        let r = rec(r#"1 tab-1 {"sessionId":"s","hookEventName":"stop","reason":"shutdown"}"#);
        assert!(map_hook(&r).is_empty());
        let r = rec(r#"1 tab-1 {"sessionId":"s","hookEventName":"stop","reason":"end_turn"}"#);
        assert_eq!(map_hook(&r).len(), 1);
    }

    #[test]
    fn late_deltas_after_turn_end_do_not_reopen_a_turn() {
        let mut t = Tracker::new("tab-q", "qwen", "qwen");
        t.apply(ChannelEvent::TurnStart, 1_000);
        t.apply(ChannelEvent::TurnEnd { reason: Some("end_turn".into()) }, 2_000);
        let ended = t.snap.turn.as_ref().unwrap().ended_at;
        // 1 秒内晚到的尾巴：不开新回合
        t.apply(ChannelEvent::ThinkingDelta("想".into()), 2_300);
        t.apply(ChannelEvent::TextDelta("尾".into()), 2_400);
        assert_eq!(t.snap.turn.as_ref().unwrap().ended_at, ended);
        assert!(t.snap.live_text.is_none());
        // 之后（或有自己的开始事件）照常开新一轮
        t.apply(ChannelEvent::TextDelta("新".into()), 4_000);
        assert!(t.snap.turn.as_ref().unwrap().ended_at.is_none());
    }

    #[test]
    fn qwen_empty_reply_ends_the_turn_only_with_an_explicit_stop() {
        let mut t = Tracker::new("tab-q", "qwen", "qwen");
        for (i, e) in [
            json!({"type":"user","message":{"role":"user","content":"hi"}}),
            // 没有 stop_reason 的空快照：不当结束
            json!({"type":"assistant","message":{"content":[]}}),
        ]
        .iter()
        .enumerate()
        {
            for ev in map_qwen(e) {
                t.apply(ev, i as i64);
            }
        }
        assert!(t.snap.turn.as_ref().unwrap().ended_at.is_none());
        for ev in map_qwen(&json!({"type":"assistant","message":{"stop_reason":"end_turn","content":[]}})) {
            t.apply(ev, 5);
        }
        assert!(t.snap.turn.as_ref().unwrap().ended_at.is_some());
    }

    #[test]
    fn qwen_control_response_without_request_id_keeps_the_card() {
        let ask = json!({"type":"control_request","request_id":"r1","request":{"subtype":"can_use_tool","tool_name":"run_shell_command","tool_use_id":"c1","input":{"command":"ls"}}});
        let mut t = Tracker::new("tab-q", "qwen", "qwen");
        for ev in map_qwen(&ask) {
            t.apply(ev, 1);
        }
        assert!(t.snap.approval.is_some());
        // 缺号 / 别的请求的回执不撤这张卡
        for e in [
            json!({"type":"control_response","response":{"subtype":"success","response":{}}}),
            json!({"type":"control_response","response":{"subtype":"success","request_id":"other"}}),
        ] {
            for ev in map_qwen(&e) {
                t.apply(ev, 2);
            }
        }
        assert_eq!(t.snap.approval.as_ref().and_then(|a| a.request_id.as_deref()), Some("r1"));
        for ev in map_qwen(&json!({"type":"control_response","response":{"subtype":"success","request_id":"r1"}})) {
            t.apply(ev, 3);
        }
        assert!(t.snap.approval.is_none());
    }

    #[test]
    fn qwen_dual_output_sequence() {
        // 2026-10-20 本机 Qwen 0.25.2 实录的事件顺序（channel-probe.py dual）
        let events = [
            json!({"type":"system","subtype":"session_start","session_id":"q1","data":{"session_id":"q1","protocol_version":2}}),
            json!({"type":"user","message":{"role":"user","content":[{"type":"text","text":"TRIGGER_TOOL 跑一下"}]}}),
            json!({"type":"stream_event","event":{"type":"message_start"}}),
            json!({"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"好的"}}}),
            json!({"type":"assistant","message":{"stop_reason":"tool_use","content":[{"type":"tool_use","id":"call_probe","name":"run_shell_command","input":{"command":"echo mesa > mesa_probe.txt"}}]}}),
            json!({"type":"control_request","request_id":"r1","request":{"subtype":"can_use_tool","tool_name":"run_shell_command","tool_use_id":"call_probe","input":{"command":"echo mesa > mesa_probe.txt","description":"写一个探针文件"},"permission_suggestions":[{"type":"allow","label":"Allow Command","description":"Execute: echo mesa > mesa_probe.txt"}]}}),
        ];
        let mut t = Tracker::new("tab-q", "qwen", "qwen");
        for (i, e) in events.iter().enumerate() {
            for ev in map_qwen(e) {
                t.apply(ev, i as i64);
            }
        }
        assert_eq!(t.snap.session_id.as_deref(), Some("q1"));
        assert_eq!(t.snap.live_text.as_deref(), Some("好的"));
        let a = t.snap.approval.clone().unwrap();
        assert!(a.replyable);
        assert_eq!(a.request_id.as_deref(), Some("r1"));
        assert_eq!(a.command.as_deref(), Some("echo mesa > mesa_probe.txt"));
        assert_eq!(t.snap.turn.as_ref().unwrap().status, "awaiting_approval");
        for e in [
            json!({"type":"control_response","response":{"subtype":"success","request_id":"r1","response":{"allowed":true}}}),
            json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"call_probe","content":"ok"}]}}),
            json!({"type":"stream_event","event":{"type":"message_start"}}),
            json!({"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"done"}}}),
            json!({"type":"assistant","message":{"stop_reason":null,"content":[{"type":"text","text":"done"}]}}),
        ] {
            for ev in map_qwen(&e) {
                t.apply(ev, 20);
            }
        }
        assert!(t.snap.approval.is_none());
        assert_eq!(t.snap.turn.as_ref().unwrap().status, "completed");
        assert_eq!(t.snap.live_text.as_deref(), Some("好的\n\ndone"));
    }

    #[test]
    fn opencode_permission_and_idle() {
        let mut st = OpenCodeState::default();
        let mut t = Tracker::new("tab-o", "opencode", "opencode");
        // 2026-10-20 本机 OpenCode 1.19.3 实录（channel-probe.py opencode，OPENCODE_ASK=1）
        let events = [
            json!({"type":"session.created","properties":{"sessionID":"ses_1","info":{"id":"ses_1"}}}),
            json!({"type":"session.status","properties":{"sessionID":"ses_1","status":{"type":"busy"}}}),
            json!({"type":"message.part.updated","properties":{"sessionID":"ses_1","part":{"id":"prt_1","type":"text"},"time":1}}),
            json!({"type":"message.part.delta","properties":{"sessionID":"ses_1","messageID":"msg_1","partID":"prt_1","field":"text","delta":"你好"}}),
            json!({"type":"permission.asked","properties":{"id":"per_1","sessionID":"ses_1","permission":"bash","patterns":["echo mesa > mesa_probe.txt"],"metadata":{"command":"echo mesa > mesa_probe.txt"},"always":["echo *"],"tool":{"messageID":"msg_1","callID":"call_probe"}}}),
        ];
        for e in &events {
            for ev in map_opencode(e, &mut st) {
                t.apply(ev, 1);
            }
        }
        assert_eq!(t.snap.session_id.as_deref(), Some("ses_1"));
        assert_eq!(t.snap.live_text.as_deref(), Some("你好"));
        let a = t.snap.approval.clone().unwrap();
        assert_eq!(a.request_id.as_deref(), Some("per_1"));
        assert_eq!(a.command.as_deref(), Some("echo mesa > mesa_probe.txt"));
        assert!(a.replyable);
        for e in [
            json!({"type":"permission.replied","properties":{"sessionID":"ses_1","requestID":"per_1","reply":"once"}}),
            json!({"type":"session.idle","properties":{"sessionID":"ses_1"}}),
        ] {
            for ev in map_opencode(&e, &mut st) {
                t.apply(ev, 2);
            }
        }
        assert!(t.snap.approval.is_none());
        assert_eq!(t.snap.turn.as_ref().unwrap().status, "completed");
        // 别的会话的事件不跟
        let other = json!({"type":"session.status","properties":{"sessionID":"ses_2","status":{"type":"busy"}}});
        assert!(map_opencode(&other, &mut st).is_empty());
    }

    #[test]
    fn opencode2_events_drive_tracker() {
        let mut st = OpenCode2State::default();
        let mut t = Tracker::new("tab-o2", "opencode", "opencode");
        // 2026-11-04 本机 OpenCode 2.2.5 实录（channel-probe.py opencode2，DISCUSS=1），帧 {id, type, data}
        let run = |t: &mut Tracker, st: &mut OpenCode2State, events: &[Value], now: i64| {
            for e in events {
                for ev in map_opencode2(e, st) {
                    t.apply(ev, now);
                }
            }
        };
        run(&mut t, &mut st, &[
            json!({"id":"evt_0","type":"server.connected","data":{}}),
            json!({"type":"session.created","data":{"sessionID":"ses_1","agent":"plan","model":{"id":"m","providerID":"ccode"}}}),
            json!({"type":"session.execution.started","data":{"sessionID":"ses_1"}}),
            json!({"type":"session.reasoning.started","data":{"sessionID":"ses_1","assistantMessageID":"msg_1","ordinal":0}}),
            json!({"type":"session.reasoning.delta","data":{"sessionID":"ses_1","assistantMessageID":"msg_1","ordinal":0,"delta":"先看看"}}),
            json!({"type":"session.tool.input.started","data":{"sessionID":"ses_1","assistantMessageID":"msg_1","id":"call_probe","name":"shell"}}),
            json!({"type":"session.tool.called","data":{"sessionID":"ses_1","assistantMessageID":"msg_1","id":"call_probe","input":{"command":"echo mesa > mesa_probe.txt"},"executed":false}}),
            json!({"type":"permission.asked","data":{"id":"per_1","sessionID":"ses_1","action":"shell","resources":["echo mesa > mesa_probe.txt"],"save":["echo *"],"source":{"type":"tool","messageID":"msg_1","id":"call_probe"}}}),
        ], 1);
        assert_eq!(t.snap.session_id.as_deref(), Some("ses_1"));
        let a = t.snap.approval.clone().unwrap();
        assert_eq!(a.request_id.as_deref(), Some("per_1"));
        assert_eq!(a.kind, "execute");
        assert_eq!(a.command.as_deref(), Some("echo mesa > mesa_probe.txt"), "命令从这次工具调用的参数补");
        assert!(a.replyable);
        run(&mut t, &mut st, &[
            json!({"type":"permission.replied","data":{"sessionID":"ses_1","requestID":"per_1","reply":"once"}}),
            json!({"type":"session.tool.success","data":{"sessionID":"ses_1","id":"call_probe","content":[{"type":"text","text":"(no output)"}]}}),
            json!({"type":"session.text.started","data":{"sessionID":"ses_1","assistantMessageID":"msg_2","ordinal":0}}),
            json!({"type":"session.text.delta","data":{"sessionID":"ses_1","assistantMessageID":"msg_2","ordinal":0,"delta":"done"}}),
        ], 2);
        assert!(t.snap.approval.is_none());
        assert_eq!(t.snap.live_text.as_deref(), Some("done"));
        run(&mut t, &mut st, &[json!({"type":"session.execution.succeeded","data":{"sessionID":"ses_1"}})], 3);
        assert_eq!(t.snap.turn.as_ref().unwrap().status, "completed");
        // 别的会话（子 agent）不跟；子会话的 created 不抢当前会话
        assert!(map_opencode2(&json!({"type":"session.execution.started","data":{"sessionID":"ses_2"}}), &mut st).is_empty());
        assert!(map_opencode2(&json!({"type":"session.created","data":{"sessionID":"ses_3","parentID":"ses_1"}}), &mut st).is_empty());
        // 失败：收回合 + 原因
        let evs = map_opencode2(&json!({"type":"session.execution.failed","data":{"sessionID":"ses_1","error":{"type":"api","message":"quota exceeded"}}}), &mut st);
        assert!(matches!(&evs[0], ChannelEvent::TurnEnd { reason: Some(r) } if r == "failed"));
        assert!(matches!(&evs[1], ChannelEvent::ErrorDetail(m) if m == "quota exceeded"));
        // 接着聊旧对话：没有 created，从第一条会话事件认出
        let mut fresh = OpenCode2State::default();
        let evs = map_opencode2(&json!({"type":"session.execution.started","data":{"sessionID":"ses_9"}}), &mut fresh);
        assert!(matches!(&evs[0], ChannelEvent::Session { id, .. } if id == "ses_9"));
    }

    /// 起过的后台任务按工具参数数（原生模式切换前的确认框用）
    #[test]
    fn counts_background_launches_from_tool_inputs() {
        let mut t = Tracker::new("tab-k", "kimi", "acp");
        t.apply(ChannelEvent::TurnStart, 1);
        t.apply(ChannelEvent::ToolStart { call_id: Some("a".into()), name: "Bash".into(), input: json!({"command":"npm run dev","run_in_background":true}) }, 2);
        t.apply(ChannelEvent::ToolStart { call_id: Some("b".into()), name: "Bash".into(), input: json!({"command":"ls"}) }, 3);
        t.apply(ChannelEvent::ToolStart { call_id: Some("c".into()), name: "Agent".into(), input: json!({"prompt":"x","run_in_background":true}) }, 4);
        t.apply(ChannelEvent::ToolStart { call_id: Some("d".into()), name: "Monitor".into(), input: json!({}) }, 5);
        // 同一个调用再报一次不重复数
        t.apply(ChannelEvent::ToolStart { call_id: Some("a".into()), name: "Bash".into(), input: json!({"command":"npm run dev","run_in_background":true}) }, 6);
        assert_eq!(t.snap.background_started, 3);
    }

    /// OpenCode 1.x（/session/<id>/prompt_async）与 2.x（/api/session/<id>/prompt）原生发话请求形状
    #[test]
    fn opencode_prompt_request_matches_v1_and_v2_openapi() {
        let r1 = Replier::OpenCode { port: 18001, password: "p1".into() };
        let (u1, pw1, b1) = opencode_prompt_request(&r1, "ses_1", "你好").unwrap();
        assert_eq!(u1.as_str(), "http://127.0.0.1:18001/session/ses_1/prompt_async");
        assert_eq!(pw1, "p1");
        assert_eq!(b1, json!({ "parts": [{ "type": "text", "text": "你好" }] }));

        let r2 = Replier::OpenCode2 { base: "http://127.0.0.1:18002".into(), password: "p2".into() };
        let (u2, pw2, b2) = opencode_prompt_request(&r2, "ses_2", "继续检查").unwrap();
        assert_eq!(u2.as_str(), "http://127.0.0.1:18002/api/session/ses_2/prompt");
        assert_eq!(pw2, "p2");
        assert_eq!(b2, json!({ "text": "继续检查" }));
    }

    /// 关标签 / 切换模式时 close_channel 也要主动断开原生模式的 ACP / Claude 连接，立即唤醒读线程
    #[test]
    fn close_channel_shuts_down_acp_stream() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let addr = listener.local_addr().unwrap();
        let client = TcpStream::connect(addr).unwrap();
        let (mut server, _) = listener.accept().unwrap();
        server.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let ch = test_channel("tab-close-acp");
        {
            let mut t = ch.tracker.lock().unwrap();
            t.snap.agent = "kimi".into();
            t.snap.kind = "acp";
        }
        *ch.replier.lock().unwrap() = Some(Replier::Acp { stream: Arc::new(Mutex::new(client)) });
        registry().lock().unwrap().insert("pty-close-acp".into(), ch);
        let _ = close_channel("pty-close-acp");
        let mut buf = [0u8; 16];
        assert_eq!(server.read(&mut buf).unwrap(), 0, "原生连接应当立刻收到 EOF");
    }

    /// Claude 原生模式首句还没报出 session_id 时，前端传空 session_id 也能经通道停止当前回合
    #[test]
    fn claude_native_interrupt_allowed_before_session_id() {
        use std::io::BufRead;
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let addr = listener.local_addr().unwrap();
        let client = TcpStream::connect(addr).unwrap();
        let (server, _) = listener.accept().unwrap();
        server.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let ch = test_channel("tab-claude-stop");
        {
            let mut t = ch.tracker.lock().unwrap();
            t.snap.agent = "claude-code".into();
            t.snap.kind = "claude-native";
            t.snap.connection = Some("connected");
            t.apply(ChannelEvent::TurnStart, 1);
            assert!(t.snap.session_id.is_none());
        }
        *ch.replier.lock().unwrap() = Some(Replier::Acp { stream: Arc::new(Mutex::new(client)) });
        registry().lock().unwrap().insert("pty-claude-stop".into(), ch);
        // 过期的回合号仍要拒绝
        assert!(tauri::async_runtime::block_on(interrupt_impl("tab-claude-stop", "", 99)).is_err());
        tauri::async_runtime::block_on(interrupt_impl("tab-claude-stop", "", 1)).unwrap();
        let mut line = String::new();
        std::io::BufReader::new(server).read_line(&mut line).unwrap();
        let v: Value = serde_json::from_str(line.trim()).unwrap();
        assert_eq!(v["type"], "control_request");
        assert_eq!(v["request"]["subtype"], "interrupt");
        let _ = close_channel("pty-claude-stop");
    }

    /// 原生模式没有终端可读：思考原文由协议的思考增量另留一份（只留最近的），正文一写就清；终端模式的家不留
    #[test]
    fn native_runtime_keeps_live_thinking_tail_until_text_starts() {
        let mut t = Tracker::new("tab-k", "kimi", "acp");
        t.apply(ChannelEvent::TurnStart, 1);
        t.apply(ChannelEvent::ThinkingDelta("先看一下".into()), 2);
        t.apply(ChannelEvent::ThinkingDelta("目录结构。".into()), 3);
        assert_eq!(t.snap.thinking_live.as_deref(), Some("先看一下目录结构。"));
        // 很长的思考只留最近的，且不切坏字
        t.apply(ChannelEvent::ThinkingDelta("想".repeat(THINKING_LIVE_CAP)), 4);
        let live = t.snap.thinking_live.clone().unwrap();
        assert!(live.len() <= THINKING_LIVE_CAP && live.ends_with('想'));
        t.apply(ChannelEvent::TextDelta("好的".into()), 5);
        assert_eq!(t.snap.thinking_live, None, "正文开始写就让位");
        // Codex 等结构化思考通道同样实时写入 thinking_live（含第三方模型原始推理与多段摘要），避免被 48 字单行状态截断
        let mut c = Tracker::new("tab-c", "codex", "codex");
        c.apply(ChannelEvent::TurnStart, 1);
        c.apply(ChannelEvent::ThinkingDelta("**规划**\n先查入口。".into()), 2);
        c.apply(ChannelEvent::ThinkingPartBreak, 3);
        c.apply(ChannelEvent::ThinkingDelta("**验证**\n再跑单测。".into()), 4);
        assert_eq!(c.snap.thinking_live.as_deref(), Some("**规划**\n先查入口。\n\n**验证**\n再跑单测。"));
        assert_eq!(c.snap.thinking.as_deref(), Some("**验证**\n再跑单测。"));
        c.apply(ChannelEvent::TextDelta("完成了".into()), 5);
        assert_eq!(c.snap.thinking_live, None, "Codex 开始写正文后思考流让位");
    }

    /// 全流式通道统一 96 KB 预览窗口，且超限裁头时保持 Markdown 围栏/公式起手行不断裂
    #[test]
    fn native_live_text_keeps_larger_window() {
        let mut t = Tracker::new("tab-long", "claude-code", "claude-native");
        t.apply(ChannelEvent::TurnStart, 1);
        t.apply(ChannelEvent::TextDelta("a".repeat(40_000)), 2);
        assert_eq!(t.snap.live_text.as_deref().map(str::len), Some(40_000));
        // Codex / Qwen / OpenCode 同样享受 96 KB 窗口，不再被 24 KB 截头
        let mut q = Tracker::new("tab-q", "qwen", "qwen");
        q.apply(ChannelEvent::TurnStart, 1);
        q.apply(ChannelEvent::TextDelta("b".repeat(40_000)), 2);
        assert_eq!(q.snap.live_text.as_deref().map(str::len), Some(40_000));
        // 超过上限从代码块中间裁切：补回原围栏语言起手行，避免代码/正文内外反转
        let mut s = format!("前言行\n\n```python\n{}", "print(1234567890)\n".repeat(40));
        trim_live_markdown_head(&mut s, 120);
        assert!(s.len() <= 120, "trimmed len={}", s.len());
        assert!(s.starts_with("```python\n"), "应补回原代码块起手行，实际：{s}");
        assert!(s.ends_with("print(1234567890)\n"));
        // 若裁切点落在已闭合代码块之后，不误补围栏
        let mut closed = format!("```python\nold()\n```\n\n{}", "正文说明行。\n".repeat(20));
        trim_live_markdown_head(&mut closed, 80);
        assert!(closed.len() <= 80);
        assert!(!closed.starts_with("```"), "闭合后的正文不应误补围栏，实际：{closed}");
        // 超长单行兜底按字符边界截断
        let mut one_line = "中".repeat(50);
        trim_live_markdown_head(&mut one_line, 30);
        assert!(one_line.len() <= 30 && one_line.ends_with('中'));
    }

    #[test]
    fn concurrent_tools_populate_activities_and_clear_individually() {
        let mut t = Tracker::new("tab-par", "claude-code", "claude-native");
        t.apply(ChannelEvent::TurnStart, 1);
        t.apply(ChannelEvent::ToolStart { call_id: Some("c1".into()), name: "Read".into(), input: json!({"file_path": "/w/a.ts"}) }, 2);
        t.apply(ChannelEvent::ToolStart { call_id: Some("c2".into()), name: "Read".into(), input: json!({"file_path": "/w/b.ts"}) }, 3);
        t.apply(ChannelEvent::ToolStart { call_id: Some("c3".into()), name: "Grep".into(), input: json!({"pattern": "foo"}) }, 4);
        assert_eq!(t.snap.activities.len(), 3);
        assert_eq!(t.snap.activity.as_ref().map(|a| a.name.as_str()), Some("Grep"));
        t.apply(ChannelEvent::ToolEnd { call_id: Some("c2".into()) }, 5);
        assert_eq!(t.snap.activities.len(), 2);
        t.apply(ChannelEvent::TextDelta("好了".into()), 6);
        assert!(t.snap.activities.is_empty());
        assert!(t.snap.activity.is_none());
    }

    /// 原生模式：经通道发起 / 停止时要知道当前回合 id，且我们请求的回包要原样交给等着的那一方
    #[test]
    fn codex_native_tracks_turn_id_and_routes_replies_to_waiters() {
        let mut st = CodexState::default();
        map_codex(&json!({"method":"thread/started","params":{"thread":{"id":"th1","threadSource":"user"}}}), &mut st);
        map_codex(&json!({"method":"turn/started","params":{"threadId":"th1","turn":{"id":"u1"}}}), &mut st);
        assert_eq!(st.turn.as_deref(), Some("u1"));
        // 别的线程的回合不算
        map_codex(&json!({"method":"turn/started","params":{"threadId":"th9","turn":{"id":"x"}}}), &mut st);
        assert_eq!(st.turn.as_deref(), Some("u1"));
        map_codex(&json!({"method":"turn/completed","params":{"threadId":"th1","turn":{"id":"u1","status":"interrupted"}}}), &mut st);
        assert_eq!(st.turn, None);

        let (tx, rx) = std::sync::mpsc::channel();
        let msg = st.call("turn/start", json!({"threadId":"th1"}), "native");
        let id = msg["id"].as_i64().unwrap();
        st.waiters.insert(id, tx);
        map_codex(&json!({"id": id, "result": {"turn": {"id": "u2"}}}), &mut st);
        let got = rx.try_recv().expect("回包交给等着的一方");
        assert_eq!(codex_reply_result(got).unwrap()["turn"]["id"], "u2");
        assert!(st.waiters.is_empty() && !st.calls.contains_key(&id));
        // 出错时用 CLI 的原话，密钥脱敏
        let err = codex_reply_result(json!({"id":3,"error":{"code":-32600,"message":"bad token sk-live-secret-987654321"}})).unwrap_err();
        assert!(err.starts_with("bad token") && !err.contains("987654321"), "{err}");
    }

    #[test]
    fn codex_join_approval_and_turn_end() {
        let mut st = CodexState::default();
        let mut t = Tracker::new("tab-c", "codex", "codex");
        let mut apply = |msg: Value, st: &mut CodexState, t: &mut Tracker| {
            let (evs, send) = map_codex(&msg, st);
            for ev in evs {
                t.apply(ev, 1);
            }
            send
        };
        let send = apply(
            json!({"method":"thread/started","params":{"thread":{"id":"th1","path":"/r/rollout.jsonl","parentThreadId":null}}}),
            &mut st,
            &mut t,
        );
        assert_eq!(send.len(), 1);
        assert_eq!(send[0]["method"], "thread/resume");
        assert_eq!(t.snap.transcript_path.as_deref(), Some("/r/rollout.jsonl"));
        // 子 agent 的线程不跟
        apply(json!({"method":"thread/started","params":{"thread":{"id":"th2","parentThreadId":"th1"}}}), &mut st, &mut t);
        assert_eq!(t.snap.session_id.as_deref(), Some("th1"));
        apply(json!({"method":"turn/started","params":{"threadId":"th1","turn":{"id":"u1","status":"inProgress"}}}), &mut st, &mut t);
        apply(json!({"method":"item/started","params":{"threadId":"th1","turnId":"u1","item":{"type":"fileChange","id":"it1","changes":[{"path":"/w/a.txt","kind":"add","diff":"+hello"}]}}}), &mut st, &mut t);
        apply(json!({"id":7,"method":"item/fileChange/requestApproval","params":{"threadId":"th1","turnId":"u1","itemId":"it1","startedAtMs":1}}), &mut st, &mut t);
        let a = t.snap.approval.clone().unwrap();
        assert_eq!(a.request_id.as_deref(), Some("7"));
        assert_eq!(a.kind, "edit");
        assert_eq!(a.path.as_deref(), Some("/w/a.txt"));
        assert_eq!(a.diff.as_deref(), Some("+hello"), "只改一个文件不带路径行");
        assert!(st.pending.contains_key("7"));
        apply(json!({"method":"serverRequest/resolved","params":{"threadId":"th1","requestId":7}}), &mut st, &mut t);
        assert!(t.snap.approval.is_none());
        apply(json!({"method":"item/agentMessage/delta","params":{"threadId":"th1","turnId":"u1","itemId":"m1","delta":"done"}}), &mut st, &mut t);
        apply(json!({"method":"turn/completed","params":{"threadId":"th1","turn":{"id":"u1","status":"completed"}}}), &mut st, &mut t);
        let turn = t.snap.turn.clone().unwrap();
        assert_eq!(turn.status, "completed");
        assert_eq!(turn.stop_reason.as_deref(), Some("end_turn"));
        assert_eq!(t.snap.live_text.as_deref(), Some("done"));
    }

    #[test]
    fn codex_plan_updates_and_plan_delta() {
        let mut st = CodexState::default();
        let mut t = Tracker::new("tab-cp", "codex", "codex");
        let apply = |msg: Value, st: &mut CodexState, t: &mut Tracker| {
            let (evs, _send) = map_codex(&msg, st);
            for ev in evs {
                t.apply(ev, 1);
            }
        };
        apply(
            json!({"method":"thread/started","params":{"thread":{"id":"thp","path":"/r/p.jsonl","parentThreadId":null}}}),
            &mut st,
            &mut t,
        );
        apply(
            json!({"method":"turn/started","params":{"threadId":"thp","turn":{"id":"u1","status":"inProgress"}}}),
            &mut st,
            &mut t,
        );
        apply(
            json!({"method":"turn/plan/updated","params":{"threadId":"thp","turnId":"u1","explanation":"分两步","plan":[{"step":"梳理结构","status":"completed"},{"step":"写代码","status":"inProgress"},{"step":"跑测试","status":"pending"}]}}),
            &mut st,
            &mut t,
        );
        assert_eq!(t.snap.plan.len(), 3);
        assert_eq!(t.snap.plan[0].text, "梳理结构");
        assert_eq!(t.snap.plan[0].status, "completed");
        assert_eq!(t.snap.plan[1].status, "in_progress");
        assert_eq!(t.snap.plan[2].status, "pending");

        apply(
            json!({"method":"item/started","params":{"threadId":"thp","turnId":"u1","item":{"type":"plan","id":"p1","text":""}}}),
            &mut st,
            &mut t,
        );
        apply(
            json!({"method":"item/plan/delta","params":{"threadId":"thp","turnId":"u1","itemId":"p1","delta":"## 实现方案\n第一步"}}),
            &mut st,
            &mut t,
        );
        assert_eq!(t.snap.live_text.as_deref(), Some("## 实现方案\n第一步"));
    }

    #[test]
    fn codex_file_change_marks_whole_file_add_and_delete() {
        // app-server FileUpdateChange：kind 是 {type}，新建 / 删除的 diff 是文件原文
        let a = approval_from_tool(
            "fileChange",
            &json!({"changes":[
                {"path":"/w/a.txt","kind":{"type":"add"},"diff":"apple\nbanana\n"},
                {"path":"/w/b.txt","kind":{"type":"delete"},"diff":"old\n"},
                {"path":"/w/c.txt","kind":{"type":"update","move_path":null},"diff":"@@ -1 +1 @@\n-x\n+y\n"},
            ]}),
        );
        assert_eq!(
            a.diff.as_deref(),
            Some("*** /w/a.txt\n+apple\n+banana\n*** /w/b.txt\n-old\n*** /w/c.txt\n@@ -1 +1 @@\n-x\n+y\n")
        );
        // 已带符号的不再补
        assert_eq!(mark_whole_file("+hello", '+'), "+hello");
        assert_eq!(mark_whole_file("", '+'), "");
    }

    #[test]
    fn codex_execpolicy_prefix_unwraps_shells_and_redacts() {
        assert_eq!(
            format_codex_execpolicy_prefix(&[
                "D:\\PowerShell-7.6.7-win-x64\\pwsh.exe".into(),
                "-Command".into(),
                "echo mesa > mesa_probe.txt".into(),
            ]),
            "echo mesa > mesa_probe.txt"
        );
        assert_eq!(
            format_codex_execpolicy_prefix(&[
                "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe".into(),
                "-NoProfile".into(),
                "-ExecutionPolicy".into(),
                "Bypass".into(),
                "-Command".into(),
                "Get-ChildItem src".into(),
            ]),
            "Get-ChildItem src"
        );
        assert_eq!(
            format_codex_execpolicy_prefix(&["/bin/zsh".into(), "-lc".into(), "cargo test --lib".into()]),
            "cargo test --lib"
        );
        assert_eq!(
            format_codex_execpolicy_prefix(&["cmd.exe".into(), "/d".into(), "/c".into(), "dir /b".into()]),
            "dir /b"
        );
        assert_eq!(
            format_codex_execpolicy_prefix(&["git".into(), "status".into()]),
            "git status"
        );
        // 含密钥的命令前缀出站前必须脱敏
        let redacted = format_codex_execpolicy_prefix(&[
            "curl".into(),
            "-H".into(),
            "Authorization: Bearer sk-1234567890abcdefghij123456".into(),
        ]);
        assert!(!redacted.contains("sk-1234567890abcdefghij123456"), "{redacted}");
    }

    #[test]
    fn codex_command_approval_maps_available_decisions_and_resolves_exact_payload() {
        let mut st = CodexState::default();
        let mut t = Tracker::new("tab-c", "codex", "codex");
        let apply = |msg: Value, st: &mut CodexState, t: &mut Tracker| {
            let (evs, _) = map_codex(&msg, st);
            for ev in evs {
                t.apply(ev, 1);
            }
        };
        apply(json!({"method":"thread/started","params":{"thread":{"id":"th1"}}}), &mut st, &mut t);
        // 2026-12-01 Windows Codex 0.172.0 实录载荷
        let amendment = json!({
            "acceptWithExecpolicyAmendment": {
                "execpolicy_amendment": [
                    "D:\\PowerShell-7.6.7-win-x64\\pwsh.exe",
                    "-Command",
                    "echo mesa > mesa_probe.txt"
                ]
            }
        });
        apply(
            json!({
                "id": 0,
                "method": "item/commandExecution/requestApproval",
                "params": {
                    "kind": "command",
                    "threadId": "th1",
                    "turnId": "u1",
                    "itemId": "call_1",
                    "startedAtMs": 1,
                    "reason": "写一个探针文件，可以吗？",
                    "command": "\"D:\\\\PowerShell-7.6.7-win-x64\\\\pwsh.exe\" -Command 'echo mesa > mesa_probe.txt'",
                    "proposedExecpolicyAmendment": ["D:\\PowerShell-7.6.7-win-x64\\pwsh.exe", "-Command", "echo mesa > mesa_probe.txt"],
                    "availableDecisions": ["accept", amendment, "cancel"]
                }
            }),
            &mut st,
            &mut t,
        );
        let a = t.snap.approval.clone().unwrap();
        assert_eq!(a.kind, "execute");
        assert_eq!(a.detail.as_deref(), Some("写一个探针文件，可以吗？"));
        assert_eq!(a.choices.len(), 3);
        assert_eq!((a.choices[0].id.as_str(), a.choices[0].kind, a.choices[0].primary), ("codex:0", "allow", true));
        assert_eq!((a.choices[1].id.as_str(), a.choices[1].kind, a.choices[1].persistent), ("codex:1", "allow_always", true));
        assert_eq!(a.choices[1].label, "同类命令不再问：echo mesa > mesa_probe.txt");
        assert!(a.choices[1].title.as_deref().unwrap().contains("Codex 本机规则"));
        assert_eq!((a.choices[2].id.as_str(), a.choices[2].kind, a.choices[2].label.as_str()), ("codex:2", "deny", "拒绝"));

        let pending = st.pending.get("0").unwrap();
        assert_eq!(codex_resolve_decision(pending, "codex:0").unwrap(), json!("accept"));
        assert_eq!(codex_resolve_decision(pending, "codex:1").unwrap(), amendment);
        assert_eq!(codex_resolve_decision(pending, "codex:2").unwrap(), json!("cancel"));
        // 工作台快捷批准/拒绝仍兼容 allow / allow_always / deny
        assert_eq!(codex_resolve_decision(pending, "allow").unwrap(), json!("accept"));
        assert_eq!(codex_resolve_decision(pending, "allow_always").unwrap(), amendment);
        assert_eq!(codex_resolve_decision(pending, "deny").unwrap(), json!("cancel"));
    }

    #[test]
    fn codex_network_approval_maps_allow_deny_rules_and_keeps_generic_deny_non_persistent() {
        let mut st = CodexState::default();
        let mut t = Tracker::new("tab-c", "codex", "codex");
        let apply = |msg: Value, st: &mut CodexState, t: &mut Tracker| {
            let (evs, _) = map_codex(&msg, st);
            for ev in evs {
                t.apply(ev, 1);
            }
        };
        apply(json!({"method":"thread/started","params":{"thread":{"id":"th1"}}}), &mut st, &mut t);
        let net_allow = json!({ "applyNetworkPolicyAmendment": { "network_policy_amendment": { "host": "api.example.com", "action": "allow" } } });
        let net_deny = json!({ "applyNetworkPolicyAmendment": { "network_policy_amendment": { "host": "api.example.com", "action": "deny" } } });
        apply(
            json!({
                "id": 9,
                "method": "item/commandExecution/requestApproval",
                "params": {
                    "kind": "command",
                    "threadId": "th1",
                    "turnId": "u1",
                    "itemId": "call_net",
                    "startedAtMs": 1,
                    "command": "curl https://api.example.com/data",
                    "networkApprovalContext": { "host": "api.example.com", "protocol": "https" },
                    "availableDecisions": ["accept", "acceptForSession", net_allow, net_deny, "decline", "cancel"]
                }
            }),
            &mut st,
            &mut t,
        );
        let a = t.snap.approval.clone().unwrap();
        assert_eq!(a.kind, "fetch");
        assert_eq!(a.command.as_deref(), Some("curl https://api.example.com/data"));
        assert_eq!(a.detail.as_deref(), Some("访问 https://api.example.com"));
        assert_eq!(a.choices.len(), 6);
        assert_eq!(a.choices[1].label, "本会话都允许");
        assert_eq!(a.choices[2].label, "始终允许访问 api.example.com");
        assert_eq!((a.choices[3].label.as_str(), a.choices[3].kind, a.choices[3].persistent), ("始终禁止访问 api.example.com", "deny", true));
        assert_eq!(a.choices[4].label, "拒绝，让它换个办法");
        assert_eq!(a.choices[5].label, "拒绝并停下这一轮");

        let pending = st.pending.get("9").unwrap();
        assert_eq!(codex_resolve_decision(pending, "codex:2").unwrap(), net_allow);
        assert_eq!(codex_resolve_decision(pending, "codex:3").unwrap(), net_deny);
        // 通用 "deny"（如工作台快捷拒绝）绝不能误选持久化网络禁止规则，必须选非持久的 decline
        assert_eq!(codex_resolve_decision(pending, "deny").unwrap(), json!("decline"));
    }

    #[test]
    fn codex_approval_synthesizes_without_available_decisions_and_falls_back_on_unknown() {
        let (choices, opts) = codex_command_approval_choices(&json!({
            "proposedExecpolicyAmendment": ["git", "status"],
            "proposedNetworkPolicyAmendments": [
                { "host": "pypi.org", "action": "allow" },
                { "host": "bad.test", "action": "deny" }
            ]
        }));
        assert_eq!(choices.len(), 5);
        assert_eq!(choices[1].label, "同类命令不再问：git status");
        assert_eq!(choices[2].label, "始终允许访问 pypi.org");
        assert_eq!(choices[3].label, "拒绝");
        assert_eq!(choices[4].label, "始终禁止访问 bad.test");
        assert_eq!(opts.len(), 5);

        // 遇到未知决策变体时放弃结构化选项，让前端退回终端菜单，绝不悄悄漏掉选项
        let (unknown_choices, _) = codex_command_approval_choices(&json!({
            "availableDecisions": ["accept", { "futureUnknownPolicy": {} }, "cancel"]
        }));
        assert!(unknown_choices.is_empty());

        // fileChange 带 grantRoot 时提供目录范围说明
        let (fc, _) = codex_file_change_approval_choices(&json!({ "grantRoot": "/repo/sub" }));
        assert_eq!(fc.len(), 3);
        assert_eq!(fc[1].label, "本会话允许改此目录");
        assert!(fc[1].title.as_deref().unwrap().contains("/repo/sub"));
    }

    #[test]
    fn codex_joins_resumed_thread_from_loaded_list() {
        let mut st = CodexState::default();
        let ask = st.call("thread/loaded/list", json!({}), "loaded");
        let id = ask["id"].clone();
        let (evs, send) = map_codex(&json!({"id": id, "result": {"data": ["th9"], "nextCursor": null}}), &mut st);
        assert!(matches!(&evs[0], ChannelEvent::Session { id, .. } if id == "th9"));
        assert_eq!(send[0]["method"], "thread/resume");
        assert!(st.joined);
    }

    /// 新线程第一条消息前没有 rollout，resume 报错；线程转为 active 时再订一次（2026-10-20 端到端实测）
    #[test]
    fn codex_resubscribes_when_thread_becomes_active() {
        let mut st = CodexState::default();
        let (_, send) = map_codex(&json!({"method":"thread/started","params":{"thread":{"id":"th1"}}}), &mut st);
        let rid = send[0]["id"].clone();
        map_codex(&json!({"id": rid, "error": {"code": -32600, "message": "no rollout found for thread id th1"}}), &mut st);
        assert!(!st.subscribed);
        let (evs, send) = map_codex(
            &json!({"method":"thread/status/changed","params":{"threadId":"th1","status":{"type":"active","activeFlags":[]}}}),
            &mut st,
        );
        assert_eq!(evs, vec![ChannelEvent::TurnStart]);
        assert_eq!(send[0]["method"], "thread/resume");
        let rid = send[0]["id"].clone();
        map_codex(&json!({"id": rid, "result": {"thread": {"id": "th1", "path": "/r/x.jsonl"}}}), &mut st);
        assert!(st.subscribed);
        let (_, send) = map_codex(
            &json!({"method":"thread/status/changed","params":{"threadId":"th1","status":{"type":"active"}}}),
            &mut st,
        );
        assert!(send.is_empty(), "订上了就不再重复订");
        let (evs, _) = map_codex(
            &json!({"method":"thread/status/changed","params":{"threadId":"th1","status":{"type":"idle"}}}),
            &mut st,
        );
        assert!(matches!(evs[0], ChannelEvent::TurnEnd { .. }));
    }

    #[test]
    fn codebuddy_repl_tool_shows_code() {
        let a = approval_from_tool("REPL", &json!({"code": "return await Bash({ command: \"ls\" })"}));
        assert_eq!(a.kind, "execute");
        assert!(a.command.unwrap().contains("Bash"));
    }

    #[test]
    fn split_codex_args_routes_config_to_server() {
        let args: Vec<String> = [
            "resume", "abc", "-c", "model_provider=\"ccode\"", "-m", "gpt", "--no-daemon", "--enable", "x", "-s",
            "workspace-write",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let (server, tui) = split_codex_args(&args, 4242);
        // 恢复时权限参数改成 app-server 配置（远程 TUI 恢复时拒收）
        assert_eq!(
            server,
            vec!["-c", "model_provider=\"ccode\"", "--enable", "x", "-c", "sandbox_mode=\"workspace-write\""]
        );
        assert_eq!(
            tui,
            vec![
                "resume",
                "abc",
                "--remote",
                "ws://127.0.0.1:4242",
                "--remote-auth-token-env",
                "CCODE_CODEX_TOKEN",
                "-m",
                "gpt",
            ]
        );
        // 新开会话照旧让 TUI 带权限参数（端到端验过）
        let fresh: Vec<String> = ["-s", "workspace-write", "-a", "on-request"].iter().map(|s| s.to_string()).collect();
        let (server, tui) = split_codex_args(&fresh, 1);
        assert!(server.is_empty());
        assert!(tui.ends_with(&fresh));
        let full: Vec<String> = ["resume", "x", "--dangerously-bypass-approvals-and-sandbox"].iter().map(|s| s.to_string()).collect();
        let (server, _) = split_codex_args(&full, 1);
        assert_eq!(server, vec!["-c", "approval_policy=\"never\"", "-c", "sandbox_mode=\"danger-full-access\""]);
        let (_, tui) = split_codex_args(&["-m".to_string(), "x".to_string()], 1);
        assert_eq!(tui[0], "--remote");
    }

    #[test]
    fn split_codex_args_keeps_update_prompt_switch_on_tui() {
        // 远程 TUI 按本地配置弹更新提示：开关只给 app-server 关不掉，新开与恢复都得留在 TUI 上
        for head in [&[][..], &["resume", "abc"][..]] {
            let args: Vec<String> = head
                .iter()
                .chain(["-c", "model_provider=\"ccode\"", "-c", "check_for_update_on_startup=false", "-m", "gpt"].iter())
                .map(|s| s.to_string())
                .collect();
            let (server, tui) = split_codex_args(&args, 1);
            assert_eq!(server, vec!["-c", "model_provider=\"ccode\""], "{head:?}");
            assert!(
                tui.windows(2).any(|w| w[0] == "-c" && w[1] == "check_for_update_on_startup=false"),
                "{head:?}: {tui:?}"
            );
        }
    }

    #[test]
    fn split_codex_args_gives_effort_to_both_sides() {
        // 远程 TUI 不知道思考档时底栏画 default，聊天芯片跟着显示「默认」：两边都要有
        for head in [&[][..], &["resume", "abc"][..]] {
            let args: Vec<String> = head
                .iter()
                .chain(["-c", "model_reasoning_effort=\"medium\"", "-m", "glm"].iter())
                .map(|s| s.to_string())
                .collect();
            let (server, tui) = split_codex_args(&args, 1);
            assert_eq!(server, vec!["-c", "model_reasoning_effort=\"medium\""], "{head:?}");
            assert!(
                tui.windows(2).any(|w| w[0] == "-c" && w[1] == "model_reasoning_effort=\"medium\""),
                "{head:?}: {tui:?}"
            );
        }
    }

    #[test]
    fn merge_settings_hooks_inline_and_missing() {
        let hooks = json!({"hooks": {"Stop": []}});
        let mut args = vec!["--model".to_string(), "x".to_string()];
        assert!(merge_settings_hooks(&mut args, &hooks));
        assert_eq!(args[0], "--settings");
        assert_eq!(serde_json::from_str::<Value>(&args[1]).unwrap(), hooks);
        let mut args = vec!["--settings".to_string(), r#"{"env":{"A":"1"}}"#.to_string()];
        assert!(merge_settings_hooks(&mut args, &hooks));
        let v: Value = serde_json::from_str(&args[1]).unwrap();
        assert_eq!(v["env"]["A"], "1");
        assert!(v["hooks"]["Stop"].is_array());
    }

    #[test]
    fn merge_settings_hooks_rewrites_override_file() {
        let dir = std::env::temp_dir().join(format!("cc-chan-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("claude-settings.json");
        std::fs::write(&f, r#"{"env":{"ANTHROPIC_AUTH_TOKEN":"k"}}"#).unwrap();
        let mut args = vec!["--settings".to_string(), f.to_string_lossy().into_owned()];
        assert!(merge_settings_hooks(&mut args, &json!({"hooks": {"Stop": []}})));
        assert_eq!(args[1], f.to_string_lossy());
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&f).unwrap()).unwrap();
        assert_eq!(v["env"]["ANTHROPIC_AUTH_TOKEN"], "k");
        assert!(v["hooks"].is_object());
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn ws_frame_roundtrip_unmasks_and_joins_fragments() {
        // 客户端帧带掩码，按服务端视角解回原文
        let frame = ws_encode_text(br#"{"a":1}"#);
        let mut pongs = 0;
        let got = ws_read_message(&mut &frame[..], &mut |_| pongs += 1).unwrap().unwrap();
        assert_eq!(got, br#"{"a":1}"#);
        // 服务端分片（不带掩码）+ 中间夹一个 ping
        let mut data = vec![0x01, 3];
        data.extend_from_slice(b"abc");
        data.extend_from_slice(&[0x89, 0]);
        data.extend_from_slice(&[0x80, 2]);
        data.extend_from_slice(b"de");
        let got = ws_read_message(&mut &data[..], &mut |_| pongs += 1).unwrap().unwrap();
        assert_eq!(got, b"abcde");
        assert_eq!(pongs, 1);
        // 长度 126 档
        let long = vec![b'x'; 300];
        let frame = ws_encode_text(&long);
        let got = ws_read_message(&mut &frame[..], &mut |_| {}).unwrap().unwrap();
        assert_eq!(got.len(), 300);
    }

    #[test]
    fn approval_from_tool_shapes() {
        let a = approval_from_tool(
            "Edit",
            &json!({"file_path":"/w/a.rs","old_string":"x","new_string":"y"}),
        );
        assert_eq!((a.kind, a.path.as_deref(), a.old_text.as_deref(), a.new_text.as_deref()), ("edit", Some("/w/a.rs"), Some("x"), Some("y")));
        let a = approval_from_tool("run_shell_command", &json!({"command":"ls"}));
        assert_eq!(a.kind, "execute");
        let a = approval_from_tool(
            "ExitPlanMode",
            &json!({"plan":"# 方案\n\n1. 写探针","planFilePath":"/h/.claude/plans/a.md"}),
        );
        assert_eq!((a.kind, a.plan.as_deref(), a.path.as_deref(), a.detail.as_deref()), ("other", Some("# 方案\n\n1. 写探针"), Some("/h/.claude/plans/a.md"), None));
        let a = approval_from_tool("mcp__srv__tool", &json!({"q":"x"}));
        assert_eq!(a.kind, "other");
        assert!(a.detail.unwrap().contains("\"q\""));
        let long = "z".repeat(PREVIEW_CAP + 10);
        let a = approval_from_tool("Bash", &json!({ "command": long }));
        assert!(a.command.unwrap().contains("后面还有"));
    }

    fn tool(id: &str, name: &str, input: Value) -> ChannelEvent {
        ChannelEvent::ToolStart { call_id: Some(id.into()), name: name.into(), input }
    }

    fn end(id: &str) -> ChannelEvent {
        ChannelEvent::ToolEnd { call_id: Some(id.into()) }
    }

    #[test]
    fn activity_follows_running_tools() {
        let mut t = tracker();
        t.apply(ChannelEvent::TurnStart, 1);
        assert!(t.snap.activity.is_none());
        t.apply(tool("a", "Bash", json!({"command":"npm test","description":"跑测试"})), 2);
        let a = t.snap.activity.clone().unwrap();
        assert_eq!((a.name.as_str(), a.started_at), ("Bash", 2));
        assert_eq!(serde_json::from_str::<Value>(&a.input).unwrap()["command"], "npm test");
        // 并行：取最近开始的；它结束了回到前一个
        t.apply(tool("b", "Read", json!({"file_path":"/w/a.rs"})), 3);
        assert_eq!(t.snap.activity.as_ref().unwrap().name, "Read");
        t.apply(end("b"), 4);
        assert_eq!(t.snap.activity.as_ref().unwrap().name, "Bash");
        t.apply(end("a"), 5);
        assert!(t.snap.activity.is_none());
        // 开始写回复：没结束事件的工具也不再算在跑
        t.apply(tool("c", "Grep", json!({"pattern":"x"})), 6);
        t.apply(ChannelEvent::TextDelta("好了".into()), 7);
        assert!(t.snap.activity.is_none());
        t.apply(tool("d", "Bash", json!({"command":"ls"})), 8);
        t.apply(ChannelEvent::TurnEnd { reason: None }, 9);
        assert!(t.snap.activity.is_none(), "一轮结束清空");
    }

    #[test]
    fn activity_ignores_late_start_after_end_in_async_hooks() {
        // Windows 上 Claude 的 hooks 在后台跑，结束可能比开始先到
        let mut t = tracker();
        t.async_hooks = true;
        t.apply(ChannelEvent::TurnStart, 1);
        t.apply(end("x"), 2);
        t.apply(tool("x", "Bash", json!({"command":"echo hi"})), 3);
        assert!(t.snap.activity.is_none());
        t.apply(tool("y", "Edit", json!({"file_path":"/w/b.rs","old_string":"a","new_string":"b"})), 4);
        assert_eq!(t.snap.activity.as_ref().unwrap().name, "Edit");
    }

    #[test]
    fn activity_input_is_slimmed_and_redacted() {
        let long = "x".repeat(ACTIVITY_STR_CAP + 50);
        let input = slim_input(&json!({
            "command": format!("curl -H 'Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz0123' {long}"),
            "nested": {"deep": {"deeper": {"deepest": "gone"}}},
        }));
        let v: Value = serde_json::from_str(&input).unwrap();
        let cmd = v["command"].as_str().unwrap();
        assert!(!cmd.contains("sk-abcdefghijklmnopqrstuvwxyz0123"), "{cmd}");
        assert!(cmd.ends_with('…') && cmd.chars().count() <= ACTIVITY_STR_CAP + 1);
        assert!(v["nested"]["deep"]["deeper"].is_null(), "限深");
        assert_eq!(slim_input(&Value::Null), "");
    }

    #[test]
    fn thinking_from_codex_reasoning_summary() {
        let mut st = CodexState::default();
        let mut t = Tracker::new("tab-c", "codex", "codex");
        let apply = |msg: Value, st: &mut CodexState, t: &mut Tracker| {
            for ev in map_codex(&msg, st).0 {
                t.apply(ev, 1);
            }
        };
        apply(json!({"method":"thread/started","params":{"thread":{"id":"th1","path":"/r/x.jsonl","parentThreadId":null}}}), &mut st, &mut t);
        apply(json!({"method":"turn/started","params":{"threadId":"th1","turn":{"id":"u1"}}}), &mut st, &mut t);
        let reason = |m: &str, extra: Value| {
            let mut p = json!({"threadId":"th1","turnId":"u1","itemId":"r1","summaryIndex":0});
            if let (Some(o), Some(e)) = (p.as_object_mut(), extra.as_object()) {
                o.extend(e.clone());
            }
            json!({"method": m, "params": p})
        };
        apply(json!({"method":"item/started","params":{"threadId":"th1","turnId":"u1","item":{"type":"reasoning","id":"r1","summary":[],"content":[]}}}), &mut st, &mut t);
        apply(reason("item/reasoning/summaryPartAdded", json!({})), &mut st, &mut t);
        apply(reason("item/reasoning/summaryTextDelta", json!({"delta":"**规划修复步骤**\n\n先看"})), &mut st, &mut t);
        apply(reason("item/reasoning/summaryTextDelta", json!({"delta":"调用方"})), &mut st, &mut t);
        // 有摘要的条目，原始推理增量不再拼进来
        apply(reason("item/reasoning/textDelta", json!({"delta":"raw"})), &mut st, &mut t);
        assert_eq!(t.snap.thinking.as_deref(), Some("**规划修复步骤**\n\n先看调用方"));
        // 新的一段摘要：单行摘要切到新段，实时思考原文以空行衔接不截断前段
        apply(reason("item/reasoning/summaryPartAdded", json!({"summaryIndex":1})), &mut st, &mut t);
        assert!(t.snap.thinking.is_none());
        apply(reason("item/reasoning/summaryTextDelta", json!({"delta":"**跑测试**"})), &mut st, &mut t);
        assert_eq!(t.snap.thinking_live.as_deref(), Some("**规划修复步骤**\n\n先看调用方\n\n**跑测试**"));
        // 动手了：思考不再是「现在」
        apply(json!({"method":"item/started","params":{"threadId":"th1","turnId":"u1","item":{"type":"commandExecution","id":"c1","command":"/bin/zsh -lc 'npm test'"}}}), &mut st, &mut t);
        assert!(t.snap.thinking.is_none());
        assert!(t.snap.thinking_live.is_none());
        let a = t.snap.activity.clone().unwrap();
        assert_eq!(a.name, "commandExecution");
        assert!(a.input.contains("npm test"));
        // 没有摘要的模型：原始推理兜底并实时写入 thinking_live
        apply(json!({"method":"item/started","params":{"threadId":"th1","turnId":"u1","item":{"type":"reasoning","id":"r2","summary":[],"content":[]}}}), &mut st, &mut t);
        apply(json!({"method":"item/reasoning/textDelta","params":{"threadId":"th1","turnId":"u1","itemId":"r2","delta":"想一想","contentIndex":0}}), &mut st, &mut t);
        assert_eq!(t.snap.thinking.as_deref(), Some("想一想"));
        assert_eq!(t.snap.thinking_live.as_deref(), Some("想一想"));
    }

    #[test]
    fn thinking_from_qwen_and_opencode() {
        let mut t = Tracker::new("tab-q", "qwen", "qwen");
        let ev = |delta: Value| json!({"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":delta}});
        for e in [
            json!({"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}}),
            ev(json!({"type":"thinking_delta","thinking":"先看目录"})),
        ] {
            for x in map_qwen(&e) {
                t.apply(x, 1);
            }
        }
        assert_eq!(t.snap.thinking.as_deref(), Some("先看目录"));
        for x in map_qwen(&ev(json!({"type":"text_delta","text":"好的"}))) {
            t.apply(x, 2);
        }
        assert!(t.snap.thinking.is_none(), "开始写回复就清掉");

        let mut st = OpenCodeState::default();
        let mut t = Tracker::new("tab-o", "opencode", "opencode");
        let part = json!({"type":"message.part.updated","properties":{"sessionID":"ses_1","part":{"id":"p1","type":"reasoning","sessionID":"ses_1"}}});
        let delta = json!({"type":"message.part.delta","properties":{"sessionID":"ses_1","messageID":"m1","partID":"p1","field":"text","delta":"想想怎么改"}});
        for e in [part, delta] {
            for x in map_opencode(&e, &mut st) {
                t.apply(x, 1);
            }
        }
        assert_eq!(t.snap.thinking.as_deref(), Some("想想怎么改"));
        assert!(t.snap.live_text.is_none(), "思考不进实时正文");
    }

    #[test]
    fn thinking_is_capped() {
        let mut t = tracker();
        t.apply(ChannelEvent::TurnStart, 1);
        t.apply(ChannelEvent::ThinkingDelta("想".repeat(THINKING_CAP)), 2);
        t.apply(ChannelEvent::ThinkingDelta("更多".into()), 3);
        let th = t.snap.thinking.clone().unwrap();
        assert!(th.len() <= THINKING_CAP && !th.contains("更多"));
    }

    fn notification() -> ChannelEvent {
        ChannelEvent::ApprovalAsked {
            request_id: None,
            call_id: None,
            name: None,
            input: Value::Null,
            replyable: false,
            detail: Some("Claude needs your permission to use Bash".into()),
        }
    }

    fn permission_request(name: &str, input: Value) -> ChannelEvent {
        ChannelEvent::ApprovalAsked {
            request_id: None,
            call_id: None,
            name: Some(name.into()),
            input,
            replyable: false,
            detail: None,
        }
    }

    /// Windows 上 Claude 的 hooks 后台跑（每个约一秒才落日志）：「等批准」先于它那个工具的 PreToolUse 到、
    /// 上一个工具的 PostToolUse 晚到，卡片仍要显示对的命令、不被晚到的结束撤掉
    #[test]
    fn async_hooks_tolerate_out_of_order_approval() {
        let mut t = tracker();
        t.async_hooks = true;
        let read = json!({"file_path": "/w/a.rs"});
        let bash = json!({"command": "echo mesa > mesa_probe.txt"});
        t.apply(ChannelEvent::TurnStart, 1);
        t.apply(tool("A", "Read", read.clone()), 2);
        t.apply(notification(), 3);
        let a = t.snap.approval.clone().unwrap();
        assert_eq!(a.command, None, "不拿上一个工具（读文件）充数");
        assert_eq!(a.detail.as_deref(), Some("Claude needs your permission to use Bash"));
        t.apply(end("A"), 4);
        assert!(t.snap.approval.is_some(), "晚到的上一个工具结束不撤卡");
        assert_eq!(t.snap.turn.as_ref().unwrap().status, "awaiting_approval");
        t.apply(tool("B", "Bash", bash.clone()), 5);
        assert_eq!(t.snap.approval.as_ref().unwrap().command.as_deref(), Some("echo mesa > mesa_probe.txt"));
        t.apply(permission_request("Bash", bash.clone()), 6);
        assert_eq!(t.snap.approval.as_ref().unwrap().command.as_deref(), Some("echo mesa > mesa_probe.txt"));
        t.apply(end("B"), 7);
        assert!(t.snap.approval.is_none(), "对上的工具结束 = 答完");
        assert_eq!(t.snap.turn.as_ref().unwrap().status, "running");
        t.apply(ChannelEvent::TurnEnd { reason: Some("end_turn".into()) }, 8);
        assert_eq!(t.snap.turn.as_ref().unwrap().status, "completed");
    }

    /// 结束事件比开始事件先到：PermissionRequest 给了内容，PostToolUse 先到不算（还对不上），PreToolUse 晚到时对上 → 答完
    #[test]
    fn async_hooks_tool_end_before_start() {
        let mut t = tracker();
        t.async_hooks = true;
        let bash = json!({"command": "ls"});
        t.apply(ChannelEvent::TurnStart, 1);
        t.apply(permission_request("Bash", bash.clone()), 2);
        assert_eq!(t.snap.approval.as_ref().unwrap().command.as_deref(), Some("ls"));
        t.apply(notification(), 3);
        assert_eq!(t.snap.approval.as_ref().unwrap().command.as_deref(), Some("ls"), "一句话的提示不覆盖已有内容");
        t.apply(end("B"), 4);
        assert!(t.snap.approval.is_some());
        t.apply(tool("B", "Bash", bash), 5);
        assert!(t.snap.approval.is_none());
        assert_eq!(t.snap.turn.as_ref().unwrap().status, "running");
        // 另一个不相干的工具开始不会凭空出卡
        t.apply(tool("C", "Read", json!({"file_path": "/x"})), 6);
        assert!(t.snap.approval.is_none());
    }

    /// 同步 hooks（macOS / Linux 与其余家）照旧：等批准时用上一个工具补内容
    #[test]
    fn sync_hooks_keep_last_tool_fallback() {
        let mut t = tracker();
        t.apply(ChannelEvent::TurnStart, 1);
        t.apply(tool("B", "Bash", json!({"command": "ls"})), 2);
        t.apply(notification(), 3);
        assert_eq!(t.snap.approval.as_ref().unwrap().command.as_deref(), Some("ls"));
        t.apply(end("B"), 4);
        assert!(t.snap.approval.is_none());
    }

    #[test]
    fn session_path_drops_windows_verbatim_prefix() {
        let mut t = tracker();
        t.apply(
            ChannelEvent::Session { id: "a".into(), path: Some(r"\\?\C:\Users\x\.codex\r.jsonl".into()), source: None },
            0,
        );
        assert_eq!(t.snap.transcript_path.as_deref(), Some(r"C:\Users\x\.codex\r.jsonl"));
        t.apply(ChannelEvent::Session { id: "a".into(), path: Some("/Users/x/r.jsonl".into()), source: None }, 1);
        assert_eq!(t.snap.transcript_path.as_deref(), Some("/Users/x/r.jsonl"), "POSIX 路径原样");
    }

    #[test]
    fn live_text_resets_each_turn() {
        let mut t = tracker();
        t.apply(ChannelEvent::TurnStart, 1);
        t.apply(ChannelEvent::TextDelta("一".into()), 1);
        t.apply(ChannelEvent::TurnEnd { reason: None }, 2);
        t.apply(ChannelEvent::TurnStart, 3);
        assert!(t.snap.live_text.is_none());
        assert_eq!(t.snap.turn.as_ref().unwrap().seq, 2);
    }

    #[test]
    fn agy_preinvocation_and_hybrid_osc7501_approval_roundtrip() {
        let mut t = Tracker::new("tab-agy", "agy", "hooks");
        for ev in map_hook(&rec(
            r#"1792430340 tab-agy {"session_id":"550e8400-e29b-41d4-a716-446655440000","hook_event_name":"PreInvocation"}"#,
        )) {
            t.apply(ev, 10);
        }
        assert_eq!(t.snap.turn.as_ref().map(|x| x.status), Some("running"));
        t.apply(
            ChannelEvent::ToolStart {
                call_id: Some("call-1".into()),
                name: "run_command".into(),
                input: json!({
                    "CommandLine": "echo mesa > mesa_probe.txt",
                    "toolSummary": "写探针",
                }),
            },
            20,
        );
        let blocked = crate::program_status::Report {
            state: crate::program_status::State::Blocked,
            kind: None,
            msg: Some("Waiting for approval".into()),
        };
        for ev in map_agy_hooks_program_status(&blocked, &t.snap.turn) {
            t.apply(ev, 30);
        }
        assert_eq!(t.snap.turn.as_ref().map(|x| x.status), Some("awaiting_approval"));
        assert_eq!(
            t.snap.approval.as_ref().and_then(|a| a.command.as_deref()),
            Some("echo mesa > mesa_probe.txt")
        );
        let working = crate::program_status::Report {
            state: crate::program_status::State::Working,
            kind: None,
            msg: Some("Running command".into()),
        };
        for ev in map_agy_hooks_program_status(&working, &t.snap.turn) {
            t.apply(ev, 40);
        }
        assert!(t.snap.approval.is_none());
        assert_eq!(t.snap.turn.as_ref().map(|x| x.status), Some("running"));

        // OSC 7501 报 Idle / Done 时也能直接收掉已开的 agy hooks 回合（防漏发 Stop 永久转圈）
        let idle = crate::program_status::Report {
            state: crate::program_status::State::Idle,
            kind: None,
            msg: None,
        };
        for ev in map_agy_hooks_program_status(&idle, &t.snap.turn) {
            t.apply(ev, 50);
        }
        assert_eq!(t.snap.turn.as_ref().map(|x| x.status), Some("completed"));
        assert!(t.snap.turn.as_ref().and_then(|x| x.ended_at).is_some());
    }

    #[test]
    fn agy_real_hook_envelope_locks_session_and_maps_tool_call() {
        let mut t = Tracker::new("tab-agy-real", "agy", "hooks");
        let lines = [
            r#"1795512445 tab-agy-real {"conversationId":"6f4ac1c4-afd5-4faf-8270-39b2c5a3b7b4","hookEventName":"SessionStart","transcriptPath":"/u/.gemini/antigravity-cli/brain/6f4ac1c4-afd5-4faf-8270-39b2c5a3b7b4/.system_generated/logs/transcript_full.jsonl"}"#,
            r#"1795512445 tab-agy-real {"conversationId":"6f4ac1c4-afd5-4faf-8270-39b2c5a3b7b4","hookEventName":"PreInvocation","transcriptPath":"/u/.gemini/antigravity-cli/brain/6f4ac1c4-afd5-4faf-8270-39b2c5a3b7b4/.system_generated/logs/transcript_full.jsonl"}"#,
            r#"1795512446 tab-agy-real {"conversationId":"6f4ac1c4-afd5-4faf-8270-39b2c5a3b7b4","hookEventName":"PreToolUse","toolCall":{"id":"tc-1","name":"run_command","args":{"CommandLine":"echo ok"}}}"#,
        ];
        for (i, line) in lines.iter().enumerate() {
            for ev in map_hook(&rec(line)) {
                t.apply(ev, (i as i64 + 1) * 10);
            }
        }
        assert_eq!(
            t.snap.session_id.as_deref(),
            Some("6f4ac1c4-afd5-4faf-8270-39b2c5a3b7b4")
        );
        assert_eq!(
            t.snap.transcript_path.as_deref(),
            Some("/u/.gemini/antigravity-cli/brain/6f4ac1c4-afd5-4faf-8270-39b2c5a3b7b4/.system_generated/logs/transcript_full.jsonl")
        );
        assert_eq!(t.snap.session_seq, 0, "首次 SessionStart 锁定会话，不触发换会话");
        assert_eq!(t.snap.turn.as_ref().map(|x| x.status), Some("running"));
        assert_eq!(
            t.snap.activity.as_ref().map(|a| a.name.as_str()),
            Some("run_command")
        );

        for ev in map_hook(&rec(
            r#"1795512447 tab-agy-real {"conversationId":"6f4ac1c4-afd5-4faf-8270-39b2c5a3b7b4","hookEventName":"PostToolUse","toolCall":{"id":"tc-1","name":"run_command","args":{"CommandLine":"echo ok"}}}"#,
        )) {
            t.apply(ev, 40);
        }
        assert!(t.snap.activity.is_none());

        for ev in map_hook(&rec(
            r#"1795512452 tab-agy-real {"conversationId":"6f4ac1c4-afd5-4faf-8270-39b2c5a3b7b4","hookEventName":"Stop","terminationReason":"NO_TOOL_CALL","fullyIdle":true}"#,
        )) {
            t.apply(ev, 50);
        }
        assert_eq!(t.snap.turn.as_ref().map(|x| x.status), Some("completed"));
    }
}

/// 端到端：真 CLI + 假网关（scripts/e2e-model-routing/gateway.py），跑 Mesa 自己的 prepare / 旁路读取 / 回复，
/// 看快照里会话、回合、审批是否都对得上。临时 HOME（Windows 另设 USERPROFILE / CODEX_HOME）+ 测试配置根，
/// 不碰真实会话目录与 Mesa 配置。三平台同一份（2026-10-20 Windows 补齐：起 CLI 走 process::pty_command 认 .cmd shim、
/// 收尾按进程树杀）。先起假网关并生成计划（见 scripts/e2e-model-routing/README.md「聊天层结构化旁路」），再：
/// `MESA_E2E_REAL_CLI=1 E2E_PLANS=/tmp/e2e-plans.json E2E_AGENT=qwen cargo test --lib e2e_channel -- --ignored --nocapture`
#[cfg(test)]
mod e2e {
    use super::*;
    use portable_pty::{native_pty_system, PtySize};

    const COPY: &[&str] = &[
        ".claude/settings.json", ".claude.json", ".codex/config.toml", ".grok/config.toml",
        ".qwen/settings.json", ".kimi-code/config.toml", ".config/opencode/opencode.json",
        ".gemini/settings.json", ".gemini/antigravity-cli/settings.json",
        ".codebuddy/settings.json",
    ];

    struct Run {
        done: bool,
        last: ChannelSnapshot,
        statuses: Vec<String>,
        approval: Option<ApprovalDto>,
        answered: Option<String>,
        cleared: Option<(Option<String>, Option<String>, Option<String>)>,
        /// E2E_ARG_PROMPT：启动参数里的首条消息是否原样进了会话
        arg_prompt_ok: Option<bool>,
        /// 快照里出现过的「正在跑的工具」（名字 + 参数，去重按先后）、思考摘要与最长实时思考原文
        activities: Vec<String>,
        thoughts: Vec<String>,
        thinking_live: Option<String>,
    }

    /// 拉起一次、发「跑命令」、按快照答审批，等这一轮走完；clear = 走完再发 /clear 看会话跟随
    #[allow(clippy::too_many_arguments)]
    fn run_once(
        agent: &str,
        bin: &Path,
        home: &Path,
        work: &Path,
        mut args: Vec<String>,
        env: &[(String, String)],
        env_remove: &[String],
        clear: bool,
        // 假网关见到历史里已有这条工具结果就直接回 done（接回那一轮不再跑命令）：只看回合走完
        need_probe: bool,
    ) -> Run {
        let cwd = work.to_string_lossy().into_owned();
        // E2E_NATIVE=1 且这家走 ACP（Kimi）：PTY 里起 stdio 桥（要先 cargo build --bin mesa_helper），聊天层直接说协议
        let native_claude = std::env::var("E2E_NATIVE").is_ok() && claude_native::supported(agent);
        let native_acp = std::env::var("E2E_NATIVE").is_ok() && (acp::supported(agent) || native_claude);
        let mut program = bin.to_path_buf();
        let (extra, prepared) = if native_claude {
            let (helper, bridge_args, env, p) = prepare_claude_native(agent, Some("e2e-tab"), &cwd, bin, &args, true)
                .expect("原生模式应当接上（找不到 mesa_helper 时先 cargo build --bin mesa_helper）");
            program = helper;
            args = bridge_args;
            (env, Some(p))
        } else if native_acp {
            let resume = args
                .iter()
                .position(|a| matches!(a.as_str(), "-S" | "--session" | "-r" | "--resume" | "--conversation"))
                .and_then(|i| args.get(i + 1).cloned());
            let (helper, bridge_args, env, p) =
                prepare_native(agent, Some("e2e-tab"), &cwd, bin, &args, resume.as_deref(), None, true)
                    .expect("原生模式应当接上（找不到 mesa_helper 时先 cargo build --bin mesa_helper）");
            program = helper;
            args = bridge_args;
            (env, Some(p))
        } else {
            prepare(agent, Some("e2e-tab"), &cwd, bin, &mut args, env, env_remove)
        };
        let prepared = prepared.expect("这家应当接上旁路");
        // E2E_ARG_PROMPT=1：首条消息照 Mesa 快速开聊的做法放进启动参数（位置参数，必须最后），
        // 带换行、引号、|、%变量%、^——Windows 经 .cmd 包装时这些会被 cmd 拆坏
        let arg_prompt = (std::env::var("E2E_ARG_PROMPT").is_ok()
            && matches!(agent, "claude-code" | "codebuddy"))
        .then(|| "TRIGGER_TOOL 跑一下\n第二行 \"a|b\" 100%PATH% x^2".to_string());
        if let Some(p) = &arg_prompt {
            args.push(p.clone());
        }
        println!("{agent}: 旁路 {}，参数 {:?}", prepared.kind, args);
        let pair = native_pty_system()
            .openpty(PtySize { rows: 40, cols: 120, pixel_width: 0, pixel_height: 0 })
            .unwrap();
        let mut cmd = crate::process::pty_command(&program, &args);
        cmd.cwd(work);
        for (k, _) in std::env::vars() {
            if k.starts_with("CLAUDE_CODE_") || k.starts_with("ANTHROPIC_") || k == "CLAUDECODE"
                || k.to_lowercase().ends_with("_proxy")
            {
                cmd.env_remove(k);
            }
        }
        for k in env_remove {
            cmd.env_remove(k);
        }
        cmd.env("HOME", home);
        cmd.env("NO_PROXY", "127.0.0.1");
        cmd.env("TERM", "xterm-256color");
        cmd.env("GEMINI_CLI_TRUST_WORKSPACE", "true");
        for (k, v) in env.iter().chain(extra.iter()) {
            cmd.env(k, v);
        }
        let mut child = pair.slave.spawn_command(cmd).unwrap();
        #[cfg(windows)]
        let child_pid = child.process_id();
        let mut reader = pair.master.try_clone_reader().unwrap();
        let writer = Arc::new(Mutex::new(pair.master.take_writer().unwrap()));
        let screen = Arc::new(Mutex::new(String::new()));
        let last_out = Arc::new(Mutex::new(Instant::now()));
        // E2E_RAW=<文件>：终端原始输出按时间逐块记下（{"t":毫秒,"d":原文}，审批答完之后另记一行 {"t","mark"}），
        // 用终端模拟器回放就能看到「聊天层答过以后终端里还挂着什么」
        let raw_log: Option<Arc<Mutex<std::fs::File>>> = std::env::var("E2E_RAW")
            .ok()
            .and_then(|p| std::fs::File::create(p).ok())
            .map(|f| Arc::new(Mutex::new(f)));
        let t0 = Instant::now();
        // 程序状态旁路（OSC 7501）：照 pty.rs 读线程答探询、把报告交给旁路
        let program_status = prepared.program_status();
        {
            let (screen, writer, raw_log, last_out) = (screen.clone(), writer.clone(), raw_log.clone(), last_out.clone());
            std::thread::spawn(move || {
                let mut queries = crate::term_query::QueryScanner::new(program_status);
                let mut reports = crate::program_status::ReportScanner::default();
                let mut buf = [0u8; 8192];
                while let Ok(n) = reader.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    *last_out.lock().unwrap() = Instant::now();
                    let chunk = String::from_utf8_lossy(&buf[..n]).into_owned();
                    if let Some(f) = &raw_log {
                        let line = json!({ "t": t0.elapsed().as_millis() as u64, "d": chunk }).to_string();
                        let _ = writeln!(f.lock().unwrap(), "{line}");
                    }
                    if program_status {
                        for r in reports.feed(&buf[..n]) {
                            println!("  [7501] {:?} {:?} {:?}", r.state, r.kind, r.msg);
                            program_status_report("e2e-pty", &r);
                        }
                    }
                    // 终端查询照 Mesa 的口径应答（src/terminal-protocols.ts 的子集；程序状态探询走 term_query）
                    let mut w = writer.lock().unwrap();
                    if program_status {
                        for reply in queries.feed(&buf[..n]) {
                            if reply.starts_with(b"\x1b]7501") {
                                let _ = w.write_all(&reply);
                            }
                        }
                    }
                    if chunk.contains("\x1b[c") || chunk.contains("\x1b[0c") {
                        let _ = w.write_all(b"\x1b[?1;2c");
                    }
                    if chunk.contains("\x1b[6n") {
                        let _ = w.write_all(b"\x1b[1;1R");
                    }
                    for q in ["\x1b]10;?", "\x1b]11;?"] {
                        if chunk.contains(q) {
                            let _ = w.write_all(format!("{}rgb:2828/2c2c/3434\x1b\\", &q[..5]).as_bytes());
                        }
                    }
                    drop(w);
                    let mut s = screen.lock().unwrap();
                    s.push_str(&chunk);
                    let len = s.len();
                    if len > 200_000 {
                        let cut = (len - 100_000..len).find(|i| s.is_char_boundary(*i)).unwrap();
                        s.drain(..cut);
                    }
                }
            });
        }
        let snaps: Arc<Mutex<Vec<ChannelSnapshot>>> = Arc::default();
        // Windows 上 crate::dirs::home_dir 只认 MESA_SANDBOX_HOME，不认 HOME / USERPROFILE：
        // 在子进程起完后再切换，避免影响前面的 resolve_binary / cli_version，并让 acp / claude_native 的 find_transcript 命中临时 HOME
        #[cfg(windows)]
        struct SandboxGuard(Option<std::ffi::OsString>);
        #[cfg(windows)]
        impl Drop for SandboxGuard {
            fn drop(&mut self) {
                match &self.0 {
                    Some(v) => std::env::set_var("MESA_SANDBOX_HOME", v),
                    None => std::env::remove_var("MESA_SANDBOX_HOME"),
                }
            }
        }
        #[cfg(windows)]
        let _sandbox = {
            let prev = std::env::var_os("MESA_SANDBOX_HOME");
            std::env::set_var("MESA_SANDBOX_HOME", home);
            SandboxGuard(prev)
        };
        {
            let snaps = snaps.clone();
            start_with_sink("e2e-pty", prepared, Arc::new(move |_tab, s| {
                if let Some(s) = s {
                    snaps.lock().unwrap().push(s);
                }
            }));
        }
        let send = |bytes: &[u8]| {
            let mut w = writer.lock().unwrap();
            let _ = w.write_all(bytes);
            let _ = w.flush();
        };
        // 等 CLI 画完再动手：至少 min，之后要有输出且安静 1.5 秒，最多 max。固定等 9 秒在 CI 的慢机器上会把字打进
        // 还没准备好的输入框（2026-10-25：Windows Codex、macOS Grok 同版本时过时不过）；一直在转圈的家到 max 照旧往下走
        let settle = |min: u64, max: u64| {
            let t = Instant::now();
            std::thread::sleep(Duration::from_secs(min));
            while t.elapsed() < Duration::from_secs(max) {
                let quiet = last_out.lock().unwrap().elapsed() >= Duration::from_millis(1500);
                if quiet && !screen.lock().unwrap().is_empty() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(200));
            }
        };
        settle(9, 45);
        for _ in 0..4 {
            let text = screen.lock().unwrap().clone();
            if text.contains("Make auto mode") {
                send(b"\x1b");
            } else if text.contains("Yes, I accept") {
                send(b"\x1b[B");
                std::thread::sleep(Duration::from_millis(300));
                send(b"\r");
            } else if text.contains("Trust this folder") || text.contains("Do you trust") || text.contains("Trust folder only") {
                send(b"\r");
            } else {
                break;
            }
            screen.lock().unwrap().clear();
            settle(2, 20);
        }
        // E2E_DELETE_SETTINGS=1：模拟网关连接的 --settings 覆盖文件被 60 秒清理删掉，看 hooks 还到不到
        if std::env::var("E2E_DELETE_SETTINGS").is_ok() {
            if let Some(i) = args.iter().position(|a| a == "--settings") {
                let p = Path::new(&args[i + 1]);
                if p.is_file() {
                    println!("{agent}: 删掉 --settings 文件 {}", p.display());
                    let _ = std::fs::remove_file(p);
                }
            }
        }
        let probe = work.join("mesa_probe.txt");
        let _ = std::fs::remove_file(&probe);
        // E2E_BEFORE="/model e2e-default --reasoning high"：发话前先打几条斜杠命令（| 分隔），核对会话内切换后请求带的模型 / 思考档
        for cmd in std::env::var("E2E_BEFORE").unwrap_or_default().split('|').filter(|c| !c.trim().is_empty()) {
            send(cmd.as_bytes());
            std::thread::sleep(Duration::from_millis(400));
            send(b"\r");
            std::thread::sleep(Duration::from_millis(1500));
        }
        let default_prompt = if agent == "codex" {
            "TRIGGER_TOOL TRIGGER_ESC 跑一下"
        } else {
            "TRIGGER_TOOL 跑一下"
        };
        let prompt_text = std::env::var("E2E_PROMPT").unwrap_or_else(|_| default_prompt.to_string());
        let deny_approval = std::env::var("E2E_DENY").is_ok();
        // 只有发的是 TRIGGER_TOOL 且未刻意拒批时，才要求探针文件落盘（TRIGGER_ASK / TRIGGER_PLAN / 纯思考流不建探针文件）
        let need_probe = need_probe && !deny_approval && (arg_prompt.is_some() || prompt_text.contains("TRIGGER_TOOL"));
        // E2E_NATIVE=1（Codex，docs/design-chat-native-mode.md）：这句经通道发（turn/start）、停止经通道停（turn/interrupt），
        // 一个键都不往终端里敲；终端里的远程 TUI 照样画这一轮
        let native = std::env::var("E2E_NATIVE").is_ok() && (matches!(agent, "codex" | "qwen" | "opencode") || native_acp);
        // 认出对话之前（OpenCode 第一句才建会话）经通道发不了：照前端口径退回打字
        let mut native_sent = false;
        if native && arg_prompt.is_none() {
            let prompt = prompt_text.clone();
            let wait = Instant::now();
            // Claude 原生模式的会话 id 在第一句之后才报：连上就能发
            let ready = |s: ChannelSnapshot| s.session_id.is_some() || (s.kind == "claude-native" && s.connection == Some("connected"));
            while !chat_channel_snapshot("e2e-tab".into()).is_some_and(ready)
                && wait.elapsed() < Duration::from_secs(20)
            {
                std::thread::sleep(Duration::from_millis(200));
            }
            match send_impl("e2e-tab", &prompt) {
                Ok(()) => {
                    native_sent = true;
                    println!("{agent}: 经通道发出（{} 毫秒认出线程）", wait.elapsed().as_millis());
                }
                Err(e) if native_acp || agent == "codex" => panic!("经通道发起这一轮：{e}"),
                Err(e) => println!("{agent}: 还不能经通道发（{e}），这句照旧打进终端"),
            }
        }
        if !native_sent && arg_prompt.is_none() {
            // E2E_PROMPT：换触发词（如 Codex 去掉 TRIGGER_ESC = 沙箱里直接跑、不走审批）
            let prompt = prompt_text.clone();
            // 输入框画出来了也可能还没接字（2026-10-25/26 Windows Codex 经 --remote 起，屏上停在空输入框、字被吞）：
            // 打完看回显里有没有触发词，4 秒没出现就隔一会再打，最多三次
            let marker = prompt.split_whitespace().next().unwrap_or("").to_string();
            for attempt in 0..3 {
                screen.lock().unwrap().clear();
                send(prompt.as_bytes());
                let typed_at = Instant::now();
                let echoed = loop {
                    let shown = crate::updater::strip_ansi_keep_cr(&screen.lock().unwrap());
                    if marker.is_empty() || shown.contains(&marker) {
                        break true;
                    }
                    if typed_at.elapsed() >= Duration::from_secs(4) {
                        break false;
                    }
                    std::thread::sleep(Duration::from_millis(200));
                };
                if echoed {
                    break;
                }
                println!("{agent}: 第 {} 次打字没回显，等输入框就绪再打", attempt + 1);
                settle(2, 10);
            }
            // E2E_SUBMIT_GAP_MS：正文与回车的间隔，照聊天层发送（pty_input 的提交间隔）复现「字留在输入框」
            let gap = std::env::var("E2E_SUBMIT_GAP_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(400);
            std::thread::sleep(Duration::from_millis(gap));
            send(b"\r");
        }
        let started = Instant::now();
        let mut answered = None;
        let mut approval = None;
        let mut done = false;
        // E2E_INTERRUPT_MS：发出后过这么久按 Esc（同聊天层的停止按钮），再过 1.5 秒照前端口径收回合（chat_channel_settle_interrupted）。
        // 配 E2E_PROMPT="TRIGGER_THINK TRIGGER_SLOW 讲一段" 与假网关 E2E_THINK_FILE + E2E_THINK_DELAY：还没出字就打断，Claude 不发 Stop
        let interrupt_ms: Option<u64> = std::env::var("E2E_INTERRUPT_MS").ok().and_then(|v| v.parse().ok());
        let mut esc_at: Option<Instant> = None;
        let mut interrupt_settled = false;
        // E2E_STEER_MS（配 E2E_NATIVE）：发出后过这么久经通道再说一句（回合还在跑 → turn/steer 插进这一轮）
        let steer_ms: Option<u64> = std::env::var("E2E_STEER_MS").ok().and_then(|v| v.parse().ok());
        let mut steered = false;
        while started.elapsed() < Duration::from_secs(60) {
            std::thread::sleep(Duration::from_millis(300));
            if let (Some(ms), None) = (interrupt_ms, esc_at) {
                if started.elapsed() >= Duration::from_millis(ms) {
                    if agent == "opencode" || native {
                        let snap = chat_channel_snapshot("e2e-tab".into()).unwrap_or_default();
                        if let (Some(sid), Some(turn)) = (&snap.session_id, &snap.turn) {
                            if is_open(&snap.turn) {
                                assert!(tauri::async_runtime::block_on(interrupt_impl("e2e-tab", sid, turn.seq + 1)).is_err(), "过期回合不能停止当前任务");
                                tauri::async_runtime::block_on(interrupt_impl("e2e-tab", sid, turn.seq)).expect("官方停止接口");
                                esc_at = Some(Instant::now());
                                interrupt_settled = true;
                                println!("{agent}: 官方接口已确认停止");
                            }
                        }
                    } else {
                        send(b"\x1b");
                        esc_at = Some(Instant::now());
                        println!("{agent}: 按了 Esc");
                    }
                }
            }
            if let (Some(ms), false, true) = (steer_ms, steered, native) {
                if started.elapsed() >= Duration::from_millis(ms) {
                    let r = send_impl("e2e-tab", "STEER_MARK 补一句");
                    println!("{agent}: 回合中经通道插话 → {r:?}");
                    steered = true;
                }
            }
            if let Some(at) = esc_at.filter(|_| !interrupt_settled) {
                if at.elapsed() >= Duration::from_millis(1500) {
                    let before = snaps.lock().unwrap().last().cloned().unwrap_or_default();
                    let status = before.turn.as_ref().map(|t| t.status.clone()).unwrap_or_default();
                    let r = chat_channel_settle_interrupted("e2e-tab".into());
                    println!("{agent}: Esc 1.5 秒后回合状态 {status}，chat_channel_settle_interrupted → {r}");
                    interrupt_settled = true;
                }
            }
            let last = snaps.lock().unwrap().last().cloned();
            let Some(last) = last else { continue };
            if let (Some(a), None) = (&last.approval, &answered) {
                approval = Some(a.clone());
                if a.replyable {
                    // E2E_REPLY_DELAY_MS：像人一样看一会儿卡片再点（终端菜单此时已画出）
                    if let Some(ms) = std::env::var("E2E_REPLY_DELAY_MS").ok().and_then(|v| v.parse().ok()) {
                        std::thread::sleep(Duration::from_millis(ms));
                    }
                    let id = a.request_id.clone().unwrap();
                    // 原生模式 Claude 的提问表单：每题选第二项（假网关的颜色题即「绿」）
                    let answers = a.questions.as_ref().and_then(Value::as_array).map(|qs| {
                        let mut m = serde_json::Map::new();
                        for q in qs {
                            if let (Some(t), Some(o)) = (
                                q.get("question").and_then(Value::as_str),
                                q.pointer("/options/1/label").and_then(Value::as_str),
                            ) {
                                m.insert(t.to_string(), json!(o));
                            }
                        }
                        Value::Object(m)
                    });
                    let decision = if deny_approval { "deny" } else { "allow" };
                    let r = tauri::async_runtime::block_on(reply_impl("e2e-tab", &id, decision, answers.as_ref(), None));
                    answered = Some(format!("聊天层回复({decision})（{r:?}）"));
                    if let Some(f) = &raw_log {
                        let line = json!({ "t": t0.elapsed().as_millis() as u64, "mark": "answered" }).to_string();
                        let _ = writeln!(f.lock().unwrap(), "{line}");
                    }
                } else if started.elapsed() > Duration::from_secs(3) {
                    // E2E_ANSWER=esc：不答，在终端按 Esc 取消（Claude 提问表单 / 审批菜单被拒时不发 Stop，看会话文件收尾能不能收掉回合）
                    if std::env::var("E2E_ANSWER").as_deref() == Ok("esc") {
                        send(b"\x1b");
                        answered = Some("终端菜单 Esc".into());
                    } else {
                        send(b"\r");
                        answered = Some("终端菜单回车".into());
                    }
                }
            }
            // 同前端读会话文件时顺带问的那一下（chat_channel_settle_from_transcript）
            if answered.as_deref() == Some("终端菜单 Esc") && settle_from_transcript("e2e-tab", None) {
                println!("{agent}: 会话文件收尾收掉了回合");
            }
            let ran = last.turn.as_ref().is_some_and(|t| t.status == "completed" || t.status == "cancelled");
            // 新进程的状态机从第 0 轮起算：走完一轮就是发的这句（回放的旧轮不算回合）
            // 按 Esc 不答的那一轮不会跑命令，没有探针文件
            let esc = answered.as_deref() == Some("终端菜单 Esc") || interrupt_settled;
            if ran && (!need_probe || esc || probe.exists()) {
                done = true;
                break;
            }
        }
        if native {
            let shown = crate::updater::strip_ansi_keep_cr(&screen.lock().unwrap());
            println!("{agent}: 终端画出了通道发的这一轮：{}", shown.contains("TRIGGER"));
        }
        let mut cleared = None;
        if done && clear {
            let before = snaps.lock().unwrap().last().cloned().unwrap_or_default();
            send(b"/clear");
            std::thread::sleep(Duration::from_millis(400));
            send(b"\r");
            let t0 = Instant::now();
            while t0.elapsed() < Duration::from_secs(15) {
                std::thread::sleep(Duration::from_millis(300));
                let last = snaps.lock().unwrap().last().cloned().unwrap_or_default();
                if last.session_seq > before.session_seq {
                    cleared = Some((before.transcript_path.clone(), last.transcript_path.clone(), last.session_source.clone()));
                    break;
                }
            }
        }
        std::thread::sleep(Duration::from_millis(500));
        let all = snaps.lock().unwrap().clone();
        // 旁路报会话的先后（分叉核对：新会话认出来之前有没有先报原会话、换会话来源是什么）
        let mut sessions_seen: Vec<(Option<String>, Option<String>, u32)> = Vec::new();
        for s in &all {
            let k = (s.session_id.clone(), s.session_source.clone(), s.session_seq);
            if sessions_seen.last() != Some(&k) {
                sessions_seen.push(k);
            }
        }
        println!("{agent}: 旁路报的会话先后 {sessions_seen:?}");
        let mut statuses: Vec<String> = Vec::new();
        for s in &all {
            let x = s.turn.as_ref().map(|t| t.status.to_string()).unwrap_or("-".into());
            if statuses.last() != Some(&x) {
                statuses.push(x);
            }
        }
        if !done {
            let text = screen.lock().unwrap().clone();
            let tail: String = text.chars().rev().take(1500).collect::<Vec<_>>().into_iter().rev().collect();
            println!("{agent}: 屏幕尾部\n{}", tail.replace('\x1b', "␛"));
        }
        // 会话文件里的旁证：首条消息是否原样到达（E2E_ARG_PROMPT）、Claude 记下的 hook 耗时与整轮用时
        let mut arg_prompt_ok = None;
        let transcript = all
            .iter()
            .find_map(|s| s.transcript_path.clone())
            .and_then(|p| std::fs::read_to_string(p).ok())
            .unwrap_or_default();
        for line in transcript.lines() {
            let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
            match v.get("subtype").and_then(|x| x.as_str()) {
                Some("stop_hook_summary") => println!("{agent}: Stop hook {}", v["hookInfos"]),
                Some("turn_duration") => println!("{agent}: 整轮用时 {} ms", v["durationMs"]),
                _ => {}
            }
            if let (Some(p), None) = (&arg_prompt, arg_prompt_ok) {
                if v.get("type").and_then(|x| x.as_str()) == Some("user")
                    || v.get("role").and_then(|x| x.as_str()) == Some("user")
                {
                    // Claude 是字符串，CodeBuddy 是文本块数组
                    let content = v.pointer("/message/content").or_else(|| v.get("content"));
                    let text = match content {
                        Some(Value::String(s)) => Some(s.clone()),
                        Some(Value::Array(a)) => Some(
                            a.iter()
                                .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
                                .collect::<Vec<_>>()
                                .join(""),
                        ),
                        _ => None,
                    };
                    if let Some(text) = text.filter(|t| t.contains("TRIGGER_TOOL")) {
                        arg_prompt_ok = Some(text.contains(p.as_str()));
                        if !text.contains(p.as_str()) {
                            println!("{agent}: 首条消息到达时变成了 {text:?}");
                        }
                    }
                }
            }
        }
        close_for_pty("e2e-pty");
        // Windows 上 PTY 子进程常是 cmd / node 包装，只杀顶层会把真 CLI 留下
        #[cfg(windows)]
        if let Some(pid) = child_pid {
            crate::pty::kill_process_tree(pid);
        }
        let _ = child.kill();
        let _ = child.wait();
        let mut activities: Vec<String> = Vec::new();
        let mut thoughts: Vec<String> = Vec::new();
        for s in &all {
            if let Some(a) = &s.activity {
                let line = format!("{} {}", a.name, a.input);
                if !activities.contains(&line) {
                    activities.push(line);
                }
            }
            if let Some(t) = s.thinking.as_ref().filter(|t| !t.is_empty()) {
                if !thoughts.contains(t) {
                    thoughts.push(t.clone());
                }
            }
        }
        // 原生模式的思考原文（聊天层照终端模式的思考框显示）：取最长的那一截
        let thinking_live = all.iter().filter_map(|s| s.thinking_live.clone()).max_by_key(|t| t.len());
        if let Some(live) = &thinking_live {
            println!("{agent}: 思考原文 {live:?}");
        }
        Run {
            done,
            last: all.last().cloned().unwrap_or_default(),
            statuses,
            approval,
            answered,
            cleared,
            arg_prompt_ok,
            activities,
            thoughts,
            thinking_live,
        }
    }

    fn report(agent: &str, label: &str, r: &Run) {
        println!("{agent}{label}: 会话 {:?} 文件 {:?}", r.last.session_id, r.last.transcript_path);
        println!("{agent}{label}: 回合状态变化 {:?}", r.statuses);
        println!("{agent}{label}: 审批 {:?}", r.approval.as_ref().map(|a| (a.kind, a.command.clone(), a.replyable)));
        if let Some(a) = r.approval.as_ref().filter(|a| a.plan.is_some() || a.questions.is_some()) {
            println!("{agent}{label}: 审批卡带方案 {} 字、带提问 {}", a.plan.as_deref().map_or(0, |p| p.chars().count()), a.questions.is_some());
        }
        if let Some(plan) = r.approval.as_ref().and_then(|a| a.plan.as_ref()) {
            println!("{agent}{label}: 审批带方案 {plan:?}");
        }
        println!("{agent}{label}: 答法 {:?}；实时文字 {:?}", r.answered, r.last.live_text);
        if r.cleared.is_some() {
            println!("{agent}{label}: /clear 之后 {:?}", r.cleared);
        }
        if r.arg_prompt_ok.is_some() {
            println!("{agent}{label}: 启动参数里的首条消息原样到达 {:?}", r.arg_prompt_ok);
        }
        println!("{agent}{label}: 正在跑的工具 {:?}", r.activities);
        println!("{agent}{label}: 思考摘要 {:?}", r.thoughts);
    }

    /// 旁路没报会话文件时，在临时 HOME 里找这段对话：OpenCode 是库路径 + `#` + 会话 id，agy 在 brain/<id>/.system_generated/logs/，其余按 `<会话 id>.jsonl`
    fn temp_home_transcript(agent: &str, home: &Path, session_id: Option<&str>) -> Option<String> {
        if agent == "agy" {
            let brain = home.join(".gemini").join("antigravity-cli").join("brain");
            let pick_logs = |dir: &Path| -> Option<PathBuf> {
                let logs = dir.join(".system_generated").join("logs");
                let full = logs.join("transcript_full.jsonl");
                if full.is_file() {
                    return Some(full);
                }
                let compact = logs.join("transcript.jsonl");
                compact.is_file().then_some(compact)
            };
            if let Some(sid) = session_id {
                if let Some(p) = pick_logs(&brain.join(sid)) {
                    return Some(p.to_string_lossy().into_owned());
                }
            }
            let entries = std::fs::read_dir(&brain).ok()?;
            return entries
                .flatten()
                .filter_map(|e| pick_logs(&e.path()))
                .max_by_key(|p| std::fs::metadata(p).and_then(|m| m.modified()).ok())
                .map(|p| p.to_string_lossy().into_owned());
        }
        let sid = session_id?;
        let mut stack = vec![(home.to_path_buf(), 0)];
        while let Some((dir, depth)) = stack.pop() {
            let Ok(entries) = std::fs::read_dir(&dir) else { continue };
            for e in entries.flatten() {
                let p = e.path();
                if p.is_dir() {
                    if depth < 8 {
                        stack.push((p, depth + 1));
                    }
                    continue;
                }
                let name = e.file_name().to_string_lossy().into_owned();
                if agent == "opencode" && name == "opencode.db" {
                    return Some(format!("{}#{sid}", p.display()));
                }
                if agent != "opencode" && name == format!("{sid}.jsonl") {
                    return Some(p.to_string_lossy().into_owned());
                }
            }
        }
        None
    }

    /// 程序状态旁路的三家（Grok / Kimi / agy）在 Windows 上不接旁路、金丝雀只抓屏：抓屏留下的临时 HOME 里
    /// 只有这一段对话，按 Mesa 的会话根目录布局取这家最新的会话本体（不认会话 id）
    fn kept_home_transcript(agent: &str, home: &Path) -> Option<String> {
        fn newest(dir: &Path, depth: usize, want: &dyn Fn(&Path) -> bool) -> Option<PathBuf> {
            let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
            let mut stack = vec![(dir.to_path_buf(), 0)];
            while let Some((d, n)) = stack.pop() {
                let Ok(entries) = std::fs::read_dir(&d) else { continue };
                for e in entries.flatten() {
                    let p = e.path();
                    if p.is_dir() {
                        if n < depth {
                            stack.push((p, n + 1));
                        }
                    } else if want(&p) {
                        let Ok(t) = std::fs::metadata(&p).and_then(|m| m.modified()) else { continue };
                        if best.as_ref().map_or(true, |(bt, _)| t > *bt) {
                            best = Some((t, p));
                        }
                    }
                }
            }
            best.map(|(_, p)| p)
        }
        let roots = crate::sessions::SessionRoots::at(home);
        let named = |name: &'static str| move |p: &Path| p.file_name().is_some_and(|n| n == name);
        let found = match agent {
            "agy" => return temp_home_transcript(agent, home, None),
            // sessions/<encoded-cwd>/<session-id>/updates.jsonl
            "grok" => newest(&roots.grok.join("sessions"), 3, &named("updates.jsonl")),
            // 新版 kimi-code：sessions/…/<sessionDir>/agents/main/wire.jsonl（agents/agent-* 是子 agent）
            "kimi" => newest(&roots.kimi_code.join("sessions"), 6, &|p: &Path| {
                p.file_name().is_some_and(|n| n == "wire.jsonl")
                    && p.parent().and_then(|d| d.file_name()).is_some_and(|n| n == "main")
            }),
            _ => None,
        };
        found.map(|p| p.to_string_lossy().into_owned())
    }

    #[test]
    fn kept_home_transcript_finds_grok_kimi_main_and_skips_subagents() {
        let home = std::env::temp_dir().join(format!("ccode-kept-{}", uuid::Uuid::new_v4()));
        let grok = home.join(".grok").join("sessions").join("C%3A%5Cwork").join("s1");
        std::fs::create_dir_all(&grok).unwrap();
        std::fs::write(grok.join("updates.jsonl"), "{}\n").unwrap();
        std::fs::write(grok.join("chat_history.jsonl"), "{}\n").unwrap();
        let kimi = home.join(".kimi-code").join("sessions").join("wd_work").join("session_1").join("agents");
        std::fs::create_dir_all(kimi.join("main")).unwrap();
        std::fs::create_dir_all(kimi.join("agent-x")).unwrap();
        std::fs::write(kimi.join("main").join("wire.jsonl"), "{}\n").unwrap();
        std::fs::write(kimi.join("agent-x").join("wire.jsonl"), "{}\n").unwrap();
        let g = kept_home_transcript("grok", &home).unwrap();
        assert!(g.ends_with("updates.jsonl"), "{g}");
        let k = kept_home_transcript("kimi", &home).unwrap();
        assert!(Path::new(&k).parent().unwrap().ends_with("main"), "{k}");
        assert_eq!(kept_home_transcript("gemini", &home), None);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// E2E_PARSE_HOME=<抓屏留下的临时 HOME>、E2E_AGENT、E2E_KEEP（CLI 金丝雀，Windows 上的 Grok / Kimi / agy）：
    /// 留下会话文件原件与 Mesa 解析器读出的对话，同 e2e_channel 的 E2E_KEEP 产物
    #[test]
    #[ignore]
    fn e2e_parse_kept_home() {
        let agent = std::env::var("E2E_AGENT").expect("E2E_AGENT");
        let home = PathBuf::from(std::env::var("E2E_PARSE_HOME").expect("E2E_PARSE_HOME"));
        let keep = PathBuf::from(std::env::var("E2E_KEEP").expect("E2E_KEEP"));
        std::fs::create_dir_all(&keep).unwrap();
        let path = kept_home_transcript(&agent, &home);
        println!("{agent}: 临时 HOME 里的会话文件 {path:?}");
        if let Some(p) = &path {
            let _ = std::fs::copy(p, keep.join("transcript.jsonl"));
        }
        let parsed = path
            .as_deref()
            .map(|p| crate::sessions::conversation_impl_raw(&agent, p))
            .unwrap_or_default();
        std::fs::write(keep.join("parsed.json"), serde_json::to_string_pretty(&parsed).unwrap()).unwrap();
    }

    /// E2E_CLEAR=1：走完再发 /clear 看会话跟随；E2E_RESUME=1：停掉后按 Mesa 的恢复参数接回这段对话再跑一轮
    #[test]
    #[ignore]
    fn e2e_channel() {
        let plans: Value = serde_json::from_str(
            &std::fs::read_to_string(std::env::var("E2E_PLANS").expect("E2E_PLANS")).unwrap(),
        )
        .unwrap();
        let agent = std::env::var("E2E_AGENT").expect("E2E_AGENT");
        let plan = &plans[&agent];
        let real_home = crate::dirs::home_dir().unwrap();
        let home = std::env::temp_dir().join(format!("mesa-e2e-{}", uuid::Uuid::new_v4().simple()));
        let work = home.join("work");
        std::fs::create_dir_all(&work).unwrap();
        // E2E_CLEAN_HOME=1（CLI 金丝雀，scripts/cli-canary）：不拷本机配置——用户的 MCP / 插件 / hooks 会改工具清单，
        // 快照要在 CI 和各台机器上可比；只预置「已走完首次引导」，免得停在选主题
        let clean = std::env::var("E2E_CLEAN_HOME").is_ok();
        for rel in COPY.iter().filter(|_| !clean) {
            let src = real_home.join(rel);
            if src.is_file() {
                let dst = home.join(rel);
                std::fs::create_dir_all(dst.parent().unwrap()).unwrap();
                std::fs::copy(&src, &dst).unwrap();
            }
        }
        let cj = home.join(".claude.json");
        if clean {
            std::fs::write(&cj, json!({ "hasCompletedOnboarding": true, "projects": {} }).to_string()).unwrap();
            // Windows 下面会设 CODEX_HOME，Codex 要求它已存在
            std::fs::create_dir_all(home.join(".codex")).unwrap();
        }
        if cj.is_file() {
            let mut d: Value = serde_json::from_str(&std::fs::read_to_string(&cj).unwrap()).unwrap();
            let real = crate::paths::strip_verbatim(std::fs::canonicalize(&work).unwrap());
            for p in [work.clone(), real] {
                let s = p.to_string_lossy().into_owned();
                // Windows 上 Claude 以正斜杠路径作项目键
                for key in [s.clone(), s.replace('\\', "/")] {
                    d["projects"][key.as_str()] = json!({ "hasTrustDialogAccepted": true });
                }
            }
            std::fs::write(&cj, d.to_string()).unwrap();
        }
        if agent == "agy" {
            let agy_root = home.join(".gemini").join("antigravity-cli");
            let cache_dir = agy_root.join("cache");
            std::fs::create_dir_all(&cache_dir).unwrap();
            std::fs::write(
                cache_dir.join("onboarding.json"),
                json!({
                    "onboardingComplete": true,
                    "consumerOnboardingComplete": true,
                    "enterpriseOnboardingComplete": false,
                })
                .to_string(),
            )
            .unwrap();
            let settings_path = agy_root.join("settings.json");
            let mut settings: Value = std::fs::read_to_string(&settings_path)
                .ok()
                .and_then(|t| serde_json::from_str::<Value>(&crate::mcp::strip_jsonc(&t)).ok())
                .unwrap_or_else(|| json!({}));
            let real = crate::paths::strip_verbatim(std::fs::canonicalize(&work).unwrap());
            let mut trusted: Vec<String> = Vec::new();
            for p in [work.clone(), real] {
                let s = p.to_string_lossy().into_owned();
                for key in [s.clone(), s.replace('\\', "/")] {
                    if !trusted.contains(&key) {
                        trusted.push(key);
                    }
                }
            }
            settings["trustedWorkspaces"] = json!(trusted);
            std::fs::write(&settings_path, serde_json::to_string_pretty(&settings).unwrap()).unwrap();
        }
        // 状态日志、旁路目录、hook 脚本都落进测试配置根（storage::config_root 的测试接缝，线程局部：
        // prepare 在本线程算好路径交给读取线程）
        let _config = crate::storage::TestConfigRoot::redirect_to(&home.join("mesa-config"));
        // 去掉 --settings 时，拷来的用户 settings.json 里的 env（自己配的网关地址与钥匙）会盖过进程环境变量，
        // 请求打到用户真实的服务上：只留假网关
        if std::env::var("E2E_DROP_SETTINGS").is_ok() {
            let us = home.join(".claude").join("settings.json");
            if let Ok(mut v) = std::fs::read_to_string(&us).map(|t| serde_json::from_str::<Value>(&t).unwrap_or(json!({}))) {
                if let Some(o) = v.as_object_mut() {
                    o.remove("env");
                }
                std::fs::write(&us, v.to_string()).unwrap();
            }
        }
        // unix 的 CLI 跟 HOME；Windows 的 Node / Bun 系跟 USERPROFILE，Codex（Rust）只认 CODEX_HOME
        std::env::set_var("HOME", &home);
        let strs = |v: &Value| -> Vec<String> {
            v.as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default()
        };
        let tier = std::env::var("E2E_TIER").unwrap_or_else(|_| "ask".into());
        let mut args = if plan["permission"][&tier].is_array() {
            strs(&plan["permission"][&tier])
        } else {
            strs(&plan["args"])
        };
        // E2E_DROP_SETTINGS=1：去掉网关连接的 --settings，模拟官方账号启动（没有覆盖文件，hooks 要另起一份）
        if std::env::var("E2E_DROP_SETTINGS").is_ok() {
            if let Some(i) = args.iter().position(|a| a == "--settings") {
                args.drain(i..(i + 2).min(args.len()));
            }
        }
        let mut env: Vec<(String, String)> = plan["env"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| (p[0].as_str().unwrap().to_string(), p[1].as_str().unwrap().to_string()))
            .collect();
        // 先出方案档另加的环境（OpenCode 2.x 的 default_agent 与权限都在内联配置里）
        if tier == "discuss" {
            for p in plan["discuss_env"].as_array().into_iter().flatten() {
                let (k, v) = (p[0].as_str().unwrap().to_string(), p[1].as_str().unwrap().to_string());
                env.retain(|(n, _)| *n != k);
                env.push((k, v));
            }
        }
        let home_s = home.to_string_lossy().into_owned();
        env.push(("HOME".into(), home_s.clone()));
        if cfg!(windows) {
            env.push(("USERPROFILE".into(), home_s.clone()));
            env.push(("CODEX_HOME".into(), home.join(".codex").to_string_lossy().into_owned()));
        }
        // 只打本机假网关：Codex 的 app-server 也从这份环境起，代理变量要一并绕开
        env.push(("NO_PROXY".into(), "127.0.0.1".into()));
        env.push(("no_proxy".into(), "127.0.0.1".into()));
        for k in ["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "all_proxy"] {
            std::env::remove_var(k);
        }
        // E2E_EXTRA_ENV="K=V;K=V"：金丝雀给个别家补的环境（如 Grok 出站指向不监听的代理，模拟连不上厂商云端）
        for pair in std::env::var("E2E_EXTRA_ENV").unwrap_or_default().split(';') {
            if let Some((k, v)) = pair.split_once('=') {
                env.push((k.to_string(), v.to_string()));
            }
        }
        let env_remove = strs(&plan["env_remove"]);
        let spec = crate::agent_specs::agent_spec(&agent).unwrap();
        let bin = crate::agents::resolve_binary(spec.binary).expect("装了这家 CLI");
        let clear = std::env::var("E2E_CLEAR").is_ok();
        let first = run_once(&agent, &bin, &home, &work, args.clone(), &env, &env_remove, clear, true);
        report(&agent, "", &first);
        let mut resumed = None;
        if first.done && std::env::var("E2E_RESUME").is_ok() {
            let sid = first.last.session_id.clone().expect("有会话 id 才能接回");
            let (prepend, resume) = crate::agents::resume_args(&agent, &sid);
            let mut again = Vec::new();
            if prepend {
                again.extend(resume.iter().cloned());
            }
            again.extend(args.iter().cloned());
            if !prepend {
                again.extend(resume.iter().cloned());
            }
            let r = run_once(&agent, &bin, &home, &work, again, &env, &env_remove, false, false);
            report(&agent, "（接回）", &r);
            resumed = Some((sid, r));
        }
        // E2E_FORK=1：停掉后按 Mesa 的原生分叉参数（agent_specs fork）分出一段新会话再跑一轮，
        // 看新会话 id 不同、带着原会话的全部记录（2026-10-31）
        let mut forked = None;
        if first.done && std::env::var("E2E_FORK").is_ok() {
            // 程序状态旁路（Grok）不报会话 id：临时 HOME 里只有这一段，扫出来
            let newest = |agent: &str, not: Option<&str>| {
                crate::sessions::scan_sessions()
                    .sessions
                    .into_iter()
                    .filter(|m| m.agent == agent && Some(m.session_id.as_str()) != not)
                    .max_by(|a, b| a.updated_at.cmp(&b.updated_at))
            };
            let sid = first
                .last
                .session_id
                .clone()
                .or_else(|| newest(&agent, None).map(|m| m.session_id))
                .expect("有会话 id 才能分叉");
            let (prepend, fork, id_ok) = crate::agents::fork_args(&agent, &sid).expect("这家有原生分叉");
            let mut again = Vec::new();
            if prepend {
                again.extend(fork.iter().cloned());
            }
            again.extend(args.iter().cloned());
            if !prepend {
                again.extend(fork.iter().cloned());
            }
            let new_id = id_ok.then(|| uuid::Uuid::new_v4().to_string());
            if let Some(id) = &new_id {
                again.push("--session-id".into());
                again.push(id.clone());
            }
            let r = run_once(&agent, &bin, &home, &work, again, &env, &env_remove, false, false);
            report(&agent, "（分叉）", &r);
            // 有的家旁路不报文件（Qwen / OpenCode）或不报会话（Grok）：按新会话 id 扫，没 id 取原会话以外最新的那段
            let meta = crate::sessions::scan_sessions().sessions.into_iter().find(|m| {
                m.agent == agent && r.last.session_id.as_deref() == Some(m.session_id.as_str())
            });
            let meta = meta.or_else(|| r.last.session_id.is_none().then(|| newest(&agent, Some(&sid))).flatten());
            let path = r.last.transcript_path.clone().or_else(|| meta.as_ref().map(|m| m.file_path.clone()));
            let got = r.last.session_id.clone().or_else(|| meta.as_ref().map(|m| m.session_id.clone()));
            let msgs = path.as_deref().map(|p| crate::sessions::conversation_impl_raw(&agent, p)).unwrap_or_default();
            let users = msgs.iter().filter(|m| m.role == "user").count();
            if let Some(p) = &path {
                let _ = std::fs::copy(p, std::env::temp_dir().join(format!("mesa-fork-{agent}.jsonl")));
            }
            println!("{agent}（分叉）: 新会话 {got:?}，记录里用户消息 {users} 条，文件 {path:?}");
            forked = Some((sid, new_id, users, got, r));
        }
        // E2E_KEEP=<目录>（CLI 金丝雀）：删临时 HOME 前留下会话文件原件、Mesa 解析器读出的对话、旁路走过的状态
        if let Ok(keep) = std::env::var("E2E_KEEP") {
            let keep = Path::new(&keep);
            std::fs::create_dir_all(keep).unwrap();
            // 程序状态旁路（Grok）不报会话文件：临时 HOME 里只有这一段对话，扫一遍取这家最新的那份
            let path = first.last.transcript_path.clone().or_else(|| {
                // Windows 上 crate::dirs::home_dir 不认 HOME / USERPROFILE，Mesa 的扫描看的是本机真实 HOME，
                // 会拿到用户自己最近的一段旧对话（2026-10-25 实测 Qwen / OpenCode）：直接在临时 HOME 里按会话 id 找
                if cfg!(windows) {
                    return temp_home_transcript(&agent, &home, first.last.session_id.as_deref());
                }
                crate::sessions::scan_sessions()
                    .sessions
                    .into_iter()
                    .filter(|m| m.agent == agent)
                    .max_by(|a, b| a.updated_at.cmp(&b.updated_at))
                    .map(|m| m.file_path)
            });
            if let Some(p) = &path {
                let _ = std::fs::copy(p, keep.join("transcript.jsonl"));
            }
            let parsed = path.as_deref().map(|p| crate::sessions::conversation_impl_raw(&agent, p)).unwrap_or_default();
            std::fs::write(keep.join("parsed.json"), serde_json::to_string_pretty(&parsed).unwrap()).unwrap();
            let a = first.approval.as_ref();
            let channel = json!({
                "kind": first.last.kind,
                "sessionId": first.last.session_id.is_some(),
                "transcript": path.is_some(),
                "done": first.done,
                "statuses": first.statuses,
                "approvalKind": a.map(|a| a.kind),
                "approvalTool": a.and_then(|a| a.tool_name.clone()),
                "approvalReplyable": a.map(|a| a.replyable),
                "approvalCommand": a.and_then(|a| a.command.clone()),
                "approvalPlanLen": a.and_then(|a| a.plan.as_deref()).map(|p| p.chars().count()),
                "approvalHasQuestions": a.is_some_and(|a| a.questions.is_some()),
                "thinkingLive": first.thinking_live,
                "answered": first.answered,
            });
            std::fs::write(keep.join("channel.json"), serde_json::to_string_pretty(&channel).unwrap()).unwrap();
        }
        let _ = std::fs::remove_dir_all(&home);
        // 程序状态旁路（OSC 7501）不带会话 id：会话仍按原来的认领找
        if first.last.kind != "program-status" {
            assert!(first.last.session_id.is_some(), "旁路认出会话");
        }
        assert!(first.done, "这一轮走完且命令确实跑了：{:?}", first.statuses);
        if std::env::var("E2E_ARG_PROMPT").is_ok() && matches!(agent.as_str(), "claude-code" | "codebuddy") {
            assert_eq!(first.arg_prompt_ok, Some(true), "启动参数里的首条消息原样到达");
        }
        if clear {
            let (a, b, src) = first.cleared.expect("/clear 后旁路报出新会话");
            assert_ne!(a, b);
            assert_eq!(src.as_deref(), Some("clear"));
        }
        if let Some((sid, r)) = resumed {
            assert!(r.done, "接回后这一轮也走完：{:?}", r.statuses);
            assert_eq!(r.last.session_id.as_deref(), Some(sid.as_str()), "接回的是同一段对话");
        }
        if let Some((sid, new_id, users, got, r)) = forked {
            assert!(r.done, "分叉后这一轮也走完：{:?}", r.statuses);
            let got = got.as_deref();
            assert!(got.is_some_and(|g| g != sid), "分叉是另一段会话：{got:?}");
            if let Some(id) = new_id {
                assert_eq!(got, Some(id.as_str()), "--session-id 定下的就是新会话");
            }
            // Codex（0.163）的分叉 rollout 不抄历史，只在 session_meta 记 forked_from_id 指回原会话（模型照样带着上下文，
            // 假网关见到历史里的工具结果直接回 done）；其余几家把历史抄进新会话文件
            if agent == "codex" {
                let head = std::fs::read_to_string(std::env::temp_dir().join("mesa-fork-codex.jsonl")).unwrap_or_default();
                assert!(head.lines().next().is_some_and(|l| l.contains(&format!("\"forked_from_id\":\"{sid}\""))), "分叉 rollout 指回原会话");
            } else {
                assert!(users >= 2, "新会话带着原会话的记录（用户消息 {users} 条）");
            }
        }
    }

    #[test]
    fn native_fallback_survives_disconnect_redacts_and_clears_on_turn_start() {
        let mut t = Tracker::new("tab-fb", "kimi", "acp");
        assert!(t.apply(
            ChannelEvent::NativeFallback {
                kind: "compat",
                reason: "失败 sk-live-secret-987654321".into(),
            },
            100,
        ));
        let fb = t.snap.fallback.as_ref().expect("fallback 已写入");
        assert_eq!(fb.kind, "compat");
        assert!(!fb.reason.contains("987654321"), "回落原因必须脱敏");
        // Disconnected 不能清掉 fallback，保证断线后前端仍能收到回落信号
        t.apply(ChannelEvent::Disconnected, 110);
        assert!(t.snap.fallback.is_some());
        let json = serde_json::to_value(outbound(&t.snap)).unwrap();
        assert_eq!(json["fallback"]["kind"], "compat");
        assert!(!json["fallback"]["reason"].as_str().unwrap().contains("987654321"));
        // 新的回合开始会清掉旧 fallback
        t.apply(ChannelEvent::TurnStart, 120);
        assert!(t.snap.fallback.is_none());
    }

    #[test]
    fn codex_boot_request_builds_start_and_resume_with_permission_tiers() {
        let base = CodexHeadlessBoot {
            cwd: "/proj".into(),
            model: Some("gpt-5.4".into()),
            effort: Some("high".into()),
            permission_tier: Some("auto".into()),
            resume_session_id: None,
        };
        let (method, params, purpose) = codex_boot_request(&base);
        assert_eq!(method, "thread/start");
        assert_eq!(purpose, "boot_start");
        assert_eq!(params["cwd"], "/proj");
        assert_eq!(params["model"], "gpt-5.4");
        assert_eq!(params["approvalPolicy"], "on-request");
        assert_eq!(params["approvalsReviewer"], "auto_review");
        assert_eq!(params["sandbox"], "workspace-write");
        assert_eq!(params["threadSource"], "user");

        // full 权限 + 恢复既有会话
        let resume = CodexHeadlessBoot {
            cwd: "/proj".into(),
            model: None,
            effort: None,
            permission_tier: Some("full".into()),
            resume_session_id: Some("thr-existing".into()),
        };
        let (method, params, purpose) = codex_boot_request(&resume);
        assert_eq!(method, "thread/resume");
        assert_eq!(purpose, "boot_resume");
        assert_eq!(params["threadId"], "thr-existing");
        assert_eq!(params["approvalPolicy"], "never");
        assert_eq!(params["approvalsReviewer"], "user");
        assert_eq!(params["sandbox"], "danger-full-access");
        assert!(params.get("model").is_none());
        assert!(params.get("threadSource").is_none());

        // discuss 权限（只读）
        let (_, params, _) = codex_boot_request(&CodexHeadlessBoot {
            cwd: "/proj".into(),
            permission_tier: Some("discuss".into()),
            ..Default::default()
        });
        assert_eq!(params["sandbox"], "read-only");
        assert_eq!(params["approvalPolicy"], "on-request");

        // 按本机设置（permission_tier = None）：仅保留默认 workspace-write，不覆写 approvalPolicy
        let (_, params, _) = codex_boot_request(&CodexHeadlessBoot {
            cwd: "/proj".into(),
            ..Default::default()
        });
        assert_eq!(params["sandbox"], "workspace-write");
        assert!(params.get("approvalPolicy").is_none());
        assert!(params.get("approvalsReviewer").is_none());
    }

    #[test]
    fn codex_permission_settings_maps_tiers_and_preserves_writable_roots() {
        let roots = vec!["/repo/papers".to_string()];
        let ask = codex_permission_settings("ask", &roots).unwrap();
        assert_eq!(ask["approvalPolicy"], "on-request");
        assert_eq!(ask["approvalsReviewer"], "user");
        assert_eq!(ask["sandboxPolicy"]["type"], "workspaceWrite");
        assert_eq!(ask["sandboxPolicy"]["writableRoots"][0], "/repo/papers");

        let auto = codex_permission_settings("auto", &[]).unwrap();
        assert_eq!(auto["approvalsReviewer"], "auto_review");
        assert_eq!(auto["sandboxPolicy"]["type"], "workspaceWrite");
        assert!(auto["sandboxPolicy"].get("writableRoots").is_none());

        let full = codex_permission_settings("full", &roots).unwrap();
        assert_eq!(full["approvalPolicy"], "never");
        assert_eq!(full["sandboxPolicy"]["type"], "dangerFullAccess");

        let discuss = codex_permission_settings("discuss", &roots).unwrap();
        assert_eq!(discuss["sandboxPolicy"]["type"], "readOnly");

        assert!(codex_permission_settings("unknown", &[]).is_err());
    }

    #[test]
    fn codex_collaboration_mode_maps_discuss_plan_and_writable_default() {
        let plan = codex_collaboration_mode(Some("discuss"), Some("gpt-5.4"), Some("high")).unwrap();
        assert_eq!(plan["mode"], "plan");
        assert_eq!(plan["settings"]["model"], "gpt-5.4");
        assert_eq!(plan["settings"]["reasoning_effort"], "high");
        assert!(plan["settings"]["developer_instructions"].is_null());

        let off = codex_collaboration_mode(Some("discuss"), Some("gpt-5.4"), Some("off")).unwrap();
        assert_eq!(off["settings"]["reasoning_effort"], "none");

        let def_eff = codex_collaboration_mode(Some("auto"), Some("gpt-5.4"), Some("default")).unwrap();
        assert_eq!(def_eff["mode"], "default");
        assert!(def_eff["settings"]["reasoning_effort"].is_null());

        assert_eq!(
            codex_collaboration_mode(Some("ask"), Some("gpt-5.4"), None).unwrap()["mode"],
            "default"
        );
        assert_eq!(
            codex_collaboration_mode(Some("full"), Some("gpt-5.4"), None).unwrap()["mode"],
            "default"
        );
        assert!(codex_collaboration_mode(None, Some("gpt-5.4"), Some("high")).is_none());
        assert!(codex_collaboration_mode(Some("discuss"), None, Some("high")).is_none());
        assert!(codex_collaboration_mode(Some("discuss"), Some("   "), Some("high")).is_none());

        assert!(codex_rejects_collaboration_mode("unknown field `collaborationMode`"));
        assert!(codex_rejects_collaboration_mode("Invalid params: experimental API disabled"));
        assert!(!codex_rejects_collaboration_mode("thread is busy"));
    }

    #[test]
    fn codex_request_user_input_maps_native_questions_and_formats_rpc_reply() {
        let mut st = CodexState::default();
        st.thread = Some("thr-1".into());
        let mut t = Tracker::new("t1", "codex", "codex");
        let req = json!({
            "id": 42,
            "method": "item/tool/requestUserInput",
            "params": {
                "threadId": "thr-1",
                "turnId": "turn-1",
                "itemId": "item-1",
                "isBlocking": true,
                "questions": [
                    {
                        "id": "lang_choice",
                        "header": "语言",
                        "question": "用哪种语言写脚本？Bearer sk-live-secret-123456",
                        "isOther": false,
                        "isSecret": false,
                        "options": [
                            { "label": "Python", "description": "跨平台脚本" },
                            { "label": "Node.js", "description": "直接复用前端环境" }
                        ]
                    },
                    {
                        "id": "api_token",
                        "header": "密钥",
                        "question": "可选 webhook token",
                        "isOther": true,
                        "isSecret": true,
                        "options": null
                    }
                ]
            }
        });
        for ev in map_codex(&req, &mut st).0 {
            t.apply(ev, 1);
        }
        assert_eq!(t.snap.turn.as_ref().unwrap().status, "awaiting_approval");
        let a = t.snap.approval.as_ref().unwrap();
        assert!(a.replyable, "带有效题目的 Codex requestUserInput 应为原生可回复提问卡");
        assert_eq!(a.request_id.as_deref(), Some("42"));
        assert_eq!(a.tool_name.as_deref(), Some("requestUserInput"));
        let qs = a.questions.as_ref().and_then(Value::as_array).expect("questions 应已写入快照");
        assert_eq!(qs.len(), 2);
        assert_eq!(qs[0]["id"], "lang_choice");
        assert_eq!(qs[0]["isOther"], false);
        assert_eq!(qs[1]["id"], "api_token");
        assert_eq!(qs[1]["isSecret"], true);
        assert_eq!(qs[1]["options"], json!([]));

        // 出站脱敏：题目正文中的敏感串被脱敏，同时保留 question.id 原值
        let out = outbound(&t.snap);
        let out_qs = out.approval.as_ref().unwrap().questions.as_ref().unwrap().as_array().unwrap();
        assert_eq!(out_qs[0]["id"], "lang_choice");
        assert!(!out_qs[0]["question"].as_str().unwrap().contains("sk-live-secret-123456"));

        let pending = st.pending.get("42").expect("pending 应登记该请求");
        // 按 id 映射答案
        let by_id = codex_request_user_input_result(
            pending,
            "allow",
            Some(&json!({ "lang_choice": "Python", "api_token": "tok_abc" })),
        );
        assert_eq!(
            by_id,
            json!({
                "answers": {
                    "lang_choice": { "answers": ["Python"] },
                    "api_token": { "answers": ["tok_abc"] }
                }
            })
        );
        // 兼容按题目文本作键回退，空答案忽略
        let by_question = codex_request_user_input_result(
            pending,
            "allow",
            Some(&json!({
                "用哪种语言写脚本？Bearer sk-live-secret-123456": "Node.js",
                "api_token": "   "
            })),
        );
        assert_eq!(
            by_question,
            json!({ "answers": { "lang_choice": { "answers": ["Node.js"] } } })
        );
        // 取消 / 跳过回空 answers
        assert_eq!(codex_request_user_input_result(pending, "deny", None), json!({ "answers": {} }));

        // 结案后 native_questions 应清掉
        for ev in map_codex(&json!({"method":"serverRequest/resolved","params":{"threadId":"thr-1","requestId":42}}), &mut st).0 {
            t.apply(ev, 2);
        }
        assert!(t.snap.approval.is_none());
        assert!(t.native_questions.is_empty());
    }

    #[test]
    fn codex_attach_args_handles_rollout_resume_and_zero_turn_fresh_attach() {
        let cfg = CodexLazyTuiConfig {
            binary: PathBuf::from("codex"),
            cwd: "/proj".into(),
            port: 43210,
            tui_base_args: vec![
                "-c".into(),
                "check_for_update_on_startup=false".into(),
                "-c".into(),
                "model_reasoning_effort=\"medium\"".into(),
                "-s".into(),
                "workspace-write".into(),
                "-a".into(),
                "on-request".into(),
                "-m".into(),
                "gpt-5.2".into(),
            ],
            env: vec![],
            env_remove: vec![],
        };

        // 1) 已有 rollout：走 resume <tid> --remote，剔除权限/沙箱与旧模型，并按最新热切思考档对齐 TUI 底栏
        let resumed = codex_attach_args(&cfg, Some("thr-1"), true, Some("gpt-5.4"), Some("high"), Some("full"));
        assert_eq!(
            resumed,
            vec![
                "resume",
                "thr-1",
                "--remote",
                "ws://127.0.0.1:43210",
                "--remote-auth-token-env",
                "CCODE_CODEX_TOKEN",
                "-c",
                "check_for_update_on_startup=false",
                "-c",
                "model_reasoning_effort=\"high\"",
            ]
        );

        // 2) 0 轮空白线程（has_rollout = false）：不带 resume，按热切后的模型 / 权限 / 思考档启动 TUI
        let fresh = codex_attach_args(&cfg, Some("thr-0"), false, Some("gpt-5.4"), Some("off"), Some("auto"));
        assert_eq!(
            fresh,
            vec![
                "--remote",
                "ws://127.0.0.1:43210",
                "--remote-auth-token-env",
                "CCODE_CODEX_TOKEN",
                "-c",
                "check_for_update_on_startup=false",
                "-m",
                "gpt-5.4",
                "-s",
                "workspace-write",
                "--approve-for-me",
                "-c",
                "model_reasoning_effort=\"none\"",
            ]
        );

        // 3) 思考档切回 default 时清掉旧 model_reasoning_effort，不再注入覆写
        let cleared = codex_attach_args(&cfg, Some("thr-1"), true, None, Some("default"), None);
        assert!(!cleared.iter().any(|a| a.contains("model_reasoning_effort")));
    }

    #[test]
    fn map_codex_headless_boot_takeover_and_fallback() {
        // 1) 无头新开：initialize 回包发出 thread/start；并发早到的 thread/started 不得冲掉 boot_start
        let mut st = CodexState {
            boot: Some(CodexHeadlessBoot {
                cwd: "/proj".into(),
                model: Some("gpt-5.4".into()),
                effort: Some("high".into()),
                permission_tier: Some("ask".into()),
                resume_session_id: None,
            }),
            ..Default::default()
        };
        let init_req = st.call("initialize", json!({}), "initialize");
        let init_id = init_req["id"].as_i64().unwrap();
        let (evs, send) = map_codex(&json!({ "id": init_id, "result": {} }), &mut st);
        assert!(evs.is_empty());
        assert_eq!(send.len(), 1);
        assert_eq!(send[0]["method"], "thread/start");
        assert!(st.boot_pending);
        let boot_id = send[0]["id"].as_i64().unwrap();

        // 早到的 thread/started 通知在 boot_pending 期间必须忽略，不得清空 calls
        let (early_evs, early_send) = map_codex(
            &json!({ "method": "thread/started", "params": { "thread": { "id": "thr-new", "threadSource": "user" } } }),
            &mut st,
        );
        assert!(early_evs.is_empty());
        assert!(early_send.is_empty());
        assert!(st.calls.contains_key(&boot_id));

        // boot_start 回包：绑定线程、标记 subscribed=true / has_rollout=false、发出 Session + NativeConfig
        let (evs, send) = map_codex(
            &json!({
                "id": boot_id,
                "result": {
                    "thread": { "id": "thr-new", "path": "/tmp/rollout-new.jsonl" },
                    "model": "gpt-5.4",
                    "reasoningEffort": "high",
                }
            }),
            &mut st,
        );
        assert!(send.is_empty());
        assert!(!st.boot_pending);
        assert_eq!(st.thread.as_deref(), Some("thr-new"));
        assert!(st.joined && st.subscribed && !st.has_rollout);
        assert!(evs.iter().any(|e| matches!(e, ChannelEvent::Session { id, .. } if id == "thr-new")));
        assert!(evs.iter().any(|e| matches!(
            e,
            ChannelEvent::NativeConfig(cfg)
                if cfg.can_set_model && cfg.can_set_effort && cfg.model.as_deref() == Some("gpt-5.4") && cfg.effort.as_deref() == Some("high")
        )));

        // 2) 0 轮按需挂 TUI 接管：awaiting_tui_takeover=true 时允许切到 TUI 新建的主线程（哪怕无 threadSource）
        st.awaiting_tui_takeover = true;
        let (evs, send) = map_codex(
            &json!({ "method": "thread/started", "params": { "thread": { "id": "thr-tui" } } }),
            &mut st,
        );
        assert!(!st.awaiting_tui_takeover);
        assert_eq!(st.thread.as_deref(), Some("thr-tui"));
        assert!(evs.iter().any(|e| matches!(e, ChannelEvent::Session { id, .. } if id == "thr-tui")));
        assert_eq!(send.len(), 1);
        assert_eq!(send[0]["method"], "thread/resume");

        // 3) turn/started 置位 has_rollout = true
        let _ = map_codex(
            &json!({ "method": "turn/started", "params": { "threadId": "thr-tui", "turn": { "id": "t1" } } }),
            &mut st,
        );
        assert!(st.has_rollout);

        // 4) boot_resume 失败触发 NativeFallback(compat)
        let mut st_err = CodexState {
            boot: Some(CodexHeadlessBoot {
                cwd: "/proj".into(),
                resume_session_id: Some("thr-missing".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let init_req = st_err.call("initialize", json!({}), "initialize");
        let (_, send) = map_codex(&json!({ "id": init_req["id"], "result": {} }), &mut st_err);
        assert_eq!(send[0]["method"], "thread/resume");
        let (evs, _) = map_codex(
            &json!({ "id": send[0]["id"], "error": { "code": -32600, "message": "no rollout found" } }),
            &mut st_err,
        );
        assert!(evs.iter().any(|e| matches!(
            e,
            ChannelEvent::NativeFallback { kind: "compat", reason } if reason.contains("no rollout found")
        )));

        // 5) boot_resume 回包缺 thread.id 同样触发 NativeFallback(compat)，不静默挂死
        let mut st_empty = CodexState {
            boot: Some(CodexHeadlessBoot {
                cwd: "/proj".into(),
                resume_session_id: Some("thr-empty".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let init_req = st_empty.call("initialize", json!({}), "initialize");
        let (_, send) = map_codex(&json!({ "id": init_req["id"], "result": {} }), &mut st_empty);
        let (evs, _) = map_codex(&json!({ "id": send[0]["id"], "result": {} }), &mut st_empty);
        assert!(evs.iter().any(|e| matches!(e, ChannelEvent::NativeFallback { kind: "compat", .. })));
    }

    /// 真机端到端验真（Windows ConPTY + 真实 codex CLI + 本地假网关）：
    /// 1) 0 轮无头启动 → WS 热切模型 / 思考档 / 权限 → 0 轮按需挂全新 TUI（不带 resume）成功接管新主线程；
    /// 2) 有回合无头启动 → 经通道发首句触发命令审批 → 结构化 `codex:0` 批准走完首轮 →
    ///    WS 热切模型 / 思考档 / 权限 + `/compact` → 同服务按需晚挂 `codex resume <tid> --remote` →
    ///    晚挂后发第二句由 TUI 同步画出并完整收尾；
    /// 3) 无头接回已有对话（默认权限 `None`）→ `session_id` 出现瞬间立刻发首句零竞态跑完第三轮
    #[test]
    #[ignore]
    fn e2e_codex_headless_lazy_tui() {
        let plans: Value = serde_json::from_str(
            &std::fs::read_to_string(std::env::var("E2E_PLANS").expect("E2E_PLANS")).unwrap(),
        )
        .unwrap();
        let plan = &plans["codex"];
        let home = std::env::temp_dir().join(format!("mesa-e2e-lazy-{}", uuid::Uuid::new_v4().simple()));
        let work = home.join("work");
        std::fs::create_dir_all(&work).unwrap();
        std::fs::create_dir_all(home.join(".codex")).unwrap();

        let strs = |v: &Value| -> Vec<String> {
            v.as_array()
                .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                .unwrap_or_default()
        };
        let args = strs(&plan["args"]);
        let mut base_env: Vec<(String, String)> = plan["env"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|p| {
                        let k = p.get(0)?.as_str()?;
                        let v = p.get(1)?.as_str()?;
                        Some((k.to_string(), v.to_string()))
                    })
                    .collect()
            })
            .unwrap_or_default();
        assert!(
            base_env.iter().any(|(k, _)| k == "CODEX_API_KEY" || k == "OPENAI_API_KEY"),
            "launch plan env 应包含本地假网关密钥：{:?}",
            plan["env"]
        );
        let home_s = home.to_string_lossy().into_owned();
        base_env.push(("HOME".into(), home_s.clone()));
        base_env.push(("USERPROFILE".into(), home_s.clone()));
        base_env.push(("CODEX_HOME".into(), home.join(".codex").to_string_lossy().into_owned()));
        let env_remove = strs(&plan["env_remove"]);
        let bin = crate::agents::resolve_binary("codex").expect("本机已装 codex");
        let work_s = work.to_string_lossy().into_owned();

        let spawn_lazy_tui = |cfg: &CodexLazyTuiConfig, tui_args: &[String]| {
            let mut cmd = crate::process::pty_command(&cfg.binary, tui_args);
            for (k, v) in &cfg.env {
                cmd.env(k, v);
            }
            for k in &cfg.env_remove {
                cmd.env_remove(k);
            }
            cmd.env("TERM", "xterm-256color");
            cmd.env("COLORTERM", "truecolor");
            cmd.env("TERM_PROGRAM", "Mesa");
            cmd.cwd(&cfg.cwd);
            let pair = portable_pty::native_pty_system()
                .openpty(portable_pty::PtySize { rows: 36, cols: 120, pixel_width: 0, pixel_height: 0 })
                .expect("openpty");
            let child = pair.slave.spawn_command(cmd).expect("spawn codex TUI");
            let mut reader = pair.master.try_clone_reader().expect("reader");
            let writer = Arc::new(Mutex::new(pair.master.take_writer().expect("writer")));
            let screen = Arc::new(Mutex::new(String::new()));
            let screen_bg = screen.clone();
            let writer_bg = writer.clone();
            std::thread::spawn(move || {
                let mut queries = crate::term_query::QueryScanner::with_headless_dsr(false, true);
                let mut buf = [0u8; 4096];
                while let Ok(n) = reader.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    for reply in queries.feed(&buf[..n]) {
                        if let Ok(mut w) = writer_bg.lock() {
                            let _ = w.write_all(&reply);
                            let _ = w.flush();
                        }
                    }
                    screen_bg.lock().unwrap().push_str(&String::from_utf8_lossy(&buf[..n]));
                }
            });
            (child, pair.master, screen)
        };

        // ===== Phase 1：0 轮无头启动 → 热切 → 0 轮按需挂全新 TUI 接管 =====
        let (prepared0, _pid0, attach_cfg0) = prepare_codex_headless(
            Some("e2e-lazy-0"),
            &work_s,
            &bin,
            &args,
            &base_env,
            &base_env,
            &env_remove,
            Some("ask"),
            None,
        )
        .expect("Phase 1 应成功启动无头 Codex app-server");
        let snaps0: Arc<Mutex<Vec<ChannelSnapshot>>> = Arc::new(Mutex::new(Vec::new()));
        let snaps0_bg = snaps0.clone();
        start_with_sink(
            "e2e-lazy-pty-0",
            prepared0,
            Arc::new(move |_, s| {
                if let Some(s) = s {
                    snaps0_bg.lock().unwrap().push(s);
                }
            }),
        );
        let t0 = Instant::now();
        let tid0 = loop {
            assert!(t0.elapsed() < Duration::from_secs(15), "Phase 1 超时未绑定线程");
            let cur = snaps0.lock().unwrap().last().cloned();
            if let Some(s) = cur {
                if s.connection == Some("connected") && s.session_id.is_some() && s.native_config.is_some() {
                    break s.session_id.unwrap();
                }
            }
            std::thread::sleep(Duration::from_millis(100));
        };
        let st0 = codex_thread_attach_state("e2e-lazy-pty-0").expect("应查得到 attach 状态");
        assert!(!st0.has_rollout, "0 轮线程尚未落 rollout");
        assert_eq!(set_model_impl("e2e-lazy-0", "e2e-default").as_deref(), Ok("e2e-default"));
        assert_eq!(set_effort_impl("e2e-lazy-0", "high").as_deref(), Ok("high"));
        assert!(set_permission_impl("e2e-lazy-0", "ask").is_ok());

        let st0 = codex_thread_attach_state("e2e-lazy-pty-0").unwrap();
        let tui_args0 = codex_attach_args(
            &attach_cfg0,
            st0.thread_id.as_deref(),
            st0.has_rollout,
            st0.current_model.as_deref(),
            st0.current_effort.as_deref(),
            st0.current_permission.as_deref(),
        );
        assert_ne!(tui_args0.first().map(String::as_str), Some("resume"), "0 轮按需挂 TUI 不得带 resume");
        set_codex_tui_takeover("e2e-lazy-pty-0", true);
        let (mut child0, _master0, screen0) = spawn_lazy_tui(&attach_cfg0, &tui_args0);
        let t1 = Instant::now();
        let took_over = loop {
            if t1.elapsed() >= Duration::from_secs(20) {
                break None;
            }
            let cur = snaps0.lock().unwrap().last().cloned();
            if let Some(id) = cur.and_then(|s| s.session_id).filter(|id| id != &tid0) {
                break Some(id);
            }
            std::thread::sleep(Duration::from_millis(150));
        };
        let pid_tui0 = child0.process_id();
        close_for_pty("e2e-lazy-pty-0");
        if let Some(pid) = pid_tui0 {
            crate::pty::kill_process_tree(pid);
        }
        let _ = child0.kill();
        let _ = child0.wait();
        let scr0 = crate::updater::strip_ansi_keep_cr(&screen0.lock().unwrap());
        assert!(
            took_over.is_some(),
            "0 轮按需挂全新 TUI 后通道应接管 TUI 新主线程（旧={tid0}），屏幕尾部: {:?}",
            scr0.chars().rev().take(600).collect::<String>().chars().rev().collect::<String>()
        );
        println!("Phase 1 通过：0 轮无头启动 + 热切 + 按需挂 TUI 接管 ({tid0} -> {})", took_over.unwrap());

        // ===== Phase 2：无头跑首轮（带审批） → 热切 + /compact → 晚挂 resume TUI + 第二轮同步 =====
        let (prepared1, _pid1, attach_cfg1) = prepare_codex_headless(
            Some("e2e-lazy-1"),
            &work_s,
            &bin,
            &args,
            &base_env,
            &base_env,
            &env_remove,
            Some("ask"),
            None,
        )
        .expect("Phase 2 应成功启动无头 Codex app-server");
        let snaps1: Arc<Mutex<Vec<ChannelSnapshot>>> = Arc::new(Mutex::new(Vec::new()));
        let snaps1_bg = snaps1.clone();
        start_with_sink(
            "e2e-lazy-pty-1",
            prepared1,
            Arc::new(move |_, s| {
                if let Some(s) = s {
                    snaps1_bg.lock().unwrap().push(s);
                }
            }),
        );
        let t2 = Instant::now();
        let tid1 = loop {
            assert!(t2.elapsed() < Duration::from_secs(15), "Phase 2 超时未绑定线程");
            let cur = snaps1.lock().unwrap().last().cloned();
            if let Some(s) = cur {
                if s.connection == Some("connected") && s.session_id.is_some() {
                    break s.session_id.unwrap();
                }
            }
            std::thread::sleep(Duration::from_millis(100));
        };
        send_impl("e2e-lazy-1", "TRIGGER_TOOL TRIGGER_ESC 跑一下").expect("无头首轮 turn/start 应成功");
        let probe = work.join("mesa_probe.txt");
        let mut approved = false;
        let t3 = Instant::now();
        while t3.elapsed() < Duration::from_secs(40) {
            let last = snaps1.lock().unwrap().last().cloned().unwrap_or_default();
            if !approved {
                if let Some(a) = last.approval.as_ref().filter(|a| a.replyable && a.request_id.is_some()) {
                    assert!(!a.choices.is_empty(), "无头 Codex 审批应携带结构化 choices");
                    let choice_id = a.choices[0].id.clone();
                    tauri::async_runtime::block_on(reply_impl(
                        "e2e-lazy-1",
                        a.request_id.as_deref().unwrap(),
                        &choice_id,
                        None,
                        None,
                    ))
                    .expect("结构化 codex:0 批准应成功");
                    approved = true;
                    println!("Phase 2：无头审批已用 {} 批准（共 {} 项）", choice_id, a.choices.len());
                }
            }
            if last.turn.as_ref().is_some_and(|t| matches!(t.status, "completed" | "failed" | "cancelled")) {
                break;
            }
            std::thread::sleep(Duration::from_millis(150));
        }
        let last1 = snaps1.lock().unwrap().last().cloned().unwrap_or_default();
        assert!(approved, "无头首轮应弹出结构化命令审批卡并完成批准");
        assert_eq!(last1.turn.as_ref().map(|t| t.status), Some("completed"), "首轮应完成: {:?}", last1.turn);
        assert!(probe.exists(), "批准后命令应真实执行生成探针文件");

        // 仍处于无头态：WS 热切模型 / 思考档 / 权限 + /compact
        assert_eq!(set_model_impl("e2e-lazy-1", "e2e-default").as_deref(), Ok("e2e-default"));
        assert_eq!(set_effort_impl("e2e-lazy-1", "high").as_deref(), Ok("high"));
        assert!(set_permission_impl("e2e-lazy-1", "auto").is_ok());
        send_impl("e2e-lazy-1", "/compact").expect("无头 /compact 应经 thread/compact/start 成功");
        // 等压缩回合（若服务端发起）收尾，再晚挂 TUI
        std::thread::sleep(Duration::from_millis(400));
        let tc = Instant::now();
        while tc.elapsed() < Duration::from_secs(10) {
            let open = snaps1
                .lock()
                .unwrap()
                .last()
                .and_then(|s| s.turn.as_ref())
                .is_some_and(|t| matches!(t.status, "running" | "waiting"));
            if !open {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }

        // 晚挂 TUI 到同一个 app-server 的同一线程 tid1
        let st1 = codex_thread_attach_state("e2e-lazy-pty-1").unwrap();
        assert!(st1.has_rollout, "跑过首轮后 has_rollout 应为 true");
        let tui_args1 = codex_attach_args(
            &attach_cfg1,
            st1.thread_id.as_deref(),
            st1.has_rollout,
            st1.current_model.as_deref(),
            st1.current_effort.as_deref(),
            st1.current_permission.as_deref(),
        );
        assert_eq!(tui_args1[0], "resume");
        assert_eq!(tui_args1[1], tid1);
        let (mut child1, _master1, screen1) = spawn_lazy_tui(&attach_cfg1, &tui_args1);
        // 等 TUI 连上并画出历史（约 2 秒），再发第二轮验证双端同步
        std::thread::sleep(Duration::from_secs(3));
        let prev_seq = snaps1.lock().unwrap().last().and_then(|s| s.turn.as_ref().map(|t| t.seq)).unwrap_or(0);
        send_impl("e2e-lazy-1", "SECOND_TURN_AFTER_LAZY_ATTACH").expect("晚挂 TUI 后经通道发第二轮应成功");
        let t4 = Instant::now();
        while t4.elapsed() < Duration::from_secs(25) {
            let last = snaps1.lock().unwrap().last().cloned().unwrap_or_default();
            if last.turn.as_ref().is_some_and(|t| t.seq > prev_seq && t.status == "completed") {
                break;
            }
            std::thread::sleep(Duration::from_millis(150));
        }
        std::thread::sleep(Duration::from_millis(800));
        let last2 = snaps1.lock().unwrap().last().cloned().unwrap_or_default();
        let scr1 = crate::updater::strip_ansi_keep_cr(&screen1.lock().unwrap());
        let pid_tui1 = child1.process_id();
        close_for_pty("e2e-lazy-pty-1");
        if let Some(pid) = pid_tui1 {
            crate::pty::kill_process_tree(pid);
        }
        let _ = child1.kill();
        let _ = child1.wait();

        assert!(
            last2.turn.as_ref().is_some_and(|t| t.seq > prev_seq && t.status == "completed"),
            "晚挂 TUI 后第二轮应完成：{:?}",
            last2.turn
        );
        assert!(
            scr1.contains("SECOND_TURN_AFTER_LAZY_ATTACH") || scr1.contains("TRIGGER_TOOL"),
            "晚挂 TUI 应同步画出会话内容，屏幕尾部: {:?}",
            scr1.chars().rev().take(600).collect::<String>().chars().rev().collect::<String>()
        );
        println!("Phase 2 通过：无头首轮审批 + 热切 + /compact + 晚挂 resume TUI 双端同步全绿！");

        // ===== Phase 3：无头接回已有对话（permission_tier=None，复现 2026-12-01 首句竞态）=====
        let (prepared2, _pid2, _attach_cfg2) = prepare_codex_headless(
            Some("e2e-lazy-2"),
            &work_s,
            &bin,
            &args,
            &base_env,
            &base_env,
            &env_remove,
            None,
            Some(&tid1),
        )
        .expect("Phase 3 应成功启动无头接回 Codex app-server");
        assert!(
            prepared2.session.is_none(),
            "无头接回不得提前暴露 session，须等 boot_resume 真正绑定 st.thread"
        );
        let snaps2: Arc<Mutex<Vec<ChannelSnapshot>>> = Arc::new(Mutex::new(Vec::new()));
        let snaps2_bg = snaps2.clone();
        start_with_sink(
            "e2e-lazy-pty-2",
            prepared2,
            Arc::new(move |_, s| {
                if let Some(s) = s {
                    snaps2_bg.lock().unwrap().push(s);
                }
            }),
        );
        let t5 = Instant::now();
        let resumed_tid = loop {
            assert!(t5.elapsed() < Duration::from_secs(15), "Phase 3 无头接回超时未绑定线程");
            let cur = snaps2.lock().unwrap().last().cloned();
            if let Some(s) = cur {
                if s.connection == Some("connected") && s.session_id.is_some() {
                    break s.session_id.unwrap();
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        };
        assert_eq!(resumed_tid, tid1, "无头接回绑定的线程应与原会话一致");
        // session_id 刚出现的一瞬间立刻发消息，绝不得撞上「还没认出这段对话」
        send_impl("e2e-lazy-2", "THIRD_TURN_AFTER_HEADLESS_RESUME")
            .expect("无头接回一出现 session_id 立即发首句应直接成功");
        let t6 = Instant::now();
        while t6.elapsed() < Duration::from_secs(25) {
            let last = snaps2.lock().unwrap().last().cloned().unwrap_or_default();
            if last.turn.as_ref().is_some_and(|t| t.status == "completed") {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let last3 = snaps2.lock().unwrap().last().cloned().unwrap_or_default();
        let st2 = codex_thread_attach_state("e2e-lazy-pty-2").unwrap();
        close_for_pty("e2e-lazy-pty-2");
        let _ = std::fs::remove_dir_all(&home);
        assert!(st2.has_rollout, "无头接回已有对话后 has_rollout 应为 true");
        assert_eq!(
            last3.turn.as_ref().map(|t| t.status),
            Some("completed"),
            "Phase 3 无头接回首轮应完成：{:?}",
            last3.turn
        );
        println!("Phase 3 通过：无头接回已有对话 ({resumed_tid}) 立即发首句零竞态全绿！");
    }

    #[test]
    fn opencode_headless_config_and_attach_args_cover_v1_and_v2() {
        let base_env = vec![(
            "OPENCODE_CONFIG_CONTENT".to_string(),
            json!({
                "provider": {
                    "ccode-oc": {
                        "models": {
                            "e2e-default": { "name": "default" },
                            "e2e-picked": { "name": "picked" }
                        }
                    }
                },
                "model": "ccode-oc/e2e-default"
            })
            .to_string(),
        )];
        let (pid, mid, models) = opencode_parse_inline_config(&base_env);
        assert_eq!(pid.as_deref(), Some("ccode-oc"));
        assert_eq!(mid.as_deref(), Some("e2e-default"));
        assert!(models.iter().any(|m| m == "e2e-default"));
        assert!(models.iter().any(|m| m == "e2e-picked"));

        // full 权限折进 OPENCODE_CONFIG_CONTENT 的 permission: {"*": "allow"}
        let full_env = opencode_headless_server_env(&base_env, false, Some("full"));
        let full_cfg: Value = serde_json::from_str(
            &full_env.iter().find(|(k, _)| k == "OPENCODE_CONFIG_CONTENT").unwrap().1,
        )
        .unwrap();
        assert_eq!(full_cfg["permission"]["*"], "allow");

        // discuss 补齐 default_agent=plan
        let plan_env = opencode_headless_server_env(&base_env, true, None);
        let plan_cfg: Value = serde_json::from_str(
            &plan_env.iter().find(|(k, _)| k == "OPENCODE_CONFIG_CONTENT").unwrap().1,
        )
        .unwrap();
        assert_eq!(plan_cfg["default_agent"], "plan");

        // 1.x attach 参数：opencode attach <url> --dir <cwd> --session <sid>
        let cfg1 = OpenCodeLazyTuiConfig {
            binary: PathBuf::from("opencode"),
            cwd: "/proj".into(),
            is_v2: false,
            server_url: "http://127.0.0.1:18100".into(),
            tui_base_args: vec!["--auto".into(), "--session".into(), "old".into()],
            env: vec![],
            env_remove: vec![],
        };
        assert_eq!(
            opencode_attach_args(&cfg1, Some("ses_live")),
            vec!["attach", "http://127.0.0.1:18100", "--dir", "/proj", "--session", "ses_live"]
        );

        // 2.x attach 参数：剥掉冲突的 --standalone / --auto / --port / 旧 --session / --prompt，拼 --server 与最新 --session
        let cfg2 = OpenCodeLazyTuiConfig {
            binary: PathBuf::from("opencode"),
            cwd: "/proj".into(),
            is_v2: true,
            server_url: "http://127.0.0.1:18200".into(),
            tui_base_args: vec![
                "--standalone".into(),
                "--auto".into(),
                "--session".into(),
                "old".into(),
                "--prompt".into(),
                "hi".into(),
                "--pure".into(),
            ],
            env: vec![],
            env_remove: vec![],
        };
        assert_eq!(
            opencode_attach_args(&cfg2, Some("ses_v2")),
            vec!["--pure", "--server", "http://127.0.0.1:18200", "--session", "ses_v2"]
        );
    }

    #[test]
    fn opencode_prompt_request_with_runtime_handles_model_agent_and_compact() {
        let rt = OpenCodeRuntime {
            provider_id: Some("ccode-oc".into()),
            model_id: Some("e2e-picked".into()),
            available_models: vec!["e2e-default".into(), "e2e-picked".into()],
            discuss: true,
        };
        let r1 = Replier::OpenCode { port: 18001, password: "p1".into() };
        let (u1, _, b1) = opencode_prompt_request_with_runtime(&r1, "ses_1", "分析一下", &rt).unwrap();
        assert_eq!(u1.as_str(), "http://127.0.0.1:18001/session/ses_1/prompt_async");
        assert_eq!(b1["model"], json!({ "providerID": "ccode-oc", "modelID": "e2e-picked" }));
        assert_eq!(b1["agent"], "plan");

        let (uc1, _, bc1) = opencode_prompt_request_with_runtime(&r1, "ses_1", "/compact", &rt).unwrap();
        assert_eq!(uc1.as_str(), "http://127.0.0.1:18001/session/ses_1/summarize");
        assert_eq!(bc1, json!({ "providerID": "ccode-oc", "modelID": "e2e-picked" }));

        let r2 = Replier::OpenCode2 { base: "http://127.0.0.1:18002".into(), password: "p2".into() };
        let (uc2, _, bc2) = opencode_prompt_request_with_runtime(&r2, "ses_2", "/compact", &rt).unwrap();
        assert_eq!(uc2.as_str(), "http://127.0.0.1:18002/api/session/ses_2/compact");
        assert_eq!(bc2, json!({}));
    }

    /// 真机端到端验真（Windows ConPTY + 真实 opencode CLI + 本地假网关）：
    /// 1) 无头启动 opencode serve → POST /session → 首句触发 bash 审批 → 聊天通道批准生成探针文件 →
    ///    协议内原地热切模型 + `/compact` → 同服务按需晚挂 `opencode attach` 并经通道发第二轮同步验证；
    /// 2) 无头接回已有会话 → `session_id` 出现瞬间立刻发首句零竞态跑完第三轮
    #[test]
    #[ignore]
    fn e2e_opencode_headless_lazy_tui() {
        let plans: Value = serde_json::from_str(
            &std::fs::read_to_string(std::env::var("E2E_PLANS").expect("E2E_PLANS")).unwrap(),
        )
        .unwrap();
        let plan = &plans["opencode"];
        let home = std::env::temp_dir().join(format!("mesa-e2e-oc-lazy-{}", uuid::Uuid::new_v4().simple()));
        let work = home.join("work");
        std::fs::create_dir_all(&work).unwrap();

        let strs = |v: &Value| -> Vec<String> {
            v.as_array()
                .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                .unwrap_or_default()
        };
        let args = strs(&plan["args"]);
        let mut base_env: Vec<(String, String)> = plan["env"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|p| {
                        let k = p.get(0)?.as_str()?;
                        let v = p.get(1)?.as_str()?;
                        Some((k.to_string(), v.to_string()))
                    })
                    .collect()
            })
            .unwrap_or_default();
        // 开启 bash: ask，验证无头模式下真实弹出 permission.asked 并经 HTTP 通道批准执行
        if let Some((_, val)) = base_env.iter_mut().find(|(k, _)| k == "OPENCODE_CONFIG_CONTENT") {
            let mut cfg: Value = serde_json::from_str(val).unwrap();
            cfg["permission"] = json!({ "bash": "ask" });
            *val = cfg.to_string();
        }
        let home_s = home.to_string_lossy().into_owned();
        base_env.push(("HOME".into(), home_s.clone()));
        base_env.push(("USERPROFILE".into(), home_s.clone()));
        base_env.push(("XDG_DATA_HOME".into(), home.join("data").to_string_lossy().into_owned()));
        base_env.push(("XDG_CONFIG_HOME".into(), home.join("config").to_string_lossy().into_owned()));
        base_env.push(("XDG_CACHE_HOME".into(), home.join("cache").to_string_lossy().into_owned()));
        base_env.push(("XDG_STATE_HOME".into(), home.join("state").to_string_lossy().into_owned()));
        let env_remove = strs(&plan["env_remove"]);
        let bin = crate::agents::resolve_binary("opencode").expect("本机已装 opencode");
        let work_s = work.to_string_lossy().into_owned();

        // ===== Phase 1：无头新开 → 首轮审批 → 热切模型 + /compact → 晚挂 opencode attach + 第二轮 =====
        let (prepared1, _pid1, attach_cfg1) = prepare_opencode_headless(
            Some("e2e-oc-1"),
            &work_s,
            &bin,
            &args,
            &base_env,
            &base_env,
            &env_remove,
            false,
            None,
            None,
        )
        .expect("Phase 1 应成功启动无头 opencode serve");
        assert!(prepared1.session.is_none(), "无头新开不得提前暴露 session");
        let snaps1: Arc<Mutex<Vec<ChannelSnapshot>>> = Arc::new(Mutex::new(Vec::new()));
        let snaps1_bg = snaps1.clone();
        start_with_sink(
            "e2e-oc-pty-1",
            prepared1,
            Arc::new(move |_, s| {
                if let Some(s) = s {
                    snaps1_bg.lock().unwrap().push(s);
                }
            }),
        );
        let t0 = Instant::now();
        let sid1 = loop {
            assert!(t0.elapsed() < Duration::from_secs(20), "Phase 1 无头 OpenCode 超时未建会话");
            let cur = snaps1.lock().unwrap().last().cloned();
            if let Some(s) = cur {
                if s.connection == Some("connected") && s.session_id.is_some() && s.native_config.is_some() {
                    break s.session_id.unwrap();
                }
            }
            std::thread::sleep(Duration::from_millis(100));
        };
        send_impl("e2e-oc-1", "TRIGGER_TOOL 跑一下").expect("无头 OpenCode 首轮发话应成功");
        let probe = work.join("mesa_probe.txt");
        let mut approved = false;
        let t1 = Instant::now();
        while t1.elapsed() < Duration::from_secs(40) {
            let last = snaps1.lock().unwrap().last().cloned().unwrap_or_default();
            if !approved {
                if let Some(a) = last.approval.as_ref().filter(|a| a.replyable && a.request_id.is_some()) {
                    tauri::async_runtime::block_on(reply_impl(
                        "e2e-oc-1",
                        a.request_id.as_deref().unwrap(),
                        "allow",
                        None,
                        None,
                    ))
                    .expect("OpenCode 无头审批批准应成功");
                    approved = true;
                    println!("OpenCode Phase 1：无头审批已批准 ({})", a.request_id.as_deref().unwrap_or(""));
                }
            }
            if last.turn.as_ref().is_some_and(|t| matches!(t.status, "completed" | "failed" | "cancelled")) {
                break;
            }
            std::thread::sleep(Duration::from_millis(150));
        }
        let last1 = snaps1.lock().unwrap().last().cloned().unwrap_or_default();
        assert!(approved, "无头 OpenCode 首轮应弹出 bash 审批并批准");
        assert_eq!(last1.turn.as_ref().map(|t| t.status), Some("completed"), "首轮应完成: {:?}", last1.turn);
        assert!(probe.exists(), "批准后命令应真实执行生成 mesa_probe.txt");

        // 协议内原地热切模型 + /compact
        assert_eq!(set_model_impl("e2e-oc-1", "e2e-picked").as_deref(), Ok("e2e-picked"));
        send_impl("e2e-oc-1", "/compact").expect("无头 OpenCode /compact 应经 /summarize 成功");
        std::thread::sleep(Duration::from_millis(400));
        let tc = Instant::now();
        while tc.elapsed() < Duration::from_secs(15) {
            let open = snaps1
                .lock()
                .unwrap()
                .last()
                .and_then(|s| s.turn.as_ref())
                .is_some_and(|t| matches!(t.status, "running" | "waiting"));
            if !open {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }

        // 按需晚挂 TUI（Windows ConPTY）并经通道发第二轮
        let cur_sid = opencode_session_id("e2e-oc-pty-1").expect("应查得到 OpenCode 会话 id");
        assert_eq!(cur_sid, sid1);
        let tui_args = opencode_attach_args(&attach_cfg1, Some(&cur_sid));
        let mut cmd = crate::process::pty_command(&attach_cfg1.binary, &tui_args);
        for (k, v) in &attach_cfg1.env {
            cmd.env(k, v);
        }
        for k in &attach_cfg1.env_remove {
            cmd.env_remove(k);
        }
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("TERM_PROGRAM", "Mesa");
        cmd.cwd(&attach_cfg1.cwd);
        let pair = portable_pty::native_pty_system()
            .openpty(portable_pty::PtySize { rows: 36, cols: 120, pixel_width: 0, pixel_height: 0 })
            .expect("openpty");
        let mut child = pair.slave.spawn_command(cmd).expect("spawn opencode attach");
        let mut reader = pair.master.try_clone_reader().expect("reader");
        let writer = Arc::new(Mutex::new(pair.master.take_writer().expect("writer")));
        let screen = Arc::new(Mutex::new(String::new()));
        let screen_bg = screen.clone();
        let writer_bg = writer.clone();
        std::thread::spawn(move || {
            let mut queries = crate::term_query::QueryScanner::with_headless_dsr(false, true);
            let mut buf = [0u8; 4096];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                for reply in queries.feed(&buf[..n]) {
                    if let Ok(mut w) = writer_bg.lock() {
                        let _ = w.write_all(&reply);
                        let _ = w.flush();
                    }
                }
                screen_bg.lock().unwrap().push_str(&String::from_utf8_lossy(&buf[..n]));
            }
        });
        std::thread::sleep(Duration::from_secs(3));
        let prev_seq = snaps1.lock().unwrap().last().and_then(|s| s.turn.as_ref().map(|t| t.seq)).unwrap_or(0);
        send_impl("e2e-oc-1", "SECOND_TURN_OC_LAZY").expect("晚挂 TUI 后第二轮应成功");
        let t2 = Instant::now();
        while t2.elapsed() < Duration::from_secs(25) {
            let last = snaps1.lock().unwrap().last().cloned().unwrap_or_default();
            if last.turn.as_ref().is_some_and(|t| t.seq > prev_seq && t.status == "completed") {
                break;
            }
            std::thread::sleep(Duration::from_millis(150));
        }
        std::thread::sleep(Duration::from_millis(600));
        let last2 = snaps1.lock().unwrap().last().cloned().unwrap_or_default();
        let scr = crate::updater::strip_ansi_keep_cr(&screen.lock().unwrap());
        let tui_pid = child.process_id();
        close_for_pty("e2e-oc-pty-1");
        if let Some(pid) = tui_pid {
            crate::pty::kill_process_tree(pid);
        }
        let _ = child.kill();
        let _ = child.wait();
        assert!(
            last2.turn.as_ref().is_some_and(|t| t.seq > prev_seq && t.status == "completed"),
            "OpenCode 晚挂 TUI 后第二轮应完成：{:?}",
            last2.turn
        );
        assert!(
            !scr.trim().is_empty(),
            "晚挂 opencode attach 应在 ConPTY 里画出界面"
        );
        println!("OpenCode Phase 1 通过：无头审批 + 模型热切 + /compact + 晚挂 attach 第二轮全绿！");

        // ===== Phase 2：无头接回已有会话 → session_id 出现瞬间立刻发首句零竞态 =====
        let (prepared2, _pid2, _attach_cfg2) = prepare_opencode_headless(
            Some("e2e-oc-2"),
            &work_s,
            &bin,
            &args,
            &base_env,
            &base_env,
            &env_remove,
            false,
            None,
            Some(&sid1),
        )
        .expect("Phase 2 应成功启动无头接回 opencode serve");
        assert!(prepared2.session.is_none(), "无头接回不得提前暴露 session");
        let snaps2: Arc<Mutex<Vec<ChannelSnapshot>>> = Arc::new(Mutex::new(Vec::new()));
        let snaps2_bg = snaps2.clone();
        start_with_sink(
            "e2e-oc-pty-2",
            prepared2,
            Arc::new(move |_, s| {
                if let Some(s) = s {
                    snaps2_bg.lock().unwrap().push(s);
                }
            }),
        );
        let t3 = Instant::now();
        let resumed_sid = loop {
            assert!(t3.elapsed() < Duration::from_secs(20), "Phase 2 无头接回超时未绑定会话");
            let cur = snaps2.lock().unwrap().last().cloned();
            if let Some(s) = cur {
                if s.connection == Some("connected") && s.session_id.is_some() {
                    break s.session_id.unwrap();
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        };
        assert_eq!(resumed_sid, sid1, "无头接回的会话编号应与原会话一致");
        send_impl("e2e-oc-2", "THIRD_TURN_OC_RESUME").expect("无头接回首句应零竞态成功");
        let t4 = Instant::now();
        while t4.elapsed() < Duration::from_secs(25) {
            let last = snaps2.lock().unwrap().last().cloned().unwrap_or_default();
            if last.turn.as_ref().is_some_and(|t| t.status == "completed") {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let last3 = snaps2.lock().unwrap().last().cloned().unwrap_or_default();
        close_for_pty("e2e-oc-pty-2");
        let _ = std::fs::remove_dir_all(&home);
        assert_eq!(
            last3.turn.as_ref().map(|t| t.status),
            Some("completed"),
            "OpenCode Phase 2 无头接回首轮应完成：{:?}",
            last3.turn
        );
        println!("OpenCode Phase 2 通过：无头接回已有对话 ({resumed_sid}) 立即发首句零竞态全绿！");
    }

    /// 端到端实测本机真实 `codex app-server`：
    /// 1) 「先出方案」（`discuss`）首轮自动带 `collaborationMode: plan`，真实解锁 `request_user_input` 工具；
    /// 2) 假 Responses 网关触发 `request_user_input` → Mesa 快照出现 `replyable=true` 且带结构化 `questions` 的原生提问卡；
    /// 3) 调 `reply_impl` 按 `question.id` 回传答案 → 卡片立即结案（不闪兜底卡），Codex 收到 `function_call_output` 完成本轮；
    /// 4) 调 `set_permission_impl("auto")` 切出「先出方案」→ 第二轮回落 `default` 模式（不再携带 `request_user_input` 工具）。
    #[test]
    #[ignore]
    fn e2e_codex_plan_mode_and_request_user_input() {
        let bin = crate::agents::resolve_binary("codex").expect("本机已装 codex");
        let home = std::env::temp_dir().join(format!("mesa-e2e-plan-ask-{}", uuid::Uuid::new_v4().simple()));
        let work = home.join("work");
        let codex_home = home.join(".codex");
        std::fs::create_dir_all(&work).unwrap();
        std::fs::create_dir_all(&codex_home).unwrap();

        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind mock responses");
        let port = listener.local_addr().unwrap().port();
        let stop_srv = Arc::new(AtomicBool::new(false));
        let stop_bg = stop_srv.clone();
        let seen_bodies: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let bodies_bg = seen_bodies.clone();
        let _ = listener.set_nonblocking(true);

        let srv_handle = std::thread::spawn(move || {
            let read_http = |s: &mut TcpStream| -> Option<(String, Vec<u8>)> {
                let _ = s.set_nonblocking(false);
                let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let header_end = loop {
                    let n = s.read(&mut tmp).ok()?;
                    if n == 0 { return None; }
                    buf.extend_from_slice(&tmp[..n]);
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos + 4;
                    }
                };
                let head = String::from_utf8_lossy(&buf[..header_end]).into_owned();
                let mut content_len: Option<usize> = None;
                let mut chunked = false;
                for line in head.lines().skip(1) {
                    if let Some((k, v)) = line.split_once(':') {
                        if k.eq_ignore_ascii_case("content-length") {
                            content_len = v.trim().parse().ok();
                        } else if k.eq_ignore_ascii_case("transfer-encoding")
                            && v.to_ascii_lowercase().contains("chunked")
                        {
                            chunked = true;
                        }
                    }
                }
                let mut rest = buf.split_off(header_end);
                if let Some(len) = content_len {
                    while rest.len() < len {
                        let n = s.read(&mut tmp).ok()?;
                        if n == 0 { break; }
                        rest.extend_from_slice(&tmp[..n]);
                    }
                    rest.truncate(len);
                    return Some((head, rest));
                }
                if chunked {
                    let mut decoded = Vec::new();
                    let mut pos = 0usize;
                    loop {
                        while !rest[pos..].windows(2).any(|w| w == b"\r\n") {
                            let n = s.read(&mut tmp).ok()?;
                            if n == 0 { return Some((head, decoded)); }
                            rest.extend_from_slice(&tmp[..n]);
                        }
                        let crlf = rest[pos..].windows(2).position(|w| w == b"\r\n").unwrap();
                        let size_hex = String::from_utf8_lossy(&rest[pos..pos + crlf]);
                        let size = usize::from_str_radix(size_hex.split(';').next().unwrap_or("").trim(), 16).ok()?;
                        pos += crlf + 2;
                        if size == 0 {
                            break;
                        }
                        while rest.len() < pos + size + 2 {
                            let n = s.read(&mut tmp).ok()?;
                            if n == 0 { break; }
                            rest.extend_from_slice(&tmp[..n]);
                        }
                        decoded.extend_from_slice(&rest[pos..pos + size]);
                        pos += size + 2;
                    }
                    return Some((head, decoded));
                }
                Some((head, rest))
            };
            while !stop_bg.load(Ordering::Acquire) {
                let Ok((mut stream, _)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(20));
                    continue;
                };
                let Some((head, raw_body)) = read_http(&mut stream) else { continue };
                let req_line = head.lines().next().unwrap_or("");
                if req_line.starts_with("GET ") {
                    let body = json!({"object":"list","data":[{"id":"e2e-plan-model","object":"model","owned_by":"e2e"}]}).to_string();
                    let _ = write!(stream, "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
                    continue;
                }
                let body: Value = serde_json::from_slice(&raw_body).unwrap_or(Value::Null);
                let raw_str = String::from_utf8_lossy(&raw_body).into_owned();
                let model = body.get("model").and_then(Value::as_str).unwrap_or("e2e-plan-model").to_string();
                let has_req_input_tool = body
                    .get("tools")
                    .and_then(Value::as_array)
                    .is_some_and(|arr| arr.iter().any(|t| t.get("name").and_then(Value::as_str) == Some("request_user_input")));
                let has_tool_output = raw_str.contains("\"function_call_output\"");
                bodies_bg.lock().unwrap().push(body.clone());

                let mut sse = String::new();
                let mut push_ev = |name: &str, data: Value| {
                    sse.push_str(&format!("event: {name}\ndata: {}\n\n", data));
                };
                let base_resp = json!({
                    "id": "resp_e2e_plan",
                    "object": "response",
                    "created_at": 1700000000,
                    "status": "in_progress",
                    "model": model,
                    "output": []
                });
                push_ev("response.created", json!({ "type": "response.created", "response": base_resp }));

                let item = if has_req_input_tool && !has_tool_output && raw_str.contains("ASK_NOW") {
                    let args_str = json!({
                        "questions": [{
                            "id": "q_fmt",
                            "header": "格式",
                            "question": "周报希望输出哪种格式？",
                            "options": [
                                { "label": "Markdown", "description": "纯文本格式" },
                                { "label": "HTML", "description": "带样式网页" }
                            ]
                        }]
                    })
                    .to_string();
                    let item = json!({
                        "id": "fc_ask_1",
                        "type": "function_call",
                        "status": "completed",
                        "call_id": "call_ask_1",
                        "name": "request_user_input",
                        "arguments": args_str
                    });
                    push_ev("response.output_item.added", json!({
                        "type": "response.output_item.added",
                        "output_index": 0,
                        "item": { "id": "fc_ask_1", "type": "function_call", "status": "in_progress", "call_id": "call_ask_1", "name": "request_user_input", "arguments": "" }
                    }));
                    push_ev("response.function_call_arguments.delta", json!({
                        "type": "response.function_call_arguments.delta",
                        "item_id": "fc_ask_1",
                        "output_index": 0,
                        "delta": args_str
                    }));
                    push_ev("response.function_call_arguments.done", json!({
                        "type": "response.function_call_arguments.done",
                        "item_id": "fc_ask_1",
                        "output_index": 0,
                        "arguments": args_str
                    }));
                    push_ev("response.output_item.done", json!({ "type": "response.output_item.done", "output_index": 0, "item": item }));
                    item
                } else {
                    let text = if has_tool_output {
                        "已收到你的选择，这是整理好的周报方案。"
                    } else {
                        "已切回执行模式并开始实施。"
                    };
                    let item = json!({
                        "id": "msg_plan_1",
                        "type": "message",
                        "role": "assistant",
                        "status": "completed",
                        "content": [{ "type": "output_text", "text": text, "annotations": [] }]
                    });
                    push_ev("response.output_item.added", json!({
                        "type": "response.output_item.added",
                        "output_index": 0,
                        "item": { "id": "msg_plan_1", "type": "message", "role": "assistant", "status": "in_progress", "content": [] }
                    }));
                    push_ev("response.output_text.delta", json!({
                        "type": "response.output_text.delta",
                        "item_id": "msg_plan_1",
                        "output_index": 0,
                        "content_index": 0,
                        "delta": text
                    }));
                    push_ev("response.output_text.done", json!({
                        "type": "response.output_text.done",
                        "item_id": "msg_plan_1",
                        "output_index": 0,
                        "content_index": 0,
                        "text": text
                    }));
                    push_ev("response.output_item.done", json!({ "type": "response.output_item.done", "output_index": 0, "item": item }));
                    item
                };
                push_ev(
                    "response.completed",
                    json!({
                        "type": "response.completed",
                        "response": {
                            "id": "resp_e2e_plan",
                            "object": "response",
                            "created_at": 1700000000,
                            "status": "completed",
                            "model": model,
                            "output": [item],
                            "usage": {
                                "input_tokens": 10,
                                "output_tokens": 5,
                                "total_tokens": 15,
                                "input_tokens_details": { "cached_tokens": 0 },
                                "output_tokens_details": { "reasoning_tokens": 0 }
                            }
                        }
                    }),
                );
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncache-control: no-cache\r\nconnection: close\r\n\r\n{sse}"
                );
            }
        });

        let config_toml = format!(
            "model = \"e2e-plan-model\"\nmodel_provider = \"mesa_mock\"\n[model_providers.mesa_mock]\nname = \"mesa_mock\"\nbase_url = \"http://127.0.0.1:{port}/v1\"\nenv_key = \"OPENAI_API_KEY\"\nwire_api = \"responses\"\n"
        );
        std::fs::write(codex_home.join("config.toml"), config_toml).unwrap();

        let home_s = home.to_string_lossy().into_owned();
        let work_s = work.to_string_lossy().into_owned();
        let env = vec![
            ("OPENAI_API_KEY".into(), "sk-e2e-mock-key".into()),
            ("CODEX_API_KEY".into(), "sk-e2e-mock-key".into()),
            ("HOME".into(), home_s.clone()),
            ("USERPROFILE".into(), home_s),
            ("CODEX_HOME".into(), codex_home.to_string_lossy().into_owned()),
        ];
        let args = vec!["-m".into(), "e2e-plan-model".into()];
        let (prepared, _pid, _attach_cfg) = prepare_codex_headless(
            Some("e2e-plan-ask"),
            &work_s,
            &bin,
            &args,
            &env,
            &env,
            &[],
            Some("discuss"),
            None,
        )
        .expect("应成功启动无头 Codex（discuss 档）");
        let snaps: Arc<Mutex<Vec<ChannelSnapshot>>> = Arc::new(Mutex::new(Vec::new()));
        let snaps_bg = snaps.clone();
        start_with_sink(
            "e2e-plan-ask-pty",
            prepared,
            Arc::new(move |_, s| {
                if let Some(s) = s {
                    snaps_bg.lock().unwrap().push(s);
                }
            }),
        );

        // 等待线程绑定完成
        let t0 = Instant::now();
        loop {
            assert!(t0.elapsed() < Duration::from_secs(15), "超时未绑定线程");
            let cur = snaps.lock().unwrap().last().cloned();
            if cur.as_ref().is_some_and(|s| s.connection == Some("connected") && s.session_id.is_some()) {
                break;
            }
            std::thread::sleep(Duration::from_millis(80));
        }

        // Turn 1（先出方案）：应自动进入 Plan 模式解锁 request_user_input 并弹出原生提问卡
        send_impl("e2e-plan-ask", "ASK_NOW 请先用提问工具确认周报格式").expect("Plan 首轮 turn/start 应成功");
        let mut answered_ask = false;
        let mut saw_unreplyable_flash = false;
        let t1 = Instant::now();
        while t1.elapsed() < Duration::from_secs(25) {
            let last = snaps.lock().unwrap().last().cloned().unwrap_or_default();
            if !answered_ask {
                if let Some(a) = last.approval.as_ref() {
                    if a.tool_name.as_deref() == Some("requestUserInput") {
                        assert!(a.replyable, "Codex requestUserInput 应为 replyable=true: {a:?}");
                        let qs = a.questions.as_ref().and_then(Value::as_array).expect("应携带结构化 questions");
                        assert_eq!(qs.len(), 1);
                        assert_eq!(qs[0]["id"], "q_fmt");
                        let rid = a.request_id.as_deref().unwrap().to_string();
                        tauri::async_runtime::block_on(reply_impl(
                            "e2e-plan-ask",
                            &rid,
                            "allow",
                            Some(&json!({ "q_fmt": "Markdown" })),
                            None,
                        ))
                        .expect("回复 requestUserInput 应成功");
                        answered_ask = true;
                    }
                }
            } else if last.approval.as_ref().is_some_and(|a| !a.replyable) {
                saw_unreplyable_flash = true;
            }
            if last.turn.as_ref().is_some_and(|t| matches!(t.status, "completed" | "failed" | "cancelled")) {
                break;
            }
            std::thread::sleep(Duration::from_millis(80));
        }
        let turn1 = snaps.lock().unwrap().last().cloned().unwrap_or_default();
        assert!(answered_ask, "应收到原生 requestUserInput 提问卡并完成回传");
        assert!(!saw_unreplyable_flash, "回复提问卡后不得闪现 replyable=false 兜底态");
        assert_eq!(turn1.turn.as_ref().map(|t| t.status), Some("completed"), "Plan 首轮应完成: {:?}", turn1.turn);

        // 切出先出方案（按方案开工 → auto），验证第二轮退出 Plan 模式
        set_permission_impl("e2e-plan-ask", "auto").expect("切出 discuss 到 auto 应成功");
        let prev_seq = turn1.turn.as_ref().map(|t| t.seq).unwrap_or(0);
        send_impl("e2e-plan-ask", "按上面的方案开始实施。").expect("切出后第二轮应成功");
        let t2 = Instant::now();
        while t2.elapsed() < Duration::from_secs(20) {
            let last = snaps.lock().unwrap().last().cloned().unwrap_or_default();
            if last.turn.as_ref().is_some_and(|t| t.seq > prev_seq && matches!(t.status, "completed" | "failed" | "cancelled")) {
                break;
            }
            std::thread::sleep(Duration::from_millis(80));
        }
        let turn2 = snaps.lock().unwrap().last().cloned().unwrap_or_default();
        close_for_pty("e2e-plan-ask-pty");
        stop_srv.store(true, Ordering::Release);
        let _ = srv_handle.join();
        let _ = std::fs::remove_dir_all(&home);

        assert_eq!(turn2.turn.as_ref().map(|t| t.status), Some("completed"), "切出 Plan 后第二轮应完成: {:?}", turn2.turn);

        let bodies = seen_bodies.lock().unwrap();
        assert!(bodies.len() >= 3, "应至少发出 3 次模型请求（提问、答复后出方案、切出 Plan 后实施），实际 {}", bodies.len());
        let has_tool = |b: &Value, name: &str| {
            b.get("tools")
                .and_then(Value::as_array)
                .is_some_and(|arr| arr.iter().any(|t| t.get("name").and_then(Value::as_str) == Some(name)))
        };
        assert!(has_tool(&bodies[0], "request_user_input"), "先出方案首轮应进入 Plan 模式并暴露 request_user_input 工具");
        let req2_str = bodies[1].to_string();
        assert!(req2_str.contains("Markdown"), "第二轮请求应带回用户选中的 Markdown 答案: {req2_str}");
        let last_req = bodies.last().unwrap();
        let dev_texts = |b: &Value| -> Vec<String> {
            b.get("input")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter(|m| m.get("role").and_then(Value::as_str) == Some("developer"))
                        .map(|m| m.to_string())
                        .collect()
                })
                .unwrap_or_default()
        };
        let req0_devs = dev_texts(&bodies[0]).join("\n");
        let last_devs = dev_texts(last_req);
        let last_dev = last_devs.last().cloned().unwrap_or_default();
        assert!(
            req0_devs.contains("Plan Mode"),
            "先出方案首轮应注入 Codex 内置 Plan Mode 协作指令：{req0_devs}"
        );
        assert!(
            last_dev.contains("Default mode") || last_dev.contains("Default Mode"),
            "切出先出方案后应注入 Codex 内置 Default mode 协作指令，实际最新 developer 消息：{last_dev}"
        );
        println!("Codex Plan 模式 + requestUserInput 原生提问卡端到端实测全绿！（共 {} 次模型请求）", bodies.len());
    }
}
