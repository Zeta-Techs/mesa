//! 原生通道多给的东西（2026-12-24）：后台任务的真实状态与停止、过载重试、压缩过程。
//!
//! 各家的名字和形状都不一样，这里统一成 `NativeExtrasDto`（快照的 `extras`）。本机假网关实测：
//! - Claude Code 2.1.357：`system` 消息 `background_tasks_changed`（眼下在跑的全部）、`task_started`、`task_updated`、
//!   `task_notification`；停止 = 控制请求 `stop_task`。重试 `api_retry`；压缩 `status: compacting` → `compact_boundary`。
//! - Grok Build 1.0.116：`_x.ai/session_notification` 的 `background_tasks`（整张表）与 `retry_state`；停止 `_x.ai/task/kill`。
//! - CodeBuddy Code 2.191.5：声明 `_meta["codebuddy.ai"].terminalOutput` 后发 `terminal_update`；
//!   停止 `_codebuddy.ai/session/cancelBackgroundTask`。
//! - Qwen Code 0.31.0、Codex 0.180.0 不主动通知，要自己问（`poll_tasks`）：`qwen/status/session/tasks`、
//!   `thread/backgroundTerminals/list`。
//! - Kimi、OpenCode、Antigravity、Gemini 没有这类接口，右栏照旧从工具参数和结果里推断。

use super::goal::GoalDto;
use super::session_options::SessionOptionDto;
use super::*;
use std::collections::BTreeMap;

/// 任务表最多留几条（结束得早的先丢）
const TASKS_CAP: usize = 60;
/// 问一次状态的间隔：只在还有任务在跑时接着问
const POLL_INTERVAL: Duration = Duration::from_secs(3);
const CALL_TIMEOUT: Duration = Duration::from_secs(8);

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NativeExtrasDto {
    /// 后台任务（命令 / 子 Agent）的真实状态
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tasks: Vec<BackgroundTaskDto>,
    /// CLI 自己给的会话选项（session_options.rs）
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<SessionOptionDto>,
    /// 模型 id → 附注（CodeBuddy 的积分倍率）
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub model_notes: BTreeMap<String, String>,
    /// CLI 猜的下一句（Qwen）；新一轮开始就清
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggestion: Option<String>,
    /// 正在盯的目标（goal.rs）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub goal: Option<GoalDto>,
    /// 生成中能不能插话（steer.rs）
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub can_steer: bool,
    /// 这段对话退回过几次：前端看它变了就整份重读
    #[serde(skip_serializing_if = "is_zero")]
    pub rewinds: u32,
    /// 对话进行中推来的套餐额度（只有变了的窗口）
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub quota: Vec<crate::subscription_quota::PlanQuotaWindowDto>,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundTaskDto {
    pub id: String,
    /// 起它的那次工具调用：右栏按它并进同一行
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_use_id: Option<String>,
    /// command | agent
    pub kind: &'static str,
    pub title: String,
    /// 命令原文
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// running | completed | failed | cancelled
    pub status: &'static str,
    /// CLI 给的收尾说明
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    /// false = 前台那一步（占着回合），只用来给它一个停止按钮，结束就从表里去掉
    pub background: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<i64>,
    /// CLI 自己的类别原文（Qwen 停止时要带回去）
    #[serde(skip)]
    pub source_kind: String,
}

/// 一条任务的增量：没带的字段保持原样
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct TaskPatch {
    pub(super) id: String,
    pub(super) tool_use_id: Option<String>,
    pub(super) kind: Option<&'static str>,
    pub(super) title: Option<String>,
    pub(super) detail: Option<String>,
    pub(super) status: Option<&'static str>,
    pub(super) output: Option<String>,
    pub(super) background: Option<bool>,
    pub(super) started_at: Option<i64>,
    pub(super) ended_at: Option<i64>,
    pub(super) source_kind: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum ExtrasPatch {
    Task(TaskPatch),
    /// 眼下在跑的全部：表里原来在跑、这次没列的就是结束了（具体结果由随后的通知改）
    Running(Vec<TaskPatch>),
    /// CLI 给的整张表（含已经结束的）
    Tasks(Vec<TaskPatch>),
    Options { options: Vec<SessionOptionDto>, model_notes: BTreeMap<String, String> },
    OptionValue { id: String, value: String },
    Suggestion(Option<String>),
    Goal(Option<GoalDto>),
    CanSteer(bool),
    Rewound,
    Quota(Vec<crate::subscription_quota::PlanQuotaWindowDto>),
}

impl NativeExtrasDto {
    /// 换了一段会话（如 /clear）：进程没换，选项照旧
    pub(super) fn new_session(&mut self) {
        self.tasks.clear();
        self.suggestion = None;
        self.goal = None;
    }

    pub(super) fn apply(&mut self, patch: ExtrasPatch, now: i64) {
        match patch {
            ExtrasPatch::Options { options, model_notes } => {
                self.options = options;
                self.model_notes = model_notes;
            }
            ExtrasPatch::OptionValue { id, value } => {
                if let Some(o) = self.options.iter_mut().find(|o| o.id == id) {
                    o.value = value;
                }
            }
            ExtrasPatch::Suggestion(s) => self.suggestion = s,
            ExtrasPatch::Goal(g) => self.goal = g,
            ExtrasPatch::Quota(list) => {
                self.quota.retain(|w| !list.iter().any(|n| n.window == w.window));
                self.quota.extend(list);
            }
            ExtrasPatch::CanSteer(on) => self.can_steer = on,
            ExtrasPatch::Rewound => {
                self.rewinds += 1;
                self.suggestion = None;
            }
            ExtrasPatch::Task(p) => self.upsert(p, now),
            ExtrasPatch::Tasks(list) => list.into_iter().for_each(|p| self.upsert(p, now)),
            ExtrasPatch::Running(list) => {
                for t in &mut self.tasks {
                    if t.background && t.status == "running" && !list.iter().any(|p| p.id == t.id) {
                        t.status = "completed";
                        t.ended_at = Some(now);
                    }
                }
                list.into_iter().for_each(|p| self.upsert(p, now));
            }
        }
        self.tasks.retain(|t| t.background || t.status == "running");
        while self.tasks.len() > TASKS_CAP {
            let at = self.tasks.iter().position(|t| t.status != "running").unwrap_or(0);
            self.tasks.remove(at);
        }
    }

    fn upsert(&mut self, p: TaskPatch, now: i64) {
        let at = self.tasks.iter().position(|t| t.id == p.id).unwrap_or_else(|| {
            self.tasks.push(BackgroundTaskDto {
                id: p.id.clone(),
                kind: "command",
                status: "running",
                background: true,
                started_at: Some(now),
                ..Default::default()
            });
            self.tasks.len() - 1
        });
        let t = &mut self.tasks[at];
        t.tool_use_id = p.tool_use_id.or(t.tool_use_id.take());
        t.kind = p.kind.unwrap_or(t.kind);
        t.title = p.title.unwrap_or(std::mem::take(&mut t.title));
        t.detail = p.detail.or(t.detail.take());
        t.output = p.output.or(t.output.take());
        t.background = p.background.unwrap_or(t.background);
        t.started_at = p.started_at.or(t.started_at);
        t.source_kind = p.source_kind.unwrap_or(std::mem::take(&mut t.source_kind));
        if let Some(status) = p.status {
            t.status = status;
            t.ended_at = if status == "running" { None } else { p.ended_at.or(t.ended_at).or(Some(now)) };
        }
    }
}

fn text(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(String::from)
}

/// 出站前脱敏限长（任务名、命令、收尾说明都可能带密钥）
fn clean(raw: &str, max: usize) -> String {
    let safe = crate::sessions::redact_sensitive_text(raw.trim());
    if safe.chars().count() <= max {
        return safe;
    }
    safe.chars().take(max).chain(['…']).collect()
}

fn clean_at(v: &Value, key: &str, max: usize) -> Option<String> {
    text(v, key).map(|s| clean(&s, max))
}

fn status_of(raw: &str) -> &'static str {
    match raw {
        "completed" | "success" | "succeeded" | "done" | "exited" => "completed",
        "failed" | "error" | "timed_out" | "timeout" => "failed",
        "killed" | "stopped" | "cancelled" | "canceled" | "aborted" => "cancelled",
        _ => "running",
    }
}

fn kind_of(raw: &str) -> &'static str {
    if raw.contains("agent") { "agent" } else { "command" }
}

fn iso_ms(v: &Value, key: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(v.get(key)?.as_str()?).ok().map(|t| t.timestamp_millis())
}

fn one(patch: ExtrasPatch) -> Vec<ChannelEvent> {
    vec![ChannelEvent::Extras(patch)]
}

// ===== 重试与压缩的说法 =====

/// 「服务繁忙（529），第 2/10 次重试，约 5 秒后」
fn retry_text(status: Option<i64>, error: &str, attempt: i64, max: i64, delay_ms: Option<i64>) -> String {
    let lower = error.to_lowercase();
    let why = match status {
        Some(429) => "请求太频繁".to_string(),
        Some(529 | 503) => "服务繁忙".to_string(),
        Some(500..=599) => "服务出错".to_string(),
        _ if lower.contains("overloaded") => "服务繁忙".to_string(),
        _ if lower.contains("rate_limit") || lower.contains("rate limit") => "请求太频繁".to_string(),
        _ => "连接出错".to_string(),
    };
    let code = status.map(|s| format!("（{s}）")).unwrap_or_default();
    let times = if max > 0 { format!("第 {attempt}/{max} 次重试") } else { format!("第 {attempt} 次重试") };
    let wait = match delay_ms {
        Some(ms) if ms >= 1000 => format!("，约 {} 秒后", (ms + 500) / 1000),
        _ => String::new(),
    };
    format!("{why}{code}，{times}{wait}")
}

fn tokens_text(n: u64) -> String {
    if n >= 10_000 { format!("{:.1} 万", n as f64 / 10_000.0) } else { n.to_string() }
}

/// 「已自动压缩上下文：18.2 万 → 2587 token」
fn compact_text(auto: bool, pre: Option<u64>, post: Option<u64>) -> String {
    let head = if auto { "已自动压缩上下文" } else { "已压缩上下文" };
    match (pre, post) {
        (Some(a), Some(b)) => format!("{head}：{} → {} token", tokens_text(a), tokens_text(b)),
        (Some(a), None) => format!("{head}：压缩前 {} token", tokens_text(a)),
        _ => head.to_string(),
    }
}

const COMPACTING: &str = "正在压缩上下文…";

// ===== 各家的通知 → 事件（纯函数） =====

/// Claude 双向 stream-json 的 `system` 消息；不归这里管的返回空
pub(super) fn claude_system(msg: &Value) -> Vec<ChannelEvent> {
    let task = |v: &Value| -> Option<TaskPatch> {
        let kind = text(v, "task_type");
        Some(TaskPatch {
            id: text(v, "task_id")?,
            tool_use_id: text(v, "tool_use_id"),
            kind: kind.as_deref().map(kind_of),
            title: clean_at(v, "description", 160),
            started_at: v.get("start_time").and_then(Value::as_i64),
            ..Default::default()
        })
    };
    match msg.get("subtype").and_then(Value::as_str) {
        Some("background_tasks_changed") => {
            let list = msg.get("tasks").and_then(Value::as_array).map(|a| a.iter().filter_map(task).collect());
            one(ExtrasPatch::Running(list.unwrap_or_default()))
        }
        Some("task_started") => task(msg)
            .map(|p| TaskPatch {
                background: Some(msg.get("is_backgrounded").and_then(Value::as_bool) != Some(false)),
                status: Some("running"),
                ..p
            })
            .map(|p| one(ExtrasPatch::Task(p)))
            .unwrap_or_default(),
        Some("task_updated") => {
            let patch = msg.get("patch").unwrap_or(&Value::Null);
            let Some(id) = text(msg, "task_id") else { return Vec::new() };
            one(ExtrasPatch::Task(TaskPatch {
                id,
                status: text(patch, "status").map(|s| status_of(&s)),
                background: patch.get("is_backgrounded").and_then(Value::as_bool),
                ended_at: patch.get("end_time").and_then(Value::as_i64),
                ..Default::default()
            }))
        }
        Some("task_notification") => task(msg)
            .map(|p| TaskPatch {
                title: None,
                status: text(msg, "status").map(|s| status_of(&s)),
                output: clean_at(msg, "summary", 2000),
                ..p
            })
            .map(|p| one(ExtrasPatch::Task(p)))
            .unwrap_or_default(),
        Some("api_retry") => {
            let int = |k: &str| msg.get(k).and_then(Value::as_i64);
            let error = text(msg, "error").unwrap_or_default();
            vec![ChannelEvent::Retrying(retry_text(
                int("error_status"),
                &error,
                int("attempt").unwrap_or(1),
                int("max_retries").unwrap_or(0),
                int("retry_delay_ms"),
            ))]
        }
        Some("status") => {
            let mut out = Vec::new();
            let compacting = msg.get("status").and_then(Value::as_str) == Some("compacting");
            out.push(ChannelEvent::StatusLine(compacting.then(|| COMPACTING.to_string())));
            if msg.get("compact_result").and_then(Value::as_str) == Some("failed") {
                let why = clean_at(msg, "compact_error", 200).map(|e| format!("：{e}")).unwrap_or_default();
                out.push(ChannelEvent::Notice(format!("压缩没有完成{why}")));
            }
            out
        }
        Some("compact_boundary") => {
            let meta = msg.get("compact_metadata").unwrap_or(&Value::Null);
            let n = |k: &str| meta.get(k).and_then(Value::as_u64);
            let auto = meta.get("trigger").and_then(Value::as_str) == Some("auto");
            vec![
                ChannelEvent::StatusLine(None),
                ChannelEvent::Notice(compact_text(auto, n("pre_tokens"), n("post_tokens"))),
            ]
        }
        _ => Vec::new(),
    }
}

/// 推来的额度变化；没有可用的窗口就不发
pub(super) fn quota(windows: Vec<crate::subscription_quota::PlanQuotaWindowDto>) -> Option<ChannelEvent> {
    (!windows.is_empty()).then(|| ChannelEvent::Extras(ExtrasPatch::Quota(windows)))
}

/// ACP 家在标准之外自己发的通知
pub(super) fn acp_notification(method: &str, p: &Value) -> Vec<ChannelEvent> {
    let int = |v: &Value, k: &str| v.get(k).and_then(Value::as_i64);
    match method {
        "_x.ai/session_notification" => {
            let u = p.get("update").unwrap_or(&Value::Null);
            match u.get("sessionUpdate").and_then(Value::as_str) {
                Some("background_tasks") => {
                    let list = u.get("tasks").and_then(Value::as_array).map(|a| a.iter().filter_map(grok_task).collect());
                    one(ExtrasPatch::Tasks(list.unwrap_or_default()))
                }
                Some("retry_state") if u.get("type").and_then(Value::as_str) == Some("retrying") => {
                    let reason = text(u, "reason").unwrap_or_default();
                    // 「API error (status 529 …)」：状态码只写在原因里
                    let status = reason.split("status ").nth(1).and_then(|s| s.get(..3)).and_then(|s| s.parse().ok());
                    let (n, max) = (int(u, "attempt").unwrap_or(1), int(u, "max_retries").unwrap_or(0));
                    vec![ChannelEvent::Retrying(retry_text(status, &reason, n, max, None))]
                }
                _ => Vec::new(),
            }
        }
        "qwen/notify/session/retry-status" if p.get("active").and_then(Value::as_bool) == Some(true) => {
            vec![ChannelEvent::Retrying(retry_text(
                int(p, "statusCode"),
                &text(p, "errorMessage").unwrap_or_default(),
                int(p, "attempt").unwrap_or(1),
                int(p, "maxRetries").unwrap_or(0),
                int(p, "delayMs"),
            ))]
        }
        "qwen/notify/session/prompt-suggestion" => one(ExtrasPatch::Suggestion(clean_at(p, "suggestion", 400))),
        _ => Vec::new(),
    }
}

fn grok_task(v: &Value) -> Option<TaskPatch> {
    let command = clean_at(v, "command", 2000);
    let raw = text(v, "status").unwrap_or_default();
    // 被停掉的它报 failed + signal: killed
    let killed = text(v, "signal").is_some_and(|s| s == "killed");
    Some(TaskPatch {
        id: text(v, "task_id")?,
        kind: text(v, "kind").as_deref().map(kind_of),
        title: clean_at(v, "description", 160).or_else(|| command.as_deref().map(|c| clean(c, 160))),
        detail: command,
        status: Some(if killed { "cancelled" } else { status_of(&raw) }),
        background: Some(true),
        output: v.get("exit_code").and_then(Value::as_i64).filter(|c| *c != 0).map(|c| format!("退出码 {c}")),
        started_at: iso_ms(v, "started_at"),
        ended_at: iso_ms(v, "ended_at"),
        ..Default::default()
    })
}

/// `session/update` 里与后台任务有关的（CodeBuddy 的 terminal_update、起后台任务那次工具调用的结果）；标准更新仍由 map_update 管
pub(super) fn acp_update(update: &Value) -> Vec<ChannelEvent> {
    match update.get("sessionUpdate").and_then(Value::as_str) {
        Some("terminal_update") => {
            let Some(id) = text(update, "terminalId") else { return Vec::new() };
            let command = clean_at(update, "command", 2000);
            let exit = update.get("exitStatus").filter(|v| !v.is_null());
            let code = exit.and_then(|e| e.get("exitCode")).and_then(Value::as_i64);
            let by_user = update.pointer("/_meta/codebuddy.ai/end/reason").and_then(Value::as_str) == Some("cancelled-by-user");
            one(ExtrasPatch::Task(TaskPatch {
                id,
                // 开始那条不说是不是后台：先当前台，工具结果里说了在后台跑再改
                background: command.is_some().then_some(false),
                title: command.as_deref().map(|c| clean(c, 160)),
                detail: command,
                status: exit.map(|_| match code {
                    _ if by_user => "cancelled",
                    Some(0) => "completed",
                    _ => "failed",
                }),
                output: code.filter(|c| *c != 0 && !by_user).map(|c| format!("退出码 {c}")),
                ..Default::default()
            }))
        }
        Some("tool_call_update") => {
            let started = update.pointer("/rawOutput/text").and_then(Value::as_str).unwrap_or("");
            if !started.starts_with("Status: Running in background") {
                return Vec::new();
            }
            let terminal = update.get("content").and_then(Value::as_array).and_then(|a| a.iter().find_map(|c| text(c, "terminalId")));
            terminal
                .map(|id| {
                    one(ExtrasPatch::Task(TaskPatch {
                        id,
                        tool_use_id: text(update, "toolCallId"),
                        background: Some(true),
                        ..Default::default()
                    }))
                })
                .unwrap_or_default()
        }
        _ => Vec::new(),
    }
}

/// Qwen `qwen/status/session/tasks` 的回包
fn qwen_tasks(r: &Value) -> Vec<TaskPatch> {
    let Some(list) = r.get("tasks").and_then(Value::as_array) else { return Vec::new() };
    list.iter()
        .filter_map(|v| {
            let kind = text(v, "kind").unwrap_or_default();
            Some(TaskPatch {
                id: text(v, "id")?,
                tool_use_id: text(v, "toolUseId"),
                kind: Some(kind_of(&kind)),
                title: clean_at(v, "label", 160).or_else(|| clean_at(v, "description", 160)),
                detail: clean_at(v, "command", 2000),
                status: Some(status_of(&text(v, "status").unwrap_or_default())),
                background: Some(true),
                started_at: v.get("startTime").and_then(Value::as_i64),
                source_kind: Some(kind),
                ..Default::default()
            })
        })
        .collect()
}

/// Codex `thread/backgroundTerminals/list` 的回包：只列还在跑的
fn codex_tasks(r: &Value) -> Vec<TaskPatch> {
    let Some(list) = r.get("data").and_then(Value::as_array) else { return Vec::new() };
    list.iter()
        .filter_map(|v| {
            let command = clean_at(v, "command", 2000);
            Some(TaskPatch {
                id: text(v, "processId")?,
                tool_use_id: text(v, "itemId"),
                title: command.as_deref().map(|c| clean(c, 160)),
                detail: command,
                status: Some("running"),
                background: Some(true),
                ..Default::default()
            })
        })
        .collect()
}

// ===== 主动问与停止 =====

/// 这条通道现在接的是哪家（Claude 原生与 Codex 各有自己的状态，其余看 ACP）
pub(super) fn agent_of(ch: &Channel) -> String {
    ch.tracker.lock().map(|t| t.snap.agent.clone()).unwrap_or_default()
}

pub(super) fn acp_session(ch: &Channel) -> Result<String, String> {
    ch.acp.lock().map_err(|_| "实时通道已关闭")?.session.clone().ok_or_else(|| "还没开好这段对话".into())
}

/// 发 ACP 扩展请求，取 result（Grok 的扩展方法外面还包了一层 result）
pub(super) fn acp_call(ch: &Channel, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
    let reply = acp::call(ch, method, params, timeout)?;
    if let Some(e) = reply.get("error") {
        let why = e.get("message").and_then(Value::as_str).unwrap_or("这家拒绝了这次请求");
        return Err(crate::sessions::redact_sensitive_text(why));
    }
    let r = reply.get("result").cloned().unwrap_or(Value::Null);
    Ok(match r.get("result") {
        Some(inner) if inner.is_object() => inner.clone(),
        _ => r,
    })
}

/// 问一次任务表；None = 这家会自己通知，或没有这个接口
fn fetch_tasks(ch: &Channel) -> Option<ExtrasPatch> {
    match agent_of(ch).as_str() {
        "qwen" => {
            let sid = acp_session(ch).ok()?;
            acp_call(ch, "qwen/status/session/tasks", json!({ "sessionId": sid }), CALL_TIMEOUT).ok().map(|r| ExtrasPatch::Tasks(qwen_tasks(&r)))
        }
        "codex" => {
            let r = codex_request(ch, "thread/backgroundTerminals/list", |t| json!({ "threadId": t })).ok()?;
            let mut list = codex_tasks(&r);
            // 这张表只有命令；还在跑的子 Agent 另有自己的起止通知，别当成已经没了
            let st = ch.codex.lock().ok()?;
            let agents = st.children.ids().filter(|(_, c)| c.turn.is_some());
            list.extend(agents.map(|(id, _)| TaskPatch { id: id.clone(), kind: Some("agent"), ..Default::default() }));
            Some(ExtrasPatch::Running(list))
        }
        _ => None,
    }
}

fn has_running(ch: &Channel) -> bool {
    ch.tracker.lock().is_ok_and(|t| t.snap.extras.tasks.iter().any(|t| t.background && t.status == "running"))
}

/// 每轮结束后问一次任务表；还有在跑的就隔几秒接着问，都结束了停。只对要自己问的两家做事
pub(super) fn poll_tasks(ch: &Arc<Channel>) {
    if !matches!(agent_of(ch).as_str(), "qwen" | "codex") || ch.polling.swap(true, Ordering::AcqRel) {
        return;
    }
    let ch = ch.clone();
    std::thread::spawn(move || {
        while !ch.stop.load(Ordering::Acquire) {
            let Some(patch) = fetch_tasks(&ch) else { break };
            // 没起过后台任务就别推空表
            if has_running(&ch) || !matches!(&patch, ExtrasPatch::Running(l) | ExtrasPatch::Tasks(l) if l.is_empty()) {
                feed(&ch, one(patch));
            }
            if !has_running(&ch) {
                break;
            }
            std::thread::sleep(POLL_INTERVAL);
        }
        ch.polling.store(false, Ordering::Release);
    });
}

fn stop_task(ch: &Arc<Channel>, id: &str) -> Result<(), String> {
    let source_kind = ch
        .tracker
        .lock()
        .map_err(|_| "实时通道已关闭")?
        .snap
        .extras
        .tasks
        .iter()
        .find(|t| t.id == id)
        .map(|t| t.source_kind.clone())
        .ok_or("这个任务已经不在了")?;
    match agent_of(ch).as_str() {
        // 状态由随后的通知改
        "claude-code" => claude_native::call_control(ch, json!({ "subtype": "stop_task", "task_id": id })).map(|_| ()),
        "grok" => {
            let r = acp_call(ch, "_x.ai/task/kill", json!({ "sessionId": acp_session(ch)?, "taskId": id }), CALL_TIMEOUT)?;
            match r.get("outcome").and_then(Value::as_str) {
                Some("not_found") => Err("这个任务已经结束了".into()),
                _ => Ok(()),
            }
        }
        "codebuddy" => {
            let params = json!({ "sessionId": acp_session(ch)?, "terminalId": id });
            let r = acp_call(ch, "_codebuddy.ai/session/cancelBackgroundTask", params, CALL_TIMEOUT)?;
            match r.get("outcome").and_then(Value::as_str) {
                Some("cancel_failed") => Err("CodeBuddy 没能停下这个任务".into()),
                Some("not_found" | "already_exited") => {
                    feed(ch, one(ExtrasPatch::Task(TaskPatch { id: id.into(), status: Some("completed"), ..Default::default() })));
                    Ok(())
                }
                _ => Ok(()),
            }
        }
        "qwen" => {
            let params = json!({ "sessionId": acp_session(ch)?, "taskId": id, "taskKind": source_kind });
            acp_call(ch, "qwen/control/session/task/cancel", params, CALL_TIMEOUT)?;
            feed(ch, one(ExtrasPatch::Task(TaskPatch { id: id.into(), status: Some("cancelled"), ..Default::default() })));
            Ok(())
        }
        "codex" => {
            let turn = ch.codex.lock().ok().and_then(|st| st.children.get(id)?.turn.clone());
            if let Some(turn) = turn {
                // 子 Agent：停它自己那一轮，收尾由随后的通知改
                return codex_request(ch, "turn/interrupt", |_| json!({ "threadId": id, "turnId": turn })).map(|_| ());
            }
            codex_request(ch, "thread/backgroundTerminals/terminate", |t| json!({ "threadId": t, "processId": id }))?;
            feed(ch, one(ExtrasPatch::Task(TaskPatch { id: id.into(), status: Some("cancelled"), ..Default::default() })));
            Ok(())
        }
        _ => Err("这家不支持单独停一个后台任务".into()),
    }
}

/// 停掉一个后台任务（右栏「停止」）
#[tauri::command]
pub async fn chat_channel_stop_task(tab_id: String, task_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ch = channel_for_tab(&tab_id).ok_or("实时通道不可用，请到终端停止")?;
        stop_task(&ch, &task_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn apply(list: Vec<ChannelEvent>, x: &mut NativeExtrasDto, now: i64) {
        for ev in list {
            if let ChannelEvent::Extras(p) = ev {
                x.apply(p, now);
            }
        }
    }

    /// 2.1.357 实录：起后台命令 → 停掉。先从「在跑的」里消失，再由通知写成「已停止」
    #[test]
    fn claude_background_task_runs_until_its_notification() {
        let mut x = NativeExtrasDto::default();
        let sys = |v: Value| claude_system(&v);
        apply(sys(json!({ "subtype": "background_tasks_changed", "tasks": [{ "task_id": "b1", "task_type": "local_bash", "description": "bg", "start_time": 5 }] })), &mut x, 10);
        apply(sys(json!({ "subtype": "task_started", "task_id": "b1", "tool_use_id": "t1", "description": "bg", "is_backgrounded": true, "task_type": "local_bash" })), &mut x, 11);
        let t = &x.tasks[0];
        assert_eq!((t.tool_use_id.as_deref(), t.kind, t.status, t.started_at, t.background), (Some("t1"), "command", "running", Some(5), true));
        apply(sys(json!({ "subtype": "background_tasks_changed", "tasks": [] })), &mut x, 20);
        assert_eq!(x.tasks[0].status, "completed");
        apply(sys(json!({ "subtype": "task_updated", "task_id": "b1", "patch": { "status": "killed", "end_time": 19 } })), &mut x, 21);
        apply(sys(json!({ "subtype": "task_notification", "task_id": "b1", "tool_use_id": "t1", "status": "stopped", "summary": "bg" })), &mut x, 22);
        assert_eq!((x.tasks[0].status, x.tasks[0].ended_at, x.tasks[0].output.as_deref()), ("cancelled", Some(19), Some("bg")));
    }

    /// 前台子 Agent 只在跑的时候留着（给停止按钮用），结束就去掉；转到后台后照后台任务算
    #[test]
    fn foreground_agent_leaves_the_table_when_it_ends() {
        let start = json!({ "subtype": "task_started", "task_id": "a1", "tool_use_id": "t9", "description": "look", "is_backgrounded": false, "task_type": "local_agent" });
        let done = json!({ "subtype": "task_notification", "task_id": "a1", "status": "completed" });
        let mut x = NativeExtrasDto::default();
        apply(claude_system(&start), &mut x, 1);
        assert_eq!((x.tasks[0].kind, x.tasks[0].background), ("agent", false));
        // 「在跑的后台任务」里没有它，不等于它结束了
        apply(claude_system(&json!({ "subtype": "background_tasks_changed", "tasks": [] })), &mut x, 2);
        assert_eq!(x.tasks[0].status, "running");
        apply(claude_system(&done), &mut x, 3);
        assert!(x.tasks.is_empty());
        apply(claude_system(&start), &mut x, 4);
        apply(claude_system(&json!({ "subtype": "task_updated", "task_id": "a1", "patch": { "is_backgrounded": true } })), &mut x, 5);
        apply(claude_system(&done), &mut x, 6);
        assert_eq!((x.tasks.len(), x.tasks[0].status), (1, "completed"));
    }

    #[test]
    fn grok_and_codebuddy_report_exit_and_user_stop() {
        let mut x = NativeExtrasDto::default();
        let n = |status: &str, extra: Value| {
            let mut t = json!({ "task_id": "g1", "command": "sleep 9", "description": "等一下", "kind": "bash", "status": status, "started_at": "2026-12-24T03:11:09.615351+00:00" });
            t.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            acp_notification("_x.ai/session_notification", &json!({ "update": { "sessionUpdate": "background_tasks", "tasks": [t] } }))
        };
        apply(n("running", json!({})), &mut x, 1);
        assert_eq!((x.tasks[0].title.as_str(), x.tasks[0].detail.as_deref(), x.tasks[0].status), ("等一下", Some("sleep 9"), "running"));
        apply(n("failed", json!({ "signal": "killed", "ended_at": "2026-12-24T03:11:16.156+00:00" })), &mut x, 2);
        assert_eq!(x.tasks[0].status, "cancelled");
        assert_eq!(x.tasks[0].ended_at.unwrap() - x.tasks[0].started_at.unwrap(), 6541);

        let mut x = NativeExtrasDto::default();
        let up = |v: Value| acp_update(&v);
        apply(up(json!({ "sessionUpdate": "terminal_update", "terminalId": "term_1", "command": "npm run dev", "cwd": "/w" })), &mut x, 1);
        assert!(!x.tasks[0].background, "开始那条不说是不是后台，先不进后台任务");
        apply(up(json!({ "sessionUpdate": "tool_call_update", "toolCallId": "c2", "status": "completed", "content": [{ "type": "terminal", "terminalId": "term_1" }],
            "rawOutput": { "type": "text", "text": "Status: Running in background with task_id: mC" } })), &mut x, 2);
        assert_eq!((x.tasks[0].background, x.tasks[0].tool_use_id.as_deref()), (true, Some("c2")));
        let end = |code: i64, meta: Value| up(json!({ "sessionUpdate": "terminal_update", "terminalId": "term_1", "exitStatus": { "exitCode": code, "signal": null }, "_meta": meta }));
        apply(end(2, json!({})), &mut x, 3);
        assert_eq!((x.tasks[0].status, x.tasks[0].output.as_deref()), ("failed", Some("退出码 2")));
        apply(end(1, json!({ "codebuddy.ai": { "end": { "reason": "cancelled-by-user" } } })), &mut x, 4);
        assert_eq!(x.tasks[0].status, "cancelled");
        assert_eq!(x.tasks[0].title, "npm run dev");
    }

    #[test]
    fn polled_tables_keep_what_stopping_needs() {
        let q = qwen_tasks(&json!({ "tasks": [{ "kind": "shell", "id": "bg_1", "label": "bg", "status": "running", "startTime": 7, "command": "sleep 9", "toolUseId": "c8" }] }));
        let mut x = NativeExtrasDto::default();
        x.apply(ExtrasPatch::Tasks(q), 9);
        assert_eq!((x.tasks[0].source_kind.as_str(), x.tasks[0].started_at, x.tasks[0].tool_use_id.as_deref()), ("shell", Some(7), Some("c8")));
        let c = codex_tasks(&json!({ "data": [{ "processId": "p1", "itemId": "i1", "command": "npm run dev", "cwd": "/w" }] }));
        let mut x = NativeExtrasDto::default();
        x.apply(ExtrasPatch::Running(c), 1);
        x.apply(ExtrasPatch::Running(Vec::new()), 2);
        assert_eq!((x.tasks[0].status, x.tasks[0].ended_at), ("completed", Some(2)));
    }

    #[test]
    fn old_finished_tasks_are_dropped_first() {
        let mut x = NativeExtrasDto::default();
        let task = |id: String, status| ExtrasPatch::Task(TaskPatch { id, status: Some(status), ..Default::default() });
        x.apply(task("keep".into(), "running"), 0);
        for i in 0..TASKS_CAP + 5 {
            x.apply(task(format!("d{i}"), "completed"), 1);
        }
        assert_eq!((x.tasks.len(), x.tasks[0].id.as_str(), x.tasks[1].id.as_str()), (TASKS_CAP, "keep", "d6"));
    }

    #[test]
    fn retries_and_compaction_read_as_plain_chinese() {
        let ev = claude_system(&json!({ "subtype": "api_retry", "attempt": 2, "max_retries": 10, "retry_delay_ms": 5200, "error_status": 529, "error": "overloaded" }));
        assert_eq!(ev, [ChannelEvent::Retrying("服务繁忙（529），第 2/10 次重试，约 5 秒后".into())]);
        let ev = acp_notification("_x.ai/session_notification", &json!({ "update": { "sessionUpdate": "retry_state", "type": "retrying", "attempt": 1, "max_retries": 50, "reason": "API error (status 429 Too Many): slow down" } }));
        assert_eq!(ev, [ChannelEvent::Retrying("请求太频繁（429），第 1/50 次重试".into())]);
        let ev = acp_notification("qwen/notify/session/retry-status", &json!({ "active": true, "attempt": 2, "maxRetries": 7, "delayMs": 2314, "statusCode": 529, "errorMessage": "HTTP 529: Overloaded" }));
        assert_eq!(ev, [ChannelEvent::Retrying("服务繁忙（529），第 2/7 次重试，约 2 秒后".into())]);
        assert!(acp_notification("qwen/notify/session/retry-status", &json!({ "active": false })).is_empty());

        assert_eq!(claude_system(&json!({ "subtype": "status", "status": "compacting" })), [ChannelEvent::StatusLine(Some(COMPACTING.into()))]);
        assert_eq!(claude_system(&json!({ "subtype": "status", "status": "requesting" })), [ChannelEvent::StatusLine(None)]);
        let done = claude_system(&json!({ "subtype": "compact_boundary", "compact_metadata": { "trigger": "auto", "pre_tokens": 182_000, "post_tokens": 2587 } }));
        assert_eq!(done[1], ChannelEvent::Notice("已自动压缩上下文：18.2 万 → 2587 token".into()));
    }

    #[test]
    fn new_session_keeps_options_and_suggestion_replaces() {
        let mut x = NativeExtrasDto::default();
        let option = SessionOptionDto { id: "sandbox".into(), value: "false".into(), ..Default::default() };
        x.apply(ExtrasPatch::Options { options: vec![option], model_notes: BTreeMap::new() }, 1);
        x.apply(ExtrasPatch::OptionValue { id: "sandbox".into(), value: "true".into() }, 2);
        apply(acp_notification("qwen/notify/session/prompt-suggestion", &json!({ "suggestion": "跑一下测试" })), &mut x, 3);
        assert_eq!(x.suggestion.as_deref(), Some("跑一下测试"));
        x.new_session();
        assert_eq!((x.suggestion.clone(), x.options[0].value.as_str()), (None, "true"));
    }

    #[test]
    fn task_text_is_redacted() {
        let ev = claude_system(&json!({ "subtype": "task_started", "task_id": "b", "description": "curl -H 'Authorization: Bearer sk-live-secret-987654321'" }));
        assert!(!format!("{ev:?}").contains("sk-live-secret-987654321"));
    }
}
