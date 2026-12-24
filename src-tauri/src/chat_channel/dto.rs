//! 聊天层旁路快照：前端 `src/chat-channel.ts` 读的形状（自 chat_channel.rs 拆出，2026-12-24）。

use super::extras::NativeExtrasDto;
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;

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
    /// 子 Agent 要的审批：是哪一个（它的任务名）；主对话自己要的没有
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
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
    /// 此刻的权限档 discuss | ask | auto | full（ACP 家：CLI 自己换了模式也跟得上）；没报或对不上为 None
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tier: Option<&'static str>,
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
    /// 各家原生通道多给的：后台任务等（extras.rs）
    pub extras: NativeExtrasDto,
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
