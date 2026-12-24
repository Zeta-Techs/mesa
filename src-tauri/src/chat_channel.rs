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
use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

/// 原生模式的 ACP 客户端（Kimi 起）：没有 TUI，聊天层经桥直接说 ACP
mod acp;
/// 弹问与提问：各家的「请用户填点东西」统一成提问表单
mod ask;
/// 原生模式的 Claude Code（`claude -p` 双向 stream-json，只对 API 密钥 / 中转网关连接）
mod claude_native;
/// 对话开着时向 CLI 要上下文分类
pub(crate) mod context_usage;
mod codex_events;
mod codex_rpc;
mod codex_ws;
pub(crate) use codex_events::*;
pub(crate) use codex_rpc::*;
pub(crate) use codex_ws::{ws_encode_text, ws_read_message};
use codex_ws::{ws_handshake, ws_send};
pub(crate) use acp::prepare as prepare_native;
pub(crate) use acp::resolve_acp_effort_value;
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
    /// 当前已连接线程收到的 MCP 启动状态；没有回执的服务不在表中。
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub mcp_startup: BTreeMap<String, &'static str>,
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
    McpStartup { name: String, status: &'static str },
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

    /// 应用一个事件；返回快照是否变了。
    /// 高频流式事件（TextDelta / ThinkingDelta / LiveToolPatch / Break）走零快照克隆快路径，
    /// 避免每吐一个 token 都深拷整份 ~96 KB 快照再逐字节比对。
    pub(crate) fn apply(&mut self, ev: ChannelEvent, now: i64) -> bool {
        match ev {
            ChannelEvent::TextDelta(text) => return self.apply_text_delta(&text, now),
            ChannelEvent::ThinkingDelta(text) => return self.apply_thinking_delta(&text, now),
            ChannelEvent::TextBreak => {
                self.pending_break = true;
                return false;
            }
            ChannelEvent::ThinkingBreak => {
                let changed = self.snap.thinking.take().is_some()
                    | self.snap.thinking_live.take().is_some();
                self.pending_thinking_break = false;
                return changed;
            }
            ChannelEvent::ThinkingPartBreak => {
                let changed = self.snap.thinking.take().is_some();
                self.pending_thinking_break = true;
                return changed;
            }
            ev @ ChannelEvent::LiveToolPatch { .. } => return self.track_live_tool(&ev, now),
            _ => {}
        }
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
        let _ = self.track_live_tool(&tracked, now);
        self.snap != before
    }

    fn apply_text_delta(&mut self, text: &str, now: i64) -> bool {
        if text.is_empty() { return false; }
        if self.straggler(now) {
            self.running.clear();
            self.pending_thinking_break = false;
            let changed = self.snap.thinking.take().is_some()
                | self.snap.thinking_live.take().is_some()
                | self.snap.activity.take().is_some()
                | (!self.snap.activities.is_empty());
            self.snap.activities.clear();
            return changed;
        }
        self.ensure_running(now);
        self.snap.retry = None;
        let live = self.snap.live_text.get_or_insert_with(String::new);
        if self.pending_break && !live.is_empty() && !live.ends_with("\n\n") {
            live.push_str(if live.ends_with('\n') { "\n" } else { "\n\n" });
        }
        self.pending_break = false;
        live.push_str(text);
        trim_live_markdown_head(live, LIVE_TEXT_CAP);
        self.running.clear();
        self.snap.thinking = None;
        self.snap.thinking_live = None;
        self.pending_thinking_break = false;
        self.snap.activity = None;
        self.snap.activities.clear();
        true
    }

    fn apply_thinking_delta(&mut self, text: &str, now: i64) -> bool {
        if text.is_empty() || self.straggler(now) { return false; }
        let mut changed = !is_open(&self.snap.turn) || self.snap.thinking.is_none();
        self.ensure_running(now);
        let cur = self.snap.thinking.get_or_insert_with(String::new);
        if cur.len() < THINKING_CAP {
            let before_len = cur.len();
            cur.push_str(text);
            if cur.len() > THINKING_CAP {
                let end = (0..=THINKING_CAP).rev().find(|i| cur.is_char_boundary(*i)).unwrap_or(0);
                cur.truncate(end);
            }
            changed |= cur.len() != before_len;
        }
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
            changed = true;
        }
        changed
    }

    /// 活跃回合实时工具时间线（ACP / Claude 原生 / Codex / Qwen / OpenCode）：
    /// 记录工具顺序、状态、流式输出尾段、ACP 结构化 diff 与子 Agent 归属；新回合 / 换会话 / 断连清空；返回 live_tools 是否有变化
    fn track_live_tool(&mut self, ev: &ChannelEvent, now: i64) -> bool {
        if !matches!(self.snap.kind, "acp" | "claude-native" | "codex" | "opencode" | "qwen") {
            return false;
        }
        match ev {
            ChannelEvent::ToolStart { call_id, name, input } => {
                let Some(id) = call_id.as_ref().filter(|s| !s.is_empty()) else { return false };
                let slim = slim_input(input);
                if let Some(existing) = self.snap.live_tools.iter_mut().find(|t| t.call_id == *id) {
                    let mut changed = false;
                    if name != "tool" && !name.trim().is_empty() && existing.name != *name {
                        existing.name = name.clone();
                        changed = true;
                    }
                    if !input.is_null() && existing.input != slim {
                        existing.input = slim;
                        changed = true;
                    }
                    changed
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
                    true
                }
            }
            ChannelEvent::ToolEnd { call_id } => {
                let Some(id) = call_id.as_ref() else { return false };
                if let Some(existing) = self.snap.live_tools.iter_mut().find(|t| t.call_id == *id) {
                    let mut changed = false;
                    if existing.status == "running" {
                        existing.status = "completed".into();
                        changed = true;
                    }
                    if existing.ended_at.is_none() {
                        existing.ended_at = Some(now);
                        changed = true;
                    }
                    changed
                } else {
                    false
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
                    return false;
                }
                let mut changed = false;
                let idx = match self.snap.live_tools.iter().position(|t| t.call_id == *call_id) {
                    Some(i) => i,
                    None => {
                        changed = true;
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
                    changed = true;
                }
                if let Some(n) = name.as_deref().filter(|s| !s.trim().is_empty() && *s != "tool") {
                    if entry.name != n {
                        entry.name = n.to_string();
                        changed = true;
                    }
                }
                if let Some(v) = input.as_ref().filter(|v| !v.is_null()) {
                    let slim = slim_input(v);
                    if entry.input != slim {
                        entry.input = slim;
                        changed = true;
                    }
                }
                if let Some(st) = status {
                    if entry.status != *st {
                        entry.status = (*st).into();
                        changed = true;
                    }
                    if matches!(*st, "completed" | "failed" | "cancelled") && entry.ended_at.is_none() {
                        entry.ended_at = Some(now);
                        changed = true;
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
                    changed = true;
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
                    let next_diff = Some(LiveToolDiffDto {
                        path: d.path.clone(),
                        old_text: d.old_text.as_deref().map(cap_str),
                        new_text: d.new_text.as_deref().map(cap_str),
                    });
                    if entry.diff != next_diff {
                        entry.diff = next_diff;
                        changed = true;
                    }
                }
                changed
            }
            _ => false,
        }
    }

    /// 「现在在做什么」：正在跑的工具与这一段思考摘要（回合状态与审批之外的另一条线，放在事件处理之后算——
    /// 回合开始会清空它们，开始事件要先开回合再登记）
    fn track_activity(&mut self, ev: &ChannelEvent, now: i64) {
        let mut running_changed = false;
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
                        running_changed = true;
                    }
                } else {
                    self.running.push((
                        call_id.clone(),
                        ActivityDto { name: name.clone(), input, started_at: now },
                    ));
                    running_changed = true;
                }
                // 想完了、动手了：这一段思考的摘要不再是「现在」
                self.snap.thinking = None;
                self.snap.thinking_live = None;
                self.pending_thinking_break = false;
            }
            ChannelEvent::ToolEnd { call_id } => {
                match call_id {
                    Some(id) => {
                        self.finished.insert(id.clone());
                        let before = self.running.len();
                        self.running.retain(|(c, _)| c.as_deref() != Some(id.as_str()));
                        running_changed = self.running.len() != before;
                    }
                    None => {
                        running_changed = self.running.pop().is_some();
                    }
                }
            }
            ChannelEvent::TurnEnd { .. } => {
                running_changed = !self.running.is_empty()
                    || self.snap.activity.is_some()
                    || !self.snap.activities.is_empty();
                self.running.clear();
                self.snap.thinking = None;
                self.snap.thinking_live = None;
                self.pending_thinking_break = false;
            }
            _ => {}
        }
        if running_changed {
            self.snap.activity = self.running.last().map(|(_, a)| a.clone());
            let keep_from = self.running.len().saturating_sub(ACTIVITIES_CAP);
            self.snap.activities = self.running[keep_from..].iter().map(|(_, a)| a.clone()).collect();
        }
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
                self.snap.mcp_startup.clear();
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
                    self.snap.mcp_startup.clear();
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
                                if cmd.description.is_none() { cmd.description = prev.description.clone(); }
                                if cmd.input_hint.is_none() { cmd.input_hint = prev.input_hint.clone(); }
                            }
                        }
                    }
                }
                self.snap.commands = cmds;
            }
            ChannelEvent::Plan(entries) => { self.snap.plan = entries; }
            ChannelEvent::McpStartup { name, status } => {
                self.snap.mcp_startup.insert(name, status);
            }
            ChannelEvent::Usage(usage) => { self.snap.usage = Some(usage); }
            ChannelEvent::TextDelta(_)
            | ChannelEvent::TextBreak
            | ChannelEvent::LiveToolPatch { .. }
            | ChannelEvent::ThinkingDelta(_)
            | ChannelEvent::ThinkingBreak
            | ChannelEvent::ThinkingPartBreak => {}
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
    outbound_owned(snap.clone())
}

fn outbound_owned(mut out: ChannelSnapshot) -> ChannelSnapshot {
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
        "question.asked" => {
            let id = p.get("id").and_then(Value::as_str).map(String::from);
            let asked = ask::from_questions(Value::Null, ask::Shape::OpenCode, &p["questions"]).filter(|_| id.is_some());
            out.push(ChannelEvent::ApprovalAsked {
                request_id: id.clone(), call_id: None, name: Some("question".into()), input: p.clone(),
                replyable: asked.is_some(), detail: None,
            });
            if let (Some(request_id), Some(a)) = (id, asked) {
                out.push(ChannelEvent::ApprovalQuestions { request_id, questions: a.questions });
            }
        }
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
    asks: Mutex<HashMap<String, ask::PendingAsk>>,
    sidecar_pid: Mutex<Option<u32>>,
    dir: Option<PathBuf>,
}

fn registry() -> &'static Mutex<HashMap<String, Arc<Channel>>> {
    static REG: OnceLock<Mutex<HashMap<String, Arc<Channel>>>> = OnceLock::new();
    REG.get_or_init(Default::default)
}

use crate::util::now_ms;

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
    pub(crate) fn set_acp_mcp_servers(&mut self, servers: Value) {
        if let Some(ref mut acp_prep) = self.acp {
            acp_prep.mcp_servers = servers;
        }
    }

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

use crate::util::sha256_hex;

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
        asks: Mutex::default(),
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
        let flush_once = || {
            // 锁内只做内存克隆，把正则/敏感词脱敏放到锁外执行，避免推送快照时阻塞流式事件入队
            let raw = ch.tracker.lock().ok().map(|t| t.snap.clone());
            if let Some(raw) = raw {
                sink(&ch.ui_tab(), Some(outbound_owned(raw)));
            }
        };
        while !ch.stop.load(Ordering::Acquire) {
            if ch.dirty.swap(false, Ordering::AcqRel) {
                flush_once();
            }
            std::thread::sleep(EMIT_INTERVAL);
        }
        // 关闭前若还有刚写入的快照（如子进程秒退触发的 NativeFallback），先推最后一次再发 None
        if ch.dirty.swap(false, Ordering::AcqRel) {
            flush_once();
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
    let client = match crate::net::client(crate::net::Route::Loopback, None) {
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
    let Ok(client) = crate::net::client(crate::net::Route::Loopback, None) else {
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

/// 同 `close_for_pty`，并把接管的 sidecar PID 与异步收尾线程交回给调用方，
/// 让 `pty.rs` 避免对同一个无头服务重复发信号，并等服务退出后再关闭 Run。
pub(crate) fn close_for_pty_handle(pty_id: &str) -> (Option<u32>, Option<std::thread::JoinHandle<()>>) {
    close_channel(pty_id)
}

/// 收旁路；返回接管的 sidecar PID 与收尾线程（先优雅终止进程树再删旁路目录与 PID 文件，
/// 应用退出时等它收完防止 macOS/Windows 残留）
fn close_channel(pty_id: &str) -> (Option<u32>, Option<std::thread::JoinHandle<()>>) {
    crate::main_chat_actions::cleanup_mcp_lease_for_pty(pty_id);
    let Some(ch) = registry().lock().ok().and_then(|mut r| r.remove(pty_id)) else {
        return (None, None);
    };
    ch.stop.store(true, Ordering::Release);
    if let Ok(mut r) = ch.replier.lock() {
        if let Some(Replier::Codex { stream } | Replier::Acp { stream }) = r.take() {
            if let Ok(s) = stream.lock() {
                let _ = s.shutdown(std::net::Shutdown::Both);
            }
        }
    }
    let pid = ch.sidecar_pid.lock().ok().and_then(|mut p| p.take());
    let dir = ch.dir.clone();
    if pid.is_none() && dir.is_none() {
        return (None, None);
    }
    let handle = std::thread::spawn(move || {
        if let Some(pid) = pid {
            crate::pty::terminate_process_tree(pid, crate::pty::GRACEFUL_STOP_TIMEOUT);
        }
        if let Some(dir) = dir {
            for _ in 0..10 {
                if std::fs::remove_dir_all(&dir).is_ok() || !dir.exists() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        }
    });
    (pid, Some(handle))
}

/// 应用退出
pub(crate) fn shutdown_all() {
    let ids: Vec<String> = registry()
        .lock()
        .map(|r| r.keys().cloned().collect())
        .unwrap_or_default();
    let pending: Vec<_> = ids.iter().filter_map(|id| close_channel(id).1).collect();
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
    let response = crate::net::client(crate::net::Route::Loopback, Some(Duration::from_secs(5)))?
        .post(url)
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
            crate::net::client(crate::net::Route::Loopback, Some(Duration::from_secs(10)))?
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
#[cfg(test)]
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
        crate::net::client(crate::net::Route::Loopback, Some(Duration::from_secs(10)))?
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
    if let Some(done) = ask::try_reply(&ch, &request_id, &decision, answers).await {
        return done;
    }
    let allow = matches!(decision.as_str(), "allow" | "allow_always");
    let always = decision == "allow_always";
    let is_codex_choice = decision.starts_with("codex:");
    let is_acp_choice = decision.starts_with(acp::CHOICE_PREFIX);
    if !allow && decision != "deny" && !is_codex_choice && !is_acp_choice {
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
    if (is_codex_choice && !matches!(plan, Plan::Codex(_))) || (is_acp_choice && !matches!(plan, Plan::Acp)) {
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
            let client = crate::net::client(crate::net::Route::Loopback, Some(Duration::from_secs(5)))?;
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
            let resp = crate::net::client(crate::net::Route::Loopback, Some(Duration::from_secs(5)))?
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
            // MCP 工具审批的选项里存的就是整个回包，其余的只存 decision
            let whole = pending.method == "mcpServer/elicitation/request";
            if !whole && !pending.method.ends_with("requestApproval") {
                return Err("这类请求请在终端里回答".into());
            }
            let resolved = codex_resolve_decision(&pending, &decision)?;
            let result = if whole { resolved } else { json!({ "decision": resolved }) };
            ws_send(&stream, &json!({ "jsonrpc": "2.0", "id": pending.rpc_id, "result": result }))?;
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
                                    thinking_tokens: None,
                                    rate_limit: None,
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
                                    thinking_tokens: None,
                                    rate_limit: None,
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
                                    thinking_tokens: None,
                                    rate_limit: None,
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
                                    thinking_tokens: None,
                                    rate_limit: None,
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
mod tests;
#[cfg(test)]
#[path = "chat_channel/e2e_tests.rs"]
mod e2e;
