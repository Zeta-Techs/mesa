//! 无头 AI 调用层（§6.12 闭环）：复用 profile 的 launch_plan 注入，
//! 以各 agent 的非交互模式跑一次性 prompt，供提交信息/会话摘要/自动起名/PR 描述等生成功能使用。

use crate::agents;
use crate::profiles::{self, Profile, ProfileStore};
use std::fs;
use std::path::PathBuf;
use std::time::Duration;

#[path = "ai_effort.rs"]
pub(crate) mod ai_effort;

/// 有人盯着看、能随时点停止的问答（项目助手、研讨，边生成边推）：上面两档改作「连续多久没动静」，
/// 一直在出字、在查文件就接着等，总时长到这里为止（2026-11-19 用户反馈：慢模型答到一半被两分钟整掐断）
const DIFF_CAP: usize = 8 * 1024;
const USER_TURN_CAP: usize = 800;
const USER_TITLE_CAP: usize = 4 * 1024;
const SESSION_TITLE_KINDS: &[&str] = &[
    "功能", "设计", "修复", "优化", "发布", "探索", "文档", "研究",
];

// ===== profile 解析与无头参数 =====

/// 内置 AI 功能 key（settings.ai_profiles 的键）：按功能独立指定 profile
pub const FN_COMMIT: &str = "commit"; // ai_commit_message（◈ 提交信息）
pub const FN_SUMMARIZE: &str = "summarize"; // ai_summarize_session（会话摘要）+ ai_auto_title_session（聊完起名）
pub const FN_PR: &str = "pr"; // ai_draft_pr（PR 描述起草）
pub const FN_DISTILL: &str = "distill"; // 技能适配（skills.rs 适配到流水线）
pub const FN_SKILL_OPTIMIZE: &str = "skill-optimize"; // optimize_skills_draft（◈ 优化另存：多源合成出稿）
pub const FN_CONFLICT: &str = "conflict"; // ai_conflict_advice（冲突选侧建议）
pub const FN_DIGEST: &str = "digest"; // 设置里「结论提炼」：融合任务书

/// 显式 id 优先；其次该功能的专属 profile（ai_profiles[fn_key]）；再次设置页 AI 专用 profile；
/// 最后最近使用（last_used_at 最新）；一个都没有才报错。
/// 功能专属 id 已失效（被删）视为不存在继续回落；显式/全局专用 id 失效仍明确报错。
/// 软停用（settings.hidden_profiles）只作用于「最近使用」这一自动回落槽：停用项被跳过，
/// 全部被停用时回落含停用项（好过报错哑掉）；显式/专属/专用槽是用户显式绑定，照常尊重
pub(crate) fn resolve_profile_from(
    profiles: Vec<Profile>,
    profile_id: Option<String>,
    fn_profile_id: Option<String>,
    dedicated_id: Option<String>,
    hidden_ids: &std::collections::HashSet<String>,
) -> Result<Profile, String> {
    if let Some(id) = profile_id.filter(|v| !v.trim().is_empty()) {
        return profiles
            .iter()
            .find(|p| p.id == id)
            .cloned()
            .ok_or_else(|| format!("profile 不存在: {id}"));
    }
    if let Some(id) = fn_profile_id.filter(|v| !v.trim().is_empty()) {
        if let Some(p) = profiles.iter().find(|p| p.id == id) {
            return Ok(p.clone());
        }
    }
    if let Some(id) = dedicated_id.filter(|v| !v.trim().is_empty()) {
        return profiles
            .iter()
            .find(|p| p.id == id)
            .cloned()
            .ok_or_else(|| {
                format!("profile 不存在: {id}（如来自设置页的 AI 专用配置，请到设置页重选）")
            });
    }
    // 最近使用：先跳过官方账号（无头调用吃 OAuth，过期会甩一大段 401 日志）与 Antigravity CLI
    //（每次无头调用都会写入会话记录库，后台自动起名/翻译不抢它）；显式/专属/专用槽仍照常尊重。
    // 编程套餐连接整档不挑（2026-12-01）：套餐条款只许在指定工具里交互使用，起名、翻译这类后台非交互调用
    // 超出正常使用，会被限流、冻结乃至封号；只剩套餐时报错让人去设置里选，点名的照常尊重。
    let auto: Vec<&Profile> = profiles
        .iter()
        .filter(|p| !is_coding_plan_profile(p))
        .collect();
    if auto.is_empty() && !profiles.is_empty() {
        return Err(CODING_PLAN_AUTO_PICK_ERR.into());
    }
    let visible: Vec<&Profile> = auto
        .iter()
        .copied()
        .filter(|p| !hidden_ids.contains(&p.id))
        .collect();
    visible
        .iter()
        .copied()
        .filter(|p| p.account_type != crate::profiles::AccountType::Official && p.agent != "agy")
        .max_by(|a, b| a.last_used_at.cmp(&b.last_used_at))
        .or_else(|| {
            visible
                .iter()
                .copied()
                .filter(|p| p.account_type != crate::profiles::AccountType::Official)
                .max_by(|a, b| a.last_used_at.cmp(&b.last_used_at))
        })
        .or_else(|| {
            visible
                .iter()
                .copied()
                .max_by(|a, b| a.last_used_at.cmp(&b.last_used_at))
        })
        .or_else(|| {
            auto.iter()
                .copied()
                .max_by(|a, b| a.last_used_at.cmp(&b.last_used_at))
        })
        .cloned()
        .ok_or_else(|| "请先在配置页创建并保存一个 profile".to_string())
}

const CODING_PLAN_AUTO_PICK_ERR: &str = "现有连接只有编程套餐：套餐只许在指定工具里交互使用，Mesa 不自动拿它跑起标题、翻译这类后台功能；请在设置「内置 AI 功能」选一条连接（按量计费的 API Key 或官方账号）";

/// 走编程套餐端点的 API 连接（识别规则见 subscription_quota::is_coding_plan_url）；官方账号不算
fn is_coding_plan_profile(p: &Profile) -> bool {
    p.account_type != crate::profiles::AccountType::Official
        && p
            .base_url
            .as_deref()
            .is_some_and(crate::subscription_quota::is_coding_plan_url)
}

/// 这次解析落到哪一档，就用哪一档记下的模型。
/// 显式传入的 profile（调用方自己选的）不带模型，回落该配置的第一个。
/// 功能专属命中时只用功能自己的模型，不借用全局专用的模型。
pub(crate) fn preferred_ai_model<'a>(
    resolved_id: &str,
    explicit_id: Option<&str>,
    fn_id: Option<&str>,
    fn_model: Option<&'a str>,
    dedicated_id: Option<&str>,
    dedicated_model: Option<&'a str>,
) -> Option<&'a str> {
    if explicit_id.is_some_and(|id| !id.trim().is_empty()) {
        return None;
    }
    if fn_id.is_some_and(|id| id == resolved_id) {
        return fn_model.filter(|model| !model.trim().is_empty());
    }
    if dedicated_id.is_some_and(|id| id == resolved_id) {
        return dedicated_model.filter(|model| !model.trim().is_empty());
    }
    None
}

/// preferred 还在这份配置的模型列表里就用它，否则用第一个。
pub(crate) fn pick_listed_model(models: &[String], preferred: Option<&str>) -> Option<String> {
    preferred
        .map(str::trim)
        .filter(|model| !model.is_empty() && models.iter().any(|item| item == model))
        .map(str::to_string)
        .or_else(|| models.first().cloned())
}

/// 各 agent 的非交互调用参数（matrix「关键启动参数」列；codex 的 provider -c 参数在 plan.args 里）
fn headless_args(agent: &str, prompt: &str) -> Vec<String> {
    match agent {
        "claude-code" => vec![
            "-p".into(),
            prompt.into(),
            "--output-format".into(),
            "text".into(),
        ],
        // AI 无头调用只读沙箱（只生成文本，不需要写权限）
        "codex" => vec![
            "exec".into(),
            "--skip-git-repo-check".into(),
            "-s".into(),
            "read-only".into(),
            prompt.into(),
        ],
        "gemini" => vec!["-p".into(), prompt.into()],
        "agy" => vec!["-p".into(), prompt.into()],
        "kimi" => vec!["-p".into(), prompt.into()],
        // codebuddy 位置参数是交互模式；无头必须 -p/--print
        "codebuddy" => vec!["-p".into(), prompt.into()],
        // cursor 无头：-p/--print + --output-format text（与 claude 同形）
        "cursor" => vec![
            "-p".into(),
            prompt.into(),
            "--output-format".into(),
            "text".into(),
        ],
        // grok 无头：-p/--print + --output-format json（**不读 stdin**，prompt 必须走参数）
        "grok" => vec![
            "-p".into(),
            prompt.into(),
            "--output-format".into(),
            "json".into(),
        ],
        "opencode" => vec!["run".into(), prompt.into()],
        // qwen 与未知 agent 按位置参数兜底
        _ => vec![prompt.into()],
    }
}

/// 一次性内部调用（起标题 / 提交信息 / 摘要 / 翻译…，ai_prompt_impl 专用）能否不落盘：
/// 2026-10-17 本机 `--help` 实证——claude `--no-session-persistence`（仅 -p 有效）、
/// codex exec `--ephemeral`。其余 CLI 没有同类开关，照旧落盘，由内部对话保留期清理兜底。
/// 不落盘就没有会话文件可抽用量，所以同时切 JSON 输出，从结果里直接记账。
pub(crate) fn oneshot_is_ephemeral(agent: &str) -> bool {
    matches!(agent, "claude-code" | "codex")
}

/// ai_prompt_impl 的无头参数：可不落盘的 CLI 走不落盘 + JSON 输出，其余与 headless_args 同形。
/// 定时任务（headless_task_args）不走这里——巡检运行事后要能回看。
fn headless_oneshot_args(agent: &str, prompt: &str) -> Vec<String> {
    match agent {
        "claude-code" => vec![
            "-p".into(),
            prompt.into(),
            "--output-format".into(),
            "json".into(),
            "--no-session-persistence".into(),
        ],
        // 一次性调用跑在 Mesa 自建的临时目录里：Cursor 在没信任过的目录 -p 直接退出、要人选（2026-10-28 实测），
        // 这个目录是 Mesa 建的、用完即删，替它信任
        "cursor" => {
            let mut a = headless_args("cursor", prompt);
            a.push("--trust".into());
            a
        }
        "codex" => vec![
            "exec".into(),
            "--skip-git-repo-check".into(),
            "--ephemeral".into(),
            "--json".into(),
            "-s".into(),
            "read-only".into(),
            prompt.into(),
        ],
        // Antigravity CLI：stream-json 输出 conversation_id（供标 internal）与 result.usage（供算单次花费）
        "agy" => vec![
            "-p".into(),
            prompt.into(),
            "--output-format".into(),
            "stream-json".into(),
        ],
        other => headless_args(other, prompt),
    }
}

/// 边跑边出字的一次性调用参数（项目助手 / 研讨用）
fn headless_oneshot_stream_args(agent: &str, prompt: &str) -> Vec<String> {
    match agent {
        "claude-code" => claude_stream_args(prompt),
        "kimi" => vec![
            "-p".into(),
            prompt.into(),
            "--output-format".into(),
            "stream-json".into(),
        ],
        "grok" => vec![
            "-p".into(),
            prompt.into(),
            "--output-format".into(),
            "streaming-json".into(),
        ],
        _ => headless_oneshot_args(agent, prompt),
    }
}

/// 边跑边出字的 Claude 一次性调用参数（项目助手用）：`stream-json` 逐条吐（要配 `--verbose`），
/// `--include-partial-messages` 带上逐字的增量；最后一行仍是 `type: result`，parse_oneshot_output 照常认
pub(crate) fn claude_stream_args(prompt: &str) -> Vec<String> {
    vec![
        "-p".into(),
        prompt.into(),
        "--output-format".into(),
        "stream-json".into(),
        "--verbose".into(),
        "--include-partial-messages".into(),
        "--no-session-persistence".into(),
    ]
}

/// 把启动计划里已有的思考档改成 `level`（只改已经设了的，没设的不加）
#[cfg(test)]
pub(crate) fn lower_effort(agent: &str, plan: &mut agents::LaunchPlan, level: &str) {
    match agent {
        "claude-code" => {
            for (k, v) in plan.env.iter_mut() {
                if k == "CLAUDE_CODE_EFFORT_LEVEL" {
                    *v = level.to_string();
                }
            }
        }
        "codex" => {
            for a in plan.args.iter_mut() {
                if a.starts_with("model_reasoning_effort=") {
                    *a = format!(r#"model_reasoning_effort="{level}""#);
                }
            }
        }
        "agy" => {
            if let Some(i) = plan.args.iter().position(|a| a == "--effort") {
                if let Some(v) = plan.args.get_mut(i + 1) {
                    *v = level.to_string();
                }
            }
        }
        _ => {}
    }
}

/// 解析结构化无头输出 → (正文, 用量事件)。
/// - claude `--output-format json` / `stream-json`：取末条 `type=result`；`modelUsage` 优先，回落顶层 `usage`
/// - codex `exec --json`：`item.completed` 的 `agent_message` 取最后一条；`turn.completed.usage` 拆掉缓存读
/// - kimi `--output-format stream-json`：只收 `role=assistant` 正文（带 `tool_calls` 的中间轮不拼进终局结论）
/// - grok `--output-format json` / `streaming-json`：兼容单 JSON 对象与逐行事件流（工具调用前的过渡字清掉，保留终局轮正文）
/// - agy `--output-format stream-json`：优先 `result.response`，回落 `step_update.text_delta`（跳过 `user_input`）；`result.usage.input_tokens` 已为未缓存输入
pub(crate) fn parse_oneshot_output(
    agent: &str,
    raw: &str,
    model: Option<&str>,
    day: &str,
) -> Result<(String, Vec<crate::usage::UsageEvent>), String> {
    use serde_json::Value;
    let num = |v: &Value, k: &str| v.get(k).and_then(Value::as_u64).unwrap_or(0);
    let ev = |model: &str, input: u64, output: u64, cache_read: u64, cache_write: u64| {
        crate::usage::UsageEvent {
            day: day.to_string(),
            model: model.to_string(),
            input,
            output,
            cache_read,
            cache_write,
            ..Default::default()
        }
    };
    match agent {
        "claude-code" => {
            // 取最后一条 result：Claude Code 2.1.3xx 的 stream-json 在 result 之后还会吐一行
            // {"type":"system","subtype":"task_summary"}（2026-11-11 研讨真跑实证），只看最后一行会误报失败
            let v: Value = raw
                .lines()
                .rev()
                .filter_map(|line| serde_json::from_str::<Value>(line.trim()).ok())
                .find(|v| v.get("type").and_then(Value::as_str) == Some("result"))
                .ok_or_else(|| tail_chars(raw.trim(), 240))?;
            let text = v.get("result").and_then(Value::as_str).unwrap_or("").trim().to_string();
            if v.get("is_error").and_then(Value::as_bool) == Some(true) {
                return Err(if text.is_empty() { "AI 调用失败（CLI 未给出原因）".into() } else { text });
            }
            let mut events = Vec::new();
            if let Some(by_model) = v.get("modelUsage").and_then(Value::as_object) {
                for (m, u) in by_model {
                    events.push(ev(
                        m,
                        num(u, "inputTokens"),
                        num(u, "outputTokens"),
                        num(u, "cacheReadInputTokens"),
                        num(u, "cacheCreationInputTokens"),
                    ));
                }
            }
            if events.is_empty() {
                if let Some(u) = v.get("usage") {
                    events.push(ev(
                        model.unwrap_or(""),
                        num(u, "input_tokens"),
                        num(u, "output_tokens"),
                        num(u, "cache_read_input_tokens"),
                        num(u, "cache_creation_input_tokens"),
                    ));
                }
            }
            events.retain(|e| e.input + e.output + e.cache_read + e.cache_write > 0);
            if text.is_empty() {
                return Err(EMPTY_REPLY_ERROR.into());
            }
            Ok((text, events))
        }
        "codex" => {
            let mut text: Option<String> = None;
            let mut warning: Option<String> = None;
            let mut events = Vec::new();
            for line in raw.lines() {
                let Ok(v) = serde_json::from_str::<Value>(line.trim()) else {
                    continue;
                };
                match v.get("type").and_then(Value::as_str) {
                    Some("item.completed") => {
                        let item = v.get("item").cloned().unwrap_or(Value::Null);
                        match item.get("type").and_then(Value::as_str) {
                            Some("agent_message") => {
                                text = item.get("text").and_then(Value::as_str).map(str::to_string);
                            }
                            Some("error") => {
                                warning = item.get("message").and_then(Value::as_str).map(str::to_string);
                            }
                            _ => {}
                        }
                    }
                    Some("turn.completed") => {
                        if let Some(u) = v.get("usage") {
                            events.push(ev(
                                model.unwrap_or(""),
                                // 与会话文件同口径：input 含缓存、output 含推理（usage::uncached_input）
                                crate::usage::uncached_input(num(u, "input_tokens"), num(u, "cached_input_tokens"), 0),
                                num(u, "output_tokens"),
                                num(u, "cached_input_tokens"),
                                num(u, "cache_write_input_tokens"),
                            ));
                        }
                    }
                    Some("turn.failed") | Some("error") => {
                        let msg = v
                            .get("error")
                            .and_then(|e| e.get("message"))
                            .or_else(|| v.get("message"))
                            .and_then(Value::as_str);
                        if let Some(m) = msg {
                            warning = Some(m.to_string());
                        }
                    }
                    _ => {}
                }
            }
            events.retain(|e| e.input + e.output + e.cache_read + e.cache_write > 0);
            match text.map(|t| t.trim().to_string()).filter(|t| !t.is_empty()) {
                Some(t) => Ok((t, events)),
                None => Err(warning.unwrap_or_else(|| EMPTY_REPLY_ERROR.into())),
            }
        }
        "kimi" => {
            fn extract_content(content: Option<&Value>) -> String {
                let mut parts = Vec::new();
                match content {
                    Some(Value::String(s)) => parts.push(s.clone()),
                    Some(Value::Array(items)) => {
                        for part in items {
                            let kind = part.get("type").and_then(Value::as_str).unwrap_or("text");
                            if matches!(kind, "text" | "output_text") {
                                if let Some(t) = part.get("text").and_then(Value::as_str) {
                                    parts.push(t.to_string());
                                }
                            }
                        }
                    }
                    _ => {}
                }
                parts.join("")
            }
            let mut final_parts: Vec<String> = Vec::new();
            let mut fallback_parts: Vec<String> = Vec::new();
            let mut err_msg: Option<String> = None;
            for line in raw.lines() {
                let Ok(v) = serde_json::from_str::<Value>(line.trim()) else {
                    continue;
                };
                if v.get("role").and_then(Value::as_str) == Some("assistant") {
                    let has_tools = v
                        .get("tool_calls")
                        .or_else(|| v.get("toolCalls"))
                        .and_then(Value::as_array)
                        .is_some_and(|a| !a.is_empty());
                    let text = extract_content(v.get("content"));
                    if !text.trim().is_empty() {
                        fallback_parts.push(text.clone());
                        if !has_tools {
                            final_parts.push(text);
                        }
                    }
                    if has_tools {
                        final_parts.clear();
                    }
                } else if v.get("type").and_then(Value::as_str) == Some("error") {
                    err_msg = v
                        .get("message")
                        .or_else(|| v.get("content"))
                        .and_then(Value::as_str)
                        .map(str::to_string);
                }
            }
            let joined = if !final_parts.is_empty() {
                final_parts.join("")
            } else {
                fallback_parts.join("")
            };
            let trimmed = joined.trim().to_string();
            if trimmed.is_empty() {
                return Err(err_msg.unwrap_or_else(|| EMPTY_REPLY_ERROR.into()));
            }
            Ok((trimmed, Vec::new()))
        }
        "grok" => {
            // 1) 单对象 JSON（`--output-format json`，可能跨多行格式化）
            if let Ok(v) = serde_json::from_str::<Value>(raw.trim()) {
                if v.get("type").is_none() && (v.get("text").is_some() || v.get("stopReason").is_some()) {
                    let text = v.get("text").and_then(Value::as_str).unwrap_or("").trim().to_string();
                    let mut events = Vec::new();
                    if let Some(by_model) = v.get("modelUsage").and_then(Value::as_object) {
                        for (m, u) in by_model {
                            let cr = num(u, "cacheReadInputTokens").max(num(u, "cachedReadTokens"));
                            let cw = num(u, "cacheCreationInputTokens").max(num(u, "cacheCreationTokens"));
                            events.push(ev(
                                m,
                                crate::usage::uncached_input(num(u, "inputTokens"), cr, cw),
                                num(u, "outputTokens"),
                                cr,
                                cw,
                            ));
                        }
                    }
                    if events.is_empty() {
                        if let Some(u) = v.get("usage") {
                            events.push(ev(
                                model.unwrap_or(""),
                                num(u, "input_tokens"),
                                num(u, "output_tokens"),
                                num(u, "cache_read_input_tokens").max(num(u, "cached_read_tokens")),
                                num(u, "cache_creation_input_tokens"),
                            ));
                        }
                    }
                    events.retain(|e| e.input + e.output + e.cache_read + e.cache_write > 0);
                    if text.is_empty() {
                        let msg = v.get("error").or_else(|| v.get("message")).and_then(Value::as_str);
                        return Err(msg.unwrap_or(EMPTY_REPLY_ERROR).to_string());
                    }
                    return Ok((text, events));
                }
            }
            // 2) 逐行事件流（`--output-format streaming-json`）
            let mut turn_text = String::new();
            let mut all_text = String::new();
            let mut err_msg: Option<String> = None;
            let mut end_usage: Option<Value> = None;
            let mut turn_events = Vec::new();
            for line in raw.lines() {
                let Ok(v) = serde_json::from_str::<Value>(line.trim()) else {
                    continue;
                };
                match v.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        if let Some(d) = v.get("data").and_then(Value::as_str) {
                            turn_text.push_str(d);
                            all_text.push_str(d);
                        }
                    }
                    Some("tool_call") => {
                        turn_text.clear();
                    }
                    Some("usage") => {
                        if let Some(u) = v.get("usage") {
                            turn_events.push(ev(
                                model.unwrap_or(""),
                                num(u, "input_tokens"),
                                num(u, "output_tokens"),
                                num(u, "cache_read_input_tokens").max(num(u, "cached_read_tokens")),
                                num(u, "cache_creation_input_tokens"),
                            ));
                        }
                    }
                    Some("end") => {
                        if let Some(u) = v.get("usage") {
                            end_usage = Some(u.clone());
                        }
                    }
                    Some("error") => {
                        if let Some(m) = v.get("message").and_then(Value::as_str) {
                            err_msg = Some(m.to_string());
                        }
                    }
                    _ => {}
                }
            }
            let mut events = if let Some(u) = end_usage {
                vec![ev(
                    model.unwrap_or(""),
                    num(&u, "input_tokens"),
                    num(&u, "output_tokens"),
                    num(&u, "cache_read_input_tokens").max(num(&u, "cached_read_tokens")),
                    num(&u, "cache_creation_input_tokens"),
                )]
            } else {
                turn_events
            };
            events.retain(|e| e.input + e.output + e.cache_read + e.cache_write > 0);
            let picked = if !turn_text.trim().is_empty() { turn_text } else { all_text };
            let trimmed = picked.trim().to_string();
            if trimmed.is_empty() {
                return Err(err_msg.unwrap_or_else(|| EMPTY_REPLY_ERROR.into()));
            }
            Ok((trimmed, events))
        }
        "agy" => {
            let mut final_response: Option<String> = None;
            let mut deltas = Vec::new();
            let mut events = Vec::new();
            for line in raw.lines() {
                let Ok(value) = serde_json::from_str::<Value>(line.trim()) else {
                    continue;
                };
                match value.get("event").and_then(Value::as_str) {
                    Some("result") => {
                        if let Some(res) = value.get("result") {
                            if let Some(msg) = agy_result_failure(res) {
                                return Err(format!("Antigravity CLI 执行未成功: {msg}"));
                            }
                            if let Some(resp) = res.get("response").and_then(Value::as_str) {
                                if !resp.trim().is_empty() {
                                    final_response = Some(resp.trim().to_string());
                                }
                            }
                            if let Some(u) = res.get("usage") {
                                // agy 的 input_tokens 已是扣除缓存后的未缓存输入（见 usage::agy_events）
                                events.push(ev(
                                    model.unwrap_or(""),
                                    num(u, "input_tokens"),
                                    num(u, "output_tokens"),
                                    num(u, "cache_read_tokens"),
                                    num(u, "cache_creation_tokens"),
                                ));
                            }
                        }
                    }
                    Some("step_update") => {
                        let su = value.get("step_update").unwrap_or(&value);
                        if su.get("step_type").and_then(Value::as_str) == Some("agent_response") {
                            if let Some(delta) = su.get("text_delta").and_then(Value::as_str) {
                                deltas.push(delta.to_string());
                            }
                        }
                    }
                    _ => {}
                }
            }
            events.retain(|e| e.input + e.output + e.cache_read + e.cache_write > 0);
            let text = final_response.unwrap_or_else(|| deltas.join("").trim().to_string());
            if text.is_empty() {
                return Err("没有可读的 Antigravity CLI 回执文本".into());
            }
            Ok((text, events))
        }
        _ => Ok((raw.trim().to_string(), Vec::new())),
    }
}

/// 定时任务（scheduler）的无头参数：与 headless_args 同形，唯一区别是 codex 用
/// workspace-write 沙箱、grok 加 --yolo——定时任务要在项目里写文件（如 lit-watch 的
/// notes/inbox.md、papers/watch-seen.md），read-only 跑不了；grok headless 默认权限模式
/// 未确认（若默认交互式问权限，headless 下非白名单请求会被 Cancelled 导致任务失败），
/// 照 codex `-s workspace-write` 的先例给 grok 加 --yolo（自动批准全部工具，含写文件）。
/// claude 同理加 `--permission-mode bypassPermissions`（2026-11-01 用户拍板，同 grok）：2.1.302 起 `-p` 在第三方网关上
/// 不带权限档就是 default 档，写文件、curl、WebFetch 全被拒（2.1.308 假网关实测）；acceptEdits 只放行改文件，
/// 雷达要 curl 联网照样跑不了；auto 档对外操作要模型判安全，经中转判不出
pub(crate) fn headless_task_args(agent: &str, prompt: &str) -> Vec<String> {
    match agent {
        "claude-code" => {
            let mut args = headless_args(agent, prompt);
            args.extend(["--permission-mode".into(), "bypassPermissions".into()]);
            args
        }
        // workspace-write 默认拦网，lit-watch 巡检必须联网；headless 无人可批，不开网必失败
        "codex" => vec![
            "exec".into(),
            "--skip-git-repo-check".into(),
            "-s".into(),
            "workspace-write".into(),
            "-c".into(),
            "sandbox_workspace_write.network_access=true".into(),
            prompt.into(),
        ],
        "grok" => vec![
            "-p".into(),
            prompt.into(),
            "--output-format".into(),
            "json".into(),
            "--yolo".into(),
        ],
        "agy" => vec![
            "--dangerously-skip-permissions".into(),
            "-p".into(),
            prompt.into(),
        ],
        other => headless_args(other, prompt),
    }
}

/// 按授权（grant.rs）给出的定时 / 可写无头参数：形状与 headless_task_args 一致，权限那几个参数换成授权算出的
pub(crate) fn headless_task_args_granted(agent: &str, prompt: &str, plan: &crate::grant::GrantPlan) -> Vec<String> {
    match agent {
        "claude-code" => {
            let mut args = headless_args(agent, prompt);
            args.extend(plan.args.iter().cloned());
            args
        }
        "codex" => {
            let mut args: Vec<String> = vec!["exec".into(), "--skip-git-repo-check".into()];
            args.extend(plan.args.iter().cloned());
            args.push(prompt.into());
            args
        }
        "grok" => {
            let mut args: Vec<String> = vec!["-p".into(), prompt.into(), "--output-format".into(), "json".into()];
            args.extend(plan.args.iter().cloned());
            args
        }
        "agy" => {
            let mut args = plan.args.clone();
            args.extend(["-p".into(), prompt.into()]);
            args
        }
        other => headless_args(other, prompt),
    }
}

// ===== 进程执行（不走 PTY；stdout/stderr 各开线程读，超时 kill 并返回部分输出） =====

/// 这次无头运行要不要给 Codex 加 Windows 沙箱覆盖（只 Windows、只 Codex；用户自己没配、在 Mesa 里确认过才加，
/// 见 agent_specs::codex_win_sandbox_override）
fn codex_win_sandbox_for_run(agent: &str) -> Option<&'static str> {
    if !cfg!(windows) || agent != "codex" {
        return None;
    }
    let consent = crate::settings::read_current().codex_win_sandbox_consent.unwrap_or(false);
    crate::agent_specs::codex_win_sandbox_override(
        crate::agent_specs::codex_windows_sandbox_mode().as_deref(),
        consent,
    )
}

/// 把 `-c windows.sandbox="…"` 插在提示词（最后一个参数）前面；不改用户的 config.toml，只对这次运行
fn with_codex_win_sandbox(mut args: Vec<String>, sandbox: Option<&str>) -> Vec<String> {
    if let Some(mode) = sandbox {
        let at = args.len().saturating_sub(1);
        args.splice(at..at, ["-c".to_string(), format!("windows.sandbox=\"{mode}\"")]);
    }
    args
}

/// 无头失败不要把 CLI 整段日志甩给用户。官方账号过期、401 等收成一句中文。
/// expected_host = 当前配置应请求的端点（绑定 base_url 的 host 部分），用于把
/// 401 invalid_api_key 细分成两条修复路径：报错 URL 是 api.openai.com 而配置是网关
/// = 渠道路由错（model_provider 没指向自定义渠道，引导重设全局默认）；URL 是网关
/// 自己 = 密钥被拒（引导重填密钥）。没有网关上下文时按 OpenAI 官方密钥处理。
pub(crate) fn summarize_headless_error(detail: &str, expected_host: Option<&str>) -> String {
    let low = detail.to_ascii_lowercase();
    if low.contains("token_revoked")
        || low.contains("refresh_token_invalidated")
        || low.contains("invalidated oauth")
        || low.contains("your session has ended")
        || low.contains("please log out and sign in")
        || low.contains("refresh token was revoked")
        || (low.contains("401")
            && !low.contains("invalid_api_key")
            && !low.contains("incorrect api key")
            && (low.contains("chatgpt.com")
                || low.contains("oauth")
                || low.contains("unauthorized")))
    {
        return "官方账号登录已失效，请到连接页重新登录。后台调用请在设置里指定一套 API 配置。"
            .into();
    }
    // 官方账号没登录 / 登录过期（Claude 的 JSON result「Not logged in · Please run /login」、CodeBuddy「Authentication required」；
    // Claude 2.1.318 起登录到期说「Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login`…」）
    if low.contains("not logged in")
        || low.contains("please run /login")
        || low.contains("authentication required")
        || low.contains("reached its time limit")
        || low.contains("claude auth login")
    {
        return "官方账号还没登录或登录已过期，请到连接页这家 Agent 的组头点「官方登录」。".into();
    }
    // Claude 的 JSON 结果里 is_error 为真时 result 就是错误句：取出来，别把整段 JSON 甩给人
    if let Some(r) = detail
        .lines()
        .rev()
        .find_map(|l| serde_json::from_str::<serde_json::Value>(l.trim()).ok())
        .filter(|v| v.get("is_error").and_then(|b| b.as_bool()) == Some(true))
        .and_then(|v| v.get("result").and_then(|r| r.as_str()).map(str::to_string))
    {
        return tail_chars(&r, 200);
    }
    // Gemini 个人 Google 账号：Google 已不让个人版 Code Assist 用 Gemini CLI（2026-10-28 实测 IneligibleTierError）
    if low.contains("ineligibletiererror") || low.contains("no longer supported for gemini code assist") {
        return "Google 已不让个人 Google 账号使用 Gemini CLI（改推 Antigravity）。请改用 API 连接，或用 Workspace / 企业版账号登录。".into();
    }
    // 密钥被 401 拒绝：按报错 URL 与期望端点的关系区分「发错端点」和「密钥本身被拒」
    if low.contains("invalid_api_key") || low.contains("incorrect api key") {
        let gateway = expected_host.filter(|h| !h.ends_with("openai.com"));
        return match gateway {
            Some(host) if low.contains("api.openai.com") => format!(
                "请求被发到了 OpenAI 官方端点，而不是当前配置的网关（{host}）——通常是 model_provider 没指向自定义渠道（可能被其他工具改写了配置）。请到连接页对该配置重新「设为全局默认」，或检查对应 CLI 的配置文件。"
            ),
            Some(host) => format!(
                "网关（{host}）拒绝了密钥（401）——密钥可能填错或已过期。请到连接页编辑该配置重新填写密钥，保存后可用「验证」确认。"
            ),
            None => {
                "OpenAI 官方端点拒绝了密钥（401 invalid_api_key）——密钥可能填错或已吊销，请检查后重试。".into()
            }
        };
    }
    // Antigravity CLI 的 stream-json 结果行（finished_reason=error）：错误句在 result.error 里，取出来再看；
    // 中转网关（new-api / one-api）把上游错误包成 {"error":{"message":…,"code":…}}，别把整段 JSON 尾巴甩给人
    let agy_err = agy_result_error(detail);
    if let Some(msg) = gateway_error_message(agy_err.as_deref().unwrap_or(detail)) {
        return msg;
    }
    if let Some(e) = agy_err {
        return tail_chars(e.trim(), 200);
    }
    let mut last_err: Option<&str> = None;
    for line in detail.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with("Reading additional input") {
            continue;
        }
        if let Some(rest) = t.strip_prefix("ERROR:") {
            last_err = Some(rest.trim());
        } else if t.contains(" ERROR ") {
            last_err = Some(t);
        }
    }
    if let Some(e) = last_err {
        return tail_chars(e, 200);
    }
    tail_chars(detail, 240)
}

/// Antigravity CLI 结果对象没成功时的原始错误句：status 不是 SUCCESS，或 finished_reason = "error"
/// （2026-12-03 实录：网关 500 时没有 status，只有 error + finished_reason）
fn agy_result_error_raw(res: &serde_json::Value) -> Option<String> {
    let status = res.get("status").and_then(|v| v.as_str());
    let failed = status.is_some_and(|s| !s.eq_ignore_ascii_case("SUCCESS"))
        || res.get("finished_reason").and_then(|v| v.as_str()) == Some("error");
    if !failed {
        return None;
    }
    let msg = res
        .get("error")
        .or_else(|| res.get("message"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|e| !e.is_empty())
        .or(status)
        .unwrap_or("error");
    Some(msg.to_string())
}

/// 同上，给解析器用：夹着网关 JSON 的收成一句
fn agy_result_failure(res: &serde_json::Value) -> Option<String> {
    let raw = agy_result_error_raw(res)?;
    Some(gateway_error_message(&raw).unwrap_or(raw))
}

/// 整段无头输出里找 Antigravity CLI 的失败结果行，取原始错误句
fn agy_result_error(detail: &str) -> Option<String> {
    detail.lines().rev().find_map(|line| {
        let v = serde_json::from_str::<serde_json::Value>(line.trim()).ok()?;
        if v.get("event").and_then(|e| e.as_str()) != Some("result") {
            return None;
        }
        agy_result_error_raw(v.get("result")?)
    })
}

/// 报错里夹着中转网关的 `{"error":{"message":…,"code":…}}`：网关没渠道（get_channel_failed）说清是哪个模型、去哪改，
/// 其余只取 message 一句
fn gateway_error_message(text: &str) -> Option<String> {
    let mut from = 0;
    while let Some(at) = text[from..].find("{\"error\"") {
        let start = from + at;
        from = start + 1;
        let Some(Ok(v)) = serde_json::Deserializer::from_str(&text[start..])
            .into_iter::<serde_json::Value>()
            .next()
        else {
            continue;
        };
        let Some(err) = v.get("error").filter(|e| e.is_object()) else {
            continue;
        };
        let message = err.get("message").and_then(|m| m.as_str()).unwrap_or("").trim();
        let code = err.get("code").and_then(|c| c.as_str()).unwrap_or("");
        if code == "get_channel_failed" || message.contains("No available channel") {
            let model = message
                .split("for model ")
                .nth(1)
                .and_then(|rest| rest.split_whitespace().next())
                .filter(|m| !m.is_empty());
            return Some(match model {
                Some(m) => format!(
                    "网关没有能跑模型 {m} 的渠道（get_channel_failed）：这个模型在网关上没开通，或它的渠道暂时都不可用。请到连接页给这条连接换一个模型，或到网关后台给它配上渠道。"
                ),
                None => "网关没有可用渠道（get_channel_failed）：所选模型在网关上没开通，或渠道暂时都不可用。请到连接页换一个模型，或到网关后台检查渠道。".into(),
            });
        }
        if !message.is_empty() {
            return Some(tail_chars(message, 200));
        }
    }
    None
}

use crate::util::tail_chars_raw as tail_chars;

/// 绑定 base_url → host（小写，剥 scheme/路径）；空或畸形返回 None
fn endpoint_host(base_url: Option<&str>) -> Option<String> {
    let s = base_url?.trim();
    if s.is_empty() {
        return None;
    }
    let no_scheme = s.split("://").nth(1).unwrap_or(s);
    let host = no_scheme.split('/').next().unwrap_or(no_scheme).trim();
    if host.is_empty() {
        None
    } else {
        Some(host.to_ascii_lowercase())
    }
}

/// 从 CLI 输出里抠会话 id（Codex exec 打在 stderr：`session id: <uuid>`）。
pub(crate) fn extract_headless_session_id(detail: &str) -> Option<String> {
    for line in detail.lines() {
        let t = line.trim();
        let lower = t.to_ascii_lowercase();
        if !(lower.starts_with("session id:")
            || lower.starts_with("session_id:")
            || lower.starts_with("sessionid:"))
        {
            continue;
        }
        let Some((_, rest)) = t.split_once(':') else {
            continue;
        };
        let id: String = rest
            .trim()
            .chars()
            .take_while(|c| c.is_ascii_hexdigit() || *c == '-')
            .collect();
        if id.len() >= 8 {
            return Some(id);
        }
    }
    None
}

fn extract_stream_json_session_id(value: &serde_json::Value) -> Option<&str> {
    value
        .get("session_id")
        .or_else(|| value.get("sessionId"))
        .or_else(|| value.get("thread_id"))
        .or_else(|| value.get("conversation_id"))
        .or_else(|| value.get("result").and_then(|r| r.get("conversation_id")))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn remember_headless_session(agent: &str, out: &str, err: &str) -> Option<String> {
    let id = extract_headless_session_id(&format!("{out}\n{err}")).or_else(|| {
        out.lines().find_map(|line| {
            let value: serde_json::Value = serde_json::from_str(line).ok()?;
            extract_stream_json_session_id(&value).map(str::to_owned)
        })
    })?;
    let _ = crate::sessions::mark_session_internal(agent, &id);
    Some(id)
}

/// 正在跑的无头运行锁定的会话：run_id → (agent, 会话 id)。只在运行期间存在
fn headless_sessions() -> &'static std::sync::Mutex<std::collections::HashMap<String, (String, String)>> {
    static MAP: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, (String, String)>>> =
        std::sync::OnceLock::new();
    MAP.get_or_init(Default::default)
}

struct HeadlessSessionReg(String);
impl HeadlessSessionReg {
    fn new(run_id: &str, agent: &str, session_id: &str) -> Self {
        headless_sessions()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(run_id.to_string(), (agent.to_string(), session_id.to_string()));
        Self(run_id.to_string())
    }
}
impl Drop for HeadlessSessionReg {
    fn drop(&mut self) {
        headless_sessions().lock().unwrap_or_else(|e| e.into_inner()).remove(&self.0);
    }
}

thread_local! {
    /// 本线程下一次无头调用登记好 Run 后回调一次 Run id（研讨要能停单家：`process::cancel_capture` 认 Run id）。
    /// 线程局部，不改各调用点签名；只有 `with_run_hook` 里设，出来就清
    static RUN_STARTED_HOOK: std::cell::RefCell<Option<Box<dyn Fn(&str)>>> = const { std::cell::RefCell::new(None) };
}

thread_local! {
    /// 本线程下一次只读查看要分叉的会话 id（只对 Claude Code 生效，见 ai_inspect_readonly）
    static FORK_SESSION: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
}

/// 在 f 里发生的只读查看接上 session_id 的记忆另起一份（不落盘、不改原会话）
pub(crate) fn with_fork_session<T>(session_id: String, f: impl FnOnce() -> T) -> T {
    FORK_SESSION.with(|h| *h.borrow_mut() = Some(session_id));
    let out = f();
    FORK_SESSION.with(|h| *h.borrow_mut() = None);
    out
}

/// 在 f 里发生的无头调用（`ai_prompt_impl_full` / `ai_inspect_readonly`）登记 Run 后调 hook(run_id)
pub(crate) fn with_run_hook<T>(hook: Box<dyn Fn(&str)>, f: impl FnOnce() -> T) -> T {
    RUN_STARTED_HOOK.with(|h| *h.borrow_mut() = Some(hook));
    let out = f();
    RUN_STARTED_HOOK.with(|h| *h.borrow_mut() = None);
    out
}

pub(crate) fn notify_run_started(run_id: &str) {
    RUN_STARTED_HOOK.with(|h| {
        if let Some(cb) = h.borrow().as_ref() {
            cb(run_id);
        }
    });
}

/// 正在跑的无头运行锁定的会话（agent, 会话 id）
pub(crate) fn headless_session_of(run_id: &str) -> Option<(String, String)> {
    headless_sessions().lock().unwrap_or_else(|e| e.into_inner()).get(run_id).cloned()
}

/// 支持 --session-id 的 CLI：无头启动前锁死文件名并立刻标 internal。
fn lock_headless_session(agent: &str) -> (Option<String>, Vec<String>) {
    if let Some(session) = FOLLOWUP_SESSION.with(|value| value.borrow().clone()) {
        let (_, args) = crate::agents::resume_args(agent, &session);
        return (Some(session), if agent == "codex" { Vec::new() } else { args });
    }
    let supported = crate::agent_specs::agent_spec(agent).is_some_and(|s| s.fixed_session_id);
    if !supported {
        return (None, Vec::new());
    }
    let id = uuid::Uuid::new_v4().to_string();
    (Some(id.clone()), vec!["--session-id".into(), id])
}

thread_local! {
    static FOLLOWUP_SESSION: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
    static FOLLOWUP_OUTPUT: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

pub(crate) fn with_followup_round<T>(session: Option<String>, work: impl FnOnce() -> T) -> T {
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            FOLLOWUP_SESSION.with(|value| *value.borrow_mut() = None);
            FOLLOWUP_OUTPUT.with(|value| value.set(false));
        }
    }
    FOLLOWUP_SESSION.with(|value| *value.borrow_mut() = session);
    FOLLOWUP_OUTPUT.with(|value| value.set(true));
    let _reset = Reset;
    work()
}

/// CLI 输出里的已知良性噪音行：不影响结果，混进任务摘要会冒充错误正文。
/// claude-code ≥2.1.285 对任何非官方模型 id（网关模型如 glm-*）在 -p/SDK 查询前都会
/// 打一行 `[claude-code:unrecognized_model] {...}`（warn 级遥测，打完请求照发——
/// 2026-10-03 假端点与真实网关双重实证均正常完成）；Mesa 捕获层整行过滤，防用户误诊。
fn strip_known_cli_noise(text: &str) -> String {
    text.lines()
        .filter(|line| {
            !line
                .trim_start()
                .starts_with("[claude-code:unrecognized_model]")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// 把 stdout 字节流切成完整的行交给回调（最后一段不完整的留在 pending 里等下一批）
pub(crate) fn feed_lines(pending: &mut Vec<u8>, bytes: &[u8], on_line: &mut dyn FnMut(&str)) {
    pending.extend_from_slice(bytes);
    while let Some(pos) = pending.iter().position(|b| *b == b'\n') {
        let line: Vec<u8> = pending.drain(..=pos).collect();
        let text = String::from_utf8_lossy(&line);
        let text = text.trim_end();
        if !text.is_empty() {
            on_line(text);
        }
    }
}

fn run_capture_with(
    agent: Option<&str>,
    expected_host: Option<&str>,
    cmd: &mut crate::process::BackgroundCommand,
    timeout: Duration,
    idle: Option<Duration>,
    run_id: Option<&str>,
    session_out: &mut Option<String>,
    exit_code_out: &mut Option<i32>,
    on_stdout: Option<&mut dyn FnMut(&[u8])>,
) -> Result<String, String> {
    let captured = crate::process::capture_command_streaming(cmd, timeout, idle, 8 * 1024 * 1024, run_id, on_stdout)?;
    *exit_code_out = captured.status.and_then(|s| s.code());
    if captured.cancelled {
        return Err("任务已取消".into());
    }
    let out = strip_known_cli_noise(&String::from_utf8_lossy(&captured.stdout));
    let err = strip_known_cli_noise(&String::from_utf8_lossy(&captured.stderr));
    if let Some(agent) = agent {
        *session_out = remember_headless_session(agent, &out, &err);
    }
    if captured.timed_out {
        let detail = summarize_headless_error(format!("{out}\n{err}").trim(), expected_host);
        return Err(match idle {
            Some(window) if captured.stalled => format!("AI 调用超时（{}s 没有新输出）。{detail}", window.as_secs()),
            _ => format!("AI 调用超时（{}s）。{detail}", timeout.as_secs()),
        });
    }
    if captured.truncated {
        return Err("AI 输出超过 8 MB 安全上限，结果未采用；请缩小任务范围".into());
    }
    if captured.status.is_some_and(|status| status.success()) {
        let text = out.trim().to_string();
        if text.is_empty() {
            return Err(EMPTY_REPLY_ERROR.into());
        }
        return Ok(text);
    }
    // stdout 和 stderr 都给摘要：Claude 2.1.318 起官方登录到期前 10 天往 stderr 写一行提醒，只取 stderr 时
    // 真正的错误（在 stdout 的 JSON / 文本里）会被这行盖掉
    let detail = match (err.trim().is_empty(), out.trim().is_empty()) {
        (true, _) => out,
        (false, true) => err,
        (false, false) => format!("{err}\n{out}"),
    };
    let detail = detail.trim();
    if detail.is_empty() {
        // 噪音过滤后可能两头皆空：如实说没有错误信息，别给一条空摘要
        let code = captured.status.map(|s| s.code().unwrap_or(-1)).unwrap_or(-1);
        return Err(format!("AI 无头调用失败（退出码 {code}），CLI 未输出错误信息"));
    }
    Err(summarize_headless_error(detail, expected_host))
}

/// prompt 作命令行参数传给 CLI：参数里不能有 NUL，有一个整条命令就起不来（「启动进程失败: nul byte found in
/// provided data」）。2026-11-05 用户实测：沉浸阅读划词翻译，PDF 文字层抽出的文字带 U+0000（缺字形的
/// 占位），翻译直接失败。NUL 对 prompt 没有意义，去掉
fn argv_safe_prompt(prompt: String) -> String {
    if prompt.contains('\0') {
        prompt.replace('\0', "")
    } else {
        prompt
    }
}

pub(crate) fn ai_prompt_impl(
    profiles: Vec<Profile>,
    profile_id: Option<String>,
    fn_key: Option<&str>,
    prompt: String,
) -> Result<String, String> {
    ai_prompt_impl_model(profiles, profile_id, None, fn_key, prompt)
}

/// 同 `ai_prompt_impl`，另可点名模型（项目专属绑定带的模型，如项目助手）；
/// 点名的不在这份连接的模型名单里时照旧回落名单第一个
pub(crate) fn ai_prompt_impl_model(
    profiles: Vec<Profile>,
    profile_id: Option<String>,
    model: Option<String>,
    fn_key: Option<&str>,
    prompt: String,
) -> Result<String, String> {
    ai_prompt_impl_full(profiles, profile_id, model, fn_key, prompt, None, None, None)
}

/// Claude Code 纯文本无头调用瘦身参数（仅用于 `ai_prompt_impl_full` 回落 CLI 时，不用于需要读文件或写文件的路径）：
/// 关掉所有工具、外部 MCP 与用户配置源，避免每次起名/翻译都重连外部 MCP 或加载冗长工具定义。
pub(crate) fn claude_oneshot_slim_args(claude_version: Option<(u32, u32, u32)>) -> Vec<String> {
    if claude_version.is_some_and(|v| v >= CLAUDE_INSPECT_TOOLS_MIN) {
        vec![
            "--permission-mode".into(),
            "dontAsk".into(),
            "--permission-prompts".into(),
            "none".into(),
            "--no-chrome".into(),
            "--tools".into(),
            String::new(),
            "--strict-mcp-config".into(),
            "--setting-sources".into(),
            String::new(),
        ]
    } else {
        vec!["--strict-mcp-config".into()]
    }
}

/// 轻任务思考强度降档（仅在连接原本已配了更高档位时压到 low，绝不给未配思考档的模型强加参数）
pub(crate) fn cap_light_task_effort(profile: &mut Profile, fn_key: Option<&str>, explicit_effort: Option<&str>) {
    if explicit_effort.is_some_and(|s| !s.trim().is_empty()) {
        return;
    }
    if !crate::direct_llm::is_light_fn(fn_key) {
        return;
    }
    if let Some(cur) = profile.request_policy.reasoning_effort.as_deref() {
        let low = cur.trim().to_ascii_lowercase();
        if !low.is_empty() && !matches!(low.as_str(), "none" | "off" | "minimal" | "low") {
            profile.request_policy.reasoning_effort = Some("low".into());
        }
    }
}

/// 按设置优先级尝试解析直连网关目标（`gw:<gateway_id>`）：
/// 1) 显式传入的 `profile_id` 是 `gw:*`（失败直接报错）
/// 2) 功能专属 `ai_profiles[fn_key]` 是 `gw:*`（网关已删则回落）
/// 3) 全局 `ai_profile_id` 是 `gw:*`（失败直接报错）
pub(crate) fn resolve_direct_gateway_choice(
    settings: &crate::settings::AppSettingsDto,
    explicit_id: Option<&str>,
    explicit_model: Option<&str>,
    fn_key: Option<&str>,
    effort: Option<&str>,
    light_task: bool,
) -> Result<Option<crate::direct_llm::DirectTarget>, String> {
    if let Some(id) = explicit_id.filter(|v| !v.trim().is_empty()) {
        if crate::direct_llm::parse_direct_gateway_id(id).is_some() {
            return crate::direct_llm::resolve_direct_gateway_target(
                id,
                explicit_model,
                effort,
                light_task,
            );
        }
        return Ok(None);
    }
    let fn_profile = fn_key.and_then(|k| settings.ai_profiles.as_ref().and_then(|m| m.get(k)));
    let fn_model = fn_key.and_then(|k| {
        settings
            .ai_profile_models
            .as_ref()
            .and_then(|m| m.get(k))
            .map(String::as_str)
    });
    if let Some(id) = fn_profile.map(String::as_str).filter(|v| !v.trim().is_empty()) {
        if crate::direct_llm::parse_direct_gateway_id(id).is_some() {
            if let Ok(Some(t)) = crate::direct_llm::resolve_direct_gateway_target(
                id,
                explicit_model.or(fn_model),
                effort,
                light_task,
            ) {
                return Ok(Some(t));
            }
            // 功能专属网关已删除时继续回落全局设置，与 profile 口径一致
        } else {
            return Ok(None);
        }
    }
    if let Some(id) = settings
        .ai_profile_id
        .as_deref()
        .filter(|v| !v.trim().is_empty())
    {
        if crate::direct_llm::parse_direct_gateway_id(id).is_some() {
            return crate::direct_llm::resolve_direct_gateway_target(
                id,
                explicit_model.or(settings.ai_model.as_deref()),
                effort,
                light_task,
            );
        }
    }
    Ok(None)
}

/// 项目助手要的两样（2026-11-04 用户：回答太慢）：
/// - `effort`：把这次调用的思考档压到这一档——只在连接本来就设了思考档时改（Claude `CLAUDE_CODE_EFFORT_LEVEL`、
///   Codex `model_reasoning_effort`），没设的不加（加了不认的网关会 400）；
/// - `on_line`：边跑边拿到 stdout 的完整一行（Claude 换成 `stream-json` 逐字吐，Codex `--json` 本就逐条），用于推到面板。
/// 优先走原生直连 HTTP 引擎（普通 API / 网关，0 冷启动、流式出字、轻任务降档）；官方订阅账号、编程套餐或专有协议回落瘦身 CLI。
pub(crate) fn ai_prompt_impl_full(
    profiles: Vec<Profile>,
    profile_id: Option<String>,
    model: Option<String>,
    fn_key: Option<&str>,
    prompt: String,
    effort: Option<&str>,
    mut on_line: Option<&mut dyn FnMut(&str)>,
    cost_out: Option<&mut Option<f64>>,
) -> Result<String, String> {
    let prompt = argv_safe_prompt(prompt);
    let light_task = crate::direct_llm::is_light_fn(fn_key);
    // 设置页的按功能/全局专用 profile 作为显式 id 之外的默认（每次现读，改动即时生效）
    let settings = crate::settings::read_current_checked()?;
    let explicit_id = profile_id.clone().filter(|v| !v.trim().is_empty());

    // 快路径 1：直接指向网关库条目（gw:<gateway_id>）
    if let Some(target) = resolve_direct_gateway_choice(
        &settings,
        explicit_id.as_deref(),
        model.as_deref(),
        fn_key,
        effort,
        light_task,
    )? {
        let streaming = on_line.is_some();
        let mut delta_bridge = |delta: &str| {
            if let Some(cb) = on_line.as_deref_mut() {
                cb(&crate::direct_llm::stream_delta_compat_line(delta));
            }
        };
        let delta_cb: Option<&mut dyn FnMut(&str)> = if streaming {
            Some(&mut delta_bridge)
        } else {
            None
        };
        let t = ai_effort::timeouts_for_effort(effort, false);
        return crate::direct_llm::run_oneshot_prompt(
            &target,
            fn_key,
            &prompt,
            if streaming { t.total_cap } else { t.non_streaming_cap },
            t.idle_cap,
            delta_cb,
            cost_out,
            notify_run_started,
        );
    }

    let fn_profile = fn_key.and_then(|k| {
        settings
            .ai_profiles
            .as_ref()
            .and_then(|m| m.get(k).cloned())
    });
    let fn_model = fn_key.and_then(|k| {
        settings
            .ai_profile_models
            .as_ref()
            .and_then(|m| m.get(k))
            .map(String::as_str)
    });
    let profile = resolve_profile_from(
        profiles,
        profile_id,
        fn_profile.clone(),
        settings.ai_profile_id.clone(),
        &settings
            .hidden_profiles
            .unwrap_or_default()
            .into_iter()
            .collect(),
    )?;
    let preferred = preferred_ai_model(
        &profile.id,
        explicit_id.as_deref(),
        fn_profile.as_deref(),
        fn_model,
        settings.ai_profile_id.as_deref(),
        settings.ai_model.as_deref(),
    );
    let selected = pick_listed_model(&profile.models, model.as_deref().or(preferred));

    // 快路径 2：普通 API 密钥 / 中转网关连接直接走原生 HTTP 引擎（跳过 CLI 冷启动与冗余系统提示词）；
    // 官方订阅账号、编程套餐、Cursor 专有协议与自定义 extra_args 返回 None，继续走下方瘦身 CLI。
    if let Some(target) = crate::direct_llm::target_from_profile(
        &profile,
        selected.as_deref(),
        effort,
        light_task,
    )? {
        let streaming = on_line.is_some();
        let mut delta_bridge = |delta: &str| {
            if let Some(cb) = on_line.as_deref_mut() {
                cb(&crate::direct_llm::stream_delta_compat_line(delta));
            }
        };
        let delta_cb: Option<&mut dyn FnMut(&str)> = if streaming {
            Some(&mut delta_bridge)
        } else {
            None
        };
        let t = ai_effort::timeouts_for_effort(effort, false);
        return crate::direct_llm::run_oneshot_prompt(
            &target,
            fn_key,
            &prompt,
            if streaming { t.total_cap } else { t.non_streaming_cap },
            t.idle_cap,
            delta_cb,
            cost_out,
            notify_run_started,
        );
    }

    // Antigravity CLI 每次 `-p` 都会写入会话摘要库，不用于高频静默后台调用（自动起名/翻译等）；
    // 用户主动点名（研讨「只看材料」、项目助手、或显式指定 profile_id）照常放行
    let user_directed_agy = explicit_id.is_some() || matches!(fn_key, Some("consult" | "project-assistant"));
    if profile.agent == "agy" && !user_directed_agy {
        return Err("Antigravity CLI 每次无头调用都会写入会话记录，暂不用于后台标题/翻译；请在设置「内置 AI 功能」改选直连网关或其他 CLI".into());
    }
    let _ = agents::binary_for(&profile.agent)
        .ok_or_else(|| format!("profile 所属 agent 不支持无头调用: {}", profile.agent))?;
    let binary_path = agents::resolve_profile_binary(&profile)?;
    // 密钥只在调用瞬间读出注入子进程，与终端启动同一约束
    let key = profiles::get_key_for_profile(&profile)?;
    agents::ensure_launch_credentials(&profile, key.as_deref())?;
    let mut profile = profile;
    if let Some(level) = effort.map(str::trim).filter(|s| !s.is_empty()) {
        profile.request_policy.reasoning_effort = Some(level.to_string());
    }
    crate::combo::apply_to_profile(&mut profile, selected.as_deref());
    cap_light_task_effort(&mut profile, fn_key, effort);
    agents::validate_launch_compatibility(&profile, selected.as_deref())?;
    let mut plan = agents::launch_plan(&profile, key, selected.as_deref())?;
    if profile.agent == "claude-code" {
        crate::chat_channel::merge_settings_key(
            &mut plan.args,
            "disableAllHooks",
            serde_json::Value::Bool(true),
        );
    }
    plan.args
        .extend(agents::codex_headless_catalog_args(&profile, selected.as_deref())?);
    let mut cmd = crate::process::background_command(&binary_path);
    let ephemeral = oneshot_is_ephemeral(&profile.agent);
    let streaming = on_line.is_some();
    // 不落盘就没有会话文件，锁会话 id / 标 internal 都无对象
    let (lock_id, lock_args) = if ephemeral {
        (None, Vec::new())
    } else {
        lock_headless_session(&profile.agent)
    };
    if let Some(id) = &lock_id {
        let _ = crate::sessions::mark_session_internal(&profile.agent, id);
        let _ = crate::sessions::set_session_profile(
            &profile.agent,
            id,
            &profile.id,
            selected.as_deref().map(|m| (m, "")),
        );
    }
    let mut oneshot = if streaming {
        headless_oneshot_stream_args(&profile.agent, &prompt)
    } else {
        headless_oneshot_args(&profile.agent, &prompt)
    };
    if profile.agent == "claude-code" {
        let ver = agents::cli_version("claude-code");
        oneshot.extend(claude_oneshot_slim_args(ver));
    } else if profile.agent == "grok" {
        oneshot.extend([
            "--permission-mode".into(),
            "dontAsk".into(),
            "--sandbox".into(),
            "read-only".into(),
            "--disable-web-search".into(),
            "--no-subagents".into(),
        ]);
    }
    let structured_output = ephemeral
        || matches!(profile.agent.as_str(), "grok" | "agy")
        || (streaming && profile.agent == "kimi");
    for a in compose_headless_args(&profile.agent, &plan.args, &oneshot) {
        cmd.arg(a);
    }
    for a in lock_args {
        cmd.arg(a);
    }
    for (k, v) in &plan.env {
        cmd.env(k, v);
    }
    // 官方账号 profile：剔除继承环境里的残留 API 密钥变量（与终端启动同一约束）
    for k in &plan.env_remove {
        cmd.env_remove(k);
    }
    for (k, v) in crate::mcp::spawn_env_secrets() {
        cmd.env(k, v);
    }
    // 隔离的临时 cwd：防止 agent 把当前项目环境（AGENTS.md 等）混进生成结果
    let cwd = std::env::temp_dir().join(format!("ccode-ai-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&cwd).map_err(|e| format!("创建临时目录失败: {e}"))?;
    // 在启动前登记精确来源；usage 只认该登记，不再把用户主动在 /tmp 运行的任务误判为内部活动。
    if let Err(error) = crate::usage::register_internal_ai_run(&profile.agent, &cwd) {
        let _ = fs::remove_dir_all(&cwd);
        return Err(error);
    }
    cmd.current_dir(&cwd);
    let host = endpoint_host(profile.base_url.as_deref());
    let reuse = format!("headless:ai-prompt:{}", fn_key.unwrap_or("generic"));
    let run = crate::runs::open_headless(
        &profile.agent,
        &profile.id,
        &cwd.to_string_lossy(),
        &reuse,
        false,
        "discuss",
    );
    let run = match run {
        Ok(run) => run,
        Err(error) => {
            let _ = fs::remove_dir_all(&cwd);
            return Err(error);
        }
    };
    {
        let r = &run;
        if let Err(error) =
            crate::runs::claim_start(&r.id).and_then(|_| crate::runs::mark_started(&r.id))
        {
            let _ = crate::runs::close_run_with_result(
                &r.id,
                None,
                "failed",
                None,
                Some("无头 Run 状态登记失败"),
            );
            let _ = fs::remove_dir_all(&cwd);
            return Err(error);
        }
    }
    notify_run_started(&run.id);
    let mut on_line = on_line;
    let mut pending: Vec<u8> = Vec::new();
    let mut feed = |bytes: &[u8]| {
        if let Some(cb) = on_line.as_mut() {
            feed_lines(&mut pending, bytes, *cb);
        }
    };
    let mut session_id: Option<String> = None;
    let mut exit_code: Option<i32> = None;
    let result = run_capture_with(
        Some(&profile.agent),
        host.as_deref(),
        &mut cmd,
        {
            let t = ai_effort::timeouts_for_effort(profile.request_policy.reasoning_effort.as_deref(), false);
            if streaming { t.total_cap } else { t.non_streaming_cap }
        },
        streaming.then_some(ai_effort::timeouts_for_effort(profile.request_policy.reasoning_effort.as_deref(), false).idle_cap),
        Some(&run.id),
        &mut session_id,
        &mut exit_code,
        Some(&mut feed),
    );
    if lock_id.is_none() {
        if let Some(sid) = &session_id {
            let _ = crate::sessions::set_session_profile(
                &profile.agent,
                sid,
                &profile.id,
                selected.as_deref().map(|m| (m, "")),
            );
        }
    }
    // 结构化 JSON 输出：拆出正文与单次用量（供研讨 / 项目助手显示花费）；
    // 只有不落盘调用（ephemeral）才直接写 usage_daily——落盘 CLI 会由会话扫描入账，重复写会双计
    let result = if structured_output {
        result.and_then(|raw| {
            let today = crate::usage::today_local();
            let (text, mut events) = parse_oneshot_output(
                &profile.agent,
                &raw,
                selected.as_deref(),
                &today,
            )?;
            if events.is_empty() && profile.agent == "kimi" {
                if let Some(sid) = session_id.as_deref() {
                    events = kimi_session_usage_events(
                        sid,
                        selected.as_deref(),
                        &today,
                        profile.extra_env.get("KIMI_CODE_HOME").map(String::as_str),
                    );
                }
            }
            if let Some(out) = cost_out {
                *out = crate::usage::events_cost_usd(&events);
            }
            if ephemeral {
                if let Err(e) = crate::usage::record_ephemeral_usage(
                    &profile.agent,
                    &format!("ephemeral-{}", run.id),
                    &cwd.to_string_lossy(),
                    profile.account_type == crate::profiles::AccountType::Official,
                    &events,
                ) {
                    eprintln!("[ai] {e}");
                }
            }
            Ok(text)
        })
    } else {
        result
    };
    let status = if result.is_ok() {
        "completed"
    } else if result.as_ref().err().is_some_and(|e| e.contains("已取消")) {
        "stopped"
    } else {
        "failed"
    };
    let close_reason = result
        .as_ref()
        .err()
        .map(|e| crate::runs::format_close_reason("无头 Agent 执行失败", e));
    let closed = crate::runs::close_run_with_result(
        &run.id,
        None,
        status,
        exit_code,
        close_reason.as_deref(),
    );
    let _ = fs::remove_dir_all(&cwd);
    closed.map_err(|e| format!("Agent 已退出，但运行状态保存失败：{e}"))?;
    result
}

/// 项目助手 / 研讨「只读查看项目文件」（2026-11-04 立，2026-11-14 扩展到四家）：
/// - Claude Code、Codex：不落盘（花费从输出直接记账）+ 进程级只读（Claude 白名单只读工具 + `--strict-mcp-config`，Codex `-s read-only`）
/// - Kimi Code（2.x）：0600 临时 `--agent-file` 白名单锁定 `Read / Glob / Grep / ReadMediaFile`（自动屏蔽 Bash / Write / 子代理 / MCP）
/// - Grok Build：`--permission-mode dontAsk --sandbox read-only --disable-web-search --no-subagents --tools read_file,list_dir,grep --deny use_tool`
/// Kimi / Grok 的会话会落盘：按会话 id 标 `internal` 并记入 `set_session_profile`（不进项目聊天列表、用量由会话扫描单次入账不双计）。
pub(crate) const INSPECT_UNSUPPORTED: &str = "INSPECT_UNSUPPORTED";
const CLAUDE_INSPECT_TOOLS: &str = "Read Grep Glob";
const CLAUDE_INSPECT_TOOLS_MIN: (u32, u32, u32) = (2, 1, 186);
const GROK_INSPECT_TOOLS: &str = "read_file,list_dir,grep";
const KIMI_INSPECT_AGENT_MD: &str = "\
---
name: mesa-readonly
description: Mesa read-only project inspector
tools:
  - Read
  - Glob
  - Grep
  - ReadMediaFile
subagents: []
---
You are a read-only inspector. Never modify files or execute commands.
";

struct TempFileGuard(PathBuf);
impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn write_kimi_inspect_agent_file(extra_system: Option<&str>) -> Result<TempFileGuard, String> {
    let path = std::env::temp_dir().join(format!("ccode-kimi-inspect-{}.md", uuid::Uuid::new_v4()));
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    use std::io::Write;
    let mut body = KIMI_INSPECT_AGENT_MD.to_string();
    if let Some(extra) = extra_system.map(str::trim).filter(|s| !s.is_empty()) {
        body.push_str("\n\n");
        body.push_str(extra);
        body.push('\n');
    }
    let mut file = opts.open(&path).map_err(|e| format!("创建只读 agent 定义失败: {e}"))?;
    file.write_all(body.as_bytes())
        .and_then(|_| file.sync_all())
        .map_err(|e| {
            let _ = fs::remove_file(&path);
            format!("写入只读 agent 定义失败: {e}")
        })?;
    Ok(TempFileGuard(path))
}

/// 从 Kimi 落盘的 `wire.jsonl` 提取本次会话的 `usage.record`，用于给研讨 / 项目助手显示当次花费（不写库）
pub(crate) fn kimi_wire_usage_events(
    wire_text: &str,
    model: Option<&str>,
    day: &str,
) -> Vec<crate::usage::UsageEvent> {
    let mut out = Vec::new();
    for line in wire_text.lines() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line.trim()) else {
            continue;
        };
        if v.get("type").and_then(|t| t.as_str()) != Some("usage.record") {
            continue;
        }
        let Some(u) = v.get("usage") else {
            continue;
        };
        let num = |k: &str| u.get(k).and_then(|x| x.as_u64()).unwrap_or(0);
        let input = num("inputOther");
        let output = num("output");
        let cache_read = num("inputCacheRead");
        let cache_write = num("inputCacheCreation");
        if input + output + cache_read + cache_write == 0 {
            continue;
        }
        out.push(crate::usage::UsageEvent {
            day: day.to_string(),
            model: model.unwrap_or("").to_string(),
            input,
            output,
            cache_read,
            cache_write,
            ..Default::default()
        });
    }
    out
}

fn kimi_session_usage_events(
    session_id: &str,
    model: Option<&str>,
    day: &str,
    extra_kimi_home: Option<&str>,
) -> Vec<crate::usage::UsageEvent> {
    let kimi_root = extra_kimi_home
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| crate::sessions::SessionRoots::current().map(|r| r.kimi_code));
    let Some(index_text) = kimi_root.and_then(|r| fs::read_to_string(r.join("session_index.jsonl")).ok()) else {
        return Vec::new();
    };
    let session_dir = index_text.lines().rev().find_map(|line| {
        let v: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
        (v.get("sessionId").and_then(|s| s.as_str()) == Some(session_id))
            .then(|| v.get("sessionDir").and_then(|s| s.as_str()).map(PathBuf::from))
            .flatten()
    });
    let Some(wire_text) = session_dir
        .and_then(|d| fs::read_to_string(d.join("agents").join("main").join("wire.jsonl")).ok())
    else {
        return Vec::new();
    };
    kimi_wire_usage_events(&wire_text, model, day)
}

/// images：附图（项目助手 / 研讨粘贴的截图）。Codex 用自带的 `--image=a,b` 附在这条消息上；
/// Claude Code / Kimi Code / Grok Build 由提示词点名路径，各自用只读读文件/媒体工具打开
///（Claude 与 Kimi 经 `--add-dir` 放行额外目录；Grok `--sandbox read-only` 本就能读别处，且 1.0.77 传 `--add-dir` 会拒建会话）
pub(crate) fn inspect_readonly_args(
    agent: &str,
    prompt: &str,
    extra_dirs: &[String],
    stream: bool,
    images: &[String],
    claude_version: Option<(u32, u32, u32)>,
    kimi_agent_file: Option<&str>,
) -> Option<Vec<String>> {
    match agent {
        "claude-code" => {
            // 不支持 `--tools` + `--strict-mcp-config` 的旧版/未知版本 Claude 一律拒做只读无头来宾（不降级黑名单）
            if !claude_version.is_some_and(|v| v >= CLAUDE_INSPECT_TOOLS_MIN) {
                return None;
            }
            let mut a: Vec<String> = if stream {
                claude_stream_args(prompt)
            } else {
                vec![
                    "-p".into(),
                    prompt.into(),
                    "--output-format".into(),
                    "json".into(),
                    "--no-session-persistence".into(),
                ]
            };
            a.extend([
                "--permission-mode".to_string(),
                "dontAsk".into(),
                "--permission-prompts".into(),
                "none".into(),
                "--no-chrome".into(),
                "--tools".into(),
                CLAUDE_INSPECT_TOOLS.into(),
                "--strict-mcp-config".into(),
            ]);
            for d in extra_dirs {
                a.push("--add-dir".into());
                a.push(d.clone());
            }
            Some(a)
        }
        "codex" => {
            let mut a: Vec<String> = vec![
                "exec".into(),
                "--skip-git-repo-check".into(),
                "--ephemeral".into(),
                "--json".into(),
                "-s".into(),
                "read-only".into(),
                "-c".into(),
                r#"approval_policy="never""#.into(),
                "-c".into(),
                "mcp_servers={}".into(),
            ];
            if !images.is_empty() {
                a.push(format!("--image={}", images.join(",")));
            }
            a.push(prompt.into());
            Some(a)
        }
        "kimi" => {
            let agent_file = kimi_agent_file?;
            let mut a: Vec<String> = vec![
                "--agent-file".into(),
                agent_file.into(),
                "-p".into(),
                prompt.into(),
                "--output-format".into(),
                "stream-json".into(),
            ];
            for d in extra_dirs {
                a.push("--add-dir".into());
                a.push(d.clone());
            }
            Some(a)
        }
        "grok" => Some(vec![
            "-p".into(),
            prompt.into(),
            "--output-format".into(),
            "streaming-json".into(),
            "--permission-mode".into(),
            "dontAsk".into(),
            "--sandbox".into(),
            "read-only".into(),
            "--disable-web-search".into(),
            "--no-subagents".into(),
            "--tools".into(),
            GROK_INSPECT_TOOLS.into(),
            "--deny".into(),
            "use_tool".into(),
        ]),
        _ => None,
    }
}

/// 带图时提示词前面加的一段：Claude / Kimi / Grok 要自己用读文件工具打开（点名路径），Codex 图已附在消息上
/// 从项目 `.ccode/project.toml` 读取只读阶段允许放回的学术 MCP 白名单（`[readonly] allow_mcps = [...]`）。
fn load_project_readonly_allow_mcps(project_root: &std::path::Path) -> Vec<String> {
    let Ok(text) = fs::read_to_string(project_root.join(".ccode").join("project.toml")) else {
        return Vec::new();
    };
    let Ok(val) = toml::from_str::<toml::Value>(&text) else {
        return Vec::new();
    };
    val.get("readonly")
        .and_then(|v| v.get("allow_mcps"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn image_prompt_note(agent: &str, images: &[String]) -> String {
    if images.is_empty() {
        return String::new();
    }
    let list = images.iter().map(|p| format!("- {p}")).collect::<Vec<_>>().join("\n");
    match agent {
        "claude-code" => format!(
            "用户随问题附了 {} 张截图，回答前先用 Read 工具逐张打开看（图里的报错、界面状态是这次提问的关键）：\n{list}\n\n",
            images.len()
        ),
        "kimi" => format!(
            "用户随问题附了 {} 张截图，回答前先用 ReadMediaFile 工具逐张打开看（图里的报错、界面状态是这次提问的关键）：\n{list}\n\n",
            images.len()
        ),
        "grok" => format!(
            "用户随问题附了 {} 张截图，回答前先用 read_file 工具逐张打开看（图里的报错、界面状态是这次提问的关键）：\n{list}\n\n",
            images.len()
        ),
        _ => format!("用户随问题附了 {} 张截图（已附在这条消息里），回答前先看图，图里的报错、界面状态是这次提问的关键。\n\n", images.len()),
    }
}

pub(crate) const EMPTY_REPLY_ERROR: &str = "AI 返回为空（无文本输出）";

pub(crate) fn ai_inspect_readonly(
    profiles: Vec<Profile>,
    profile_id: Option<String>,
    model: Option<String>,
    project_root: &std::path::Path,
    extra_dirs: &[String],
    prompt: String,
    effort: Option<&str>,
    mut on_line: Option<&mut dyn FnMut(&str)>,
    cost_out: Option<&mut Option<f64>>,
    images: &[String],
) -> Result<String, String> {
    if !project_root.is_dir() {
        return Err("项目文件夹不在了".into());
    }
    let streaming = on_line.is_some();
    let settings = crate::settings::read_current_checked()?;
    let fn_key = "project-assistant";
    let explicit_id = profile_id.clone().filter(|v| !v.trim().is_empty());
    let fork_sid = FORK_SESSION.with(|f| f.borrow().clone());

    let mut dirs: Vec<String> = extra_dirs
        .iter()
        .filter(|d| std::path::Path::new(d.as_str()).is_dir())
        .take(8)
        .cloned()
        .collect();
    // 附图所在目录也给需要 `--add-dir` 的家读（Claude / Kimi）
    for img in images {
        if let Some(parent) = std::path::Path::new(img).parent().map(|p| p.to_string_lossy().into_owned()) {
            if !dirs.iter().any(|d| crate::paths::same_path(d, &parent)) {
                dirs.push(parent);
            }
        }
    }

    // 直连只读快路径：未要求复用 Claude 实时会话分叉时，支持直连网关（gw:*）或任意普通 API 连接
    // 直接运行内置物理只读代理（0 冷启动、不限 4 家 CLI、流式推送步骤与正文）
    let run_direct = |target: &crate::direct_llm::DirectTarget,
                      on_line_opt: &mut Option<&mut dyn FnMut(&str)>,
                      cost_slot: Option<&mut Option<f64>>|
     -> Result<String, String> {
        let mut bridge = |u: crate::project_assistant::StreamUpdate| {
            if let Some(cb) = on_line_opt.as_deref_mut() {
                cb(&crate::direct_agent::stream_update_compat_line(&u));
            }
        };
        let update_cb: Option<&mut (dyn FnMut(crate::project_assistant::StreamUpdate) + '_)> =
            if streaming { Some(&mut bridge) } else { None };
        let (text, cost) = crate::direct_agent::run_direct_readonly_inspect(
            target,
            project_root,
            &dirs,
            prompt.clone(),
            images,
            {
                let t = ai_effort::timeouts_for_effort(effort, true);
                if streaming { t.total_cap } else { t.non_streaming_cap }
            },
            ai_effort::timeouts_for_effort(effort, true).idle_cap,
            update_cb,
            notify_run_started,
        )?;
        if let Some(out) = cost_slot {
            *out = cost;
        }
        Ok(text)
    };

    if fork_sid.is_none() {
        if let Some(gw_target) = resolve_direct_gateway_choice(
            &settings,
            explicit_id.as_deref(),
            model.as_deref(),
            Some(fn_key),
            effort,
            false,
        )? {
            return run_direct(&gw_target, &mut on_line, cost_out);
        }
    }

    let fn_profile = settings.ai_profiles.as_ref().and_then(|m| m.get(fn_key).cloned());
    let fn_model = settings
        .ai_profile_models
        .as_ref()
        .and_then(|m| m.get(fn_key))
        .map(String::as_str);
    let profile = resolve_profile_from(
        profiles,
        explicit_id.clone(),
        fn_profile.clone(),
        settings.ai_profile_id.clone(),
        &settings.hidden_profiles.unwrap_or_default().into_iter().collect(),
    )?;
    let preferred = preferred_ai_model(
        &profile.id,
        explicit_id.as_deref(),
        fn_profile.as_deref(),
        fn_model,
        settings.ai_profile_id.as_deref(),
        settings.ai_model.as_deref(),
    );
    let selected_for_direct = pick_listed_model(&profile.models, model.as_deref().or(preferred));

    // Claude 原生分叉需走 `--resume --fork-session` 以命中原会话上下文与服务端缓存；
    // 其余场景凡普通 API 连接一律走内置只读引擎。
    let keep_claude_fork = fork_sid.is_some() && profile.agent == "claude-code";
    if !keep_claude_fork {
        if let Some(target) = crate::direct_llm::target_from_profile(
            &profile,
            selected_for_direct.as_deref(),
            effort,
            false,
        )? {
            return run_direct(&target, &mut on_line, cost_out);
        }
    }

    let prompt = format!("{}{}", image_prompt_note(&profile.agent, images), prompt);
    if profile.agent == "agy" {
        return crate::agy_readonly::inspect_readonly_with_profile(
            profile, model.as_deref(), preferred, effort, project_root, &dirs, &prompt, images,
            {
                let t = ai_effort::timeouts_for_effort(effort, true);
                if streaming { t.total_cap } else { t.non_streaming_cap }
            }, ai_effort::timeouts_for_effort(effort, true).idle_cap, on_line, notify_run_started,
        );
    }
    let claude_version = (profile.agent == "claude-code").then(|| agents::cli_version("claude-code")).flatten();
    let kimi_guard = if profile.agent == "kimi" && agents::kimi_variant() != Some("legacy") {
        let acc_kind = if profile.account_type == profiles::AccountType::Official { "official" } else { "api" };
        let (bin, ver) = crate::agent_instructions::detect_agent_fast("kimi");
        let extra_sys = crate::agent_instructions::resolve_effective_for_runtime(
            "kimi",
            Some(&profile.id),
            crate::agent_instructions::InstructionPathKind::HeadlessInspect,
            acc_kind,
            bin.is_some(),
            ver.as_deref(),
            false,
            Some(project_root),
        )?
        .combined_text;
        Some(write_kimi_inspect_agent_file(Some(&extra_sys))?)
    } else {
        None
    };
    let kimi_agent_path = kimi_guard.as_ref().map(|g| g.0.to_string_lossy().into_owned());
    let Some(mut args) = inspect_readonly_args(
        &profile.agent,
        &prompt,
        &dirs,
        on_line.is_some(),
        images,
        claude_version,
        kimi_agent_path.as_deref(),
    ) else {
        return Err(format!("{INSPECT_UNSUPPORTED}: {}", profile.agent));
    };
    // Codex 只读模式默认 `-c mcp_servers={}` 清空全部外部 MCP；若项目档案卡显式声明了只读学术 MCP 白名单，则在 prompt 前放回
    if profile.agent == "codex" {
        let allow_mcps = load_project_readonly_allow_mcps(project_root);
        let restored = crate::mcp::codex_allowed_mcp_override_args(&allow_mcps);
        if !restored.is_empty() && !args.is_empty() {
            let prompt_tail = args.pop().unwrap();
            args.extend(restored);
            args.push(prompt_tail);
        }
    }
    // 问它一句（不打断，2026-11-11）：Claude Code 原生分叉——接上那段会话的记忆另起一份，配 --no-session-persistence 不落盘，
    // 原会话一个字不动；只认 Claude Code（Codex 的 fork 只有交互形态，exec resume 会写回原会话）
    if profile.agent == "claude-code" {
        if let Some(sid) = fork_sid {
            args.extend(["--resume".to_string(), sid, "--fork-session".into()]);
        }
    }
    let _ = agents::binary_for(&profile.agent)
        .ok_or_else(|| format!("profile 所属 agent 不支持无头调用: {}", profile.agent))?;
    let binary_path = agents::resolve_profile_binary(&profile)?;
    let key = profiles::get_key_for_profile(&profile)?;
    agents::ensure_launch_credentials(&profile, key.as_deref())?;
    let mut profile = profile;
    let selected = pick_listed_model(&profile.models, model.as_deref());
    if let Some(level) = effort.map(str::trim).filter(|s| !s.is_empty()) {
        profile.request_policy.reasoning_effort = Some(level.to_string());
    }
    crate::combo::apply_to_profile(&mut profile, selected.as_deref());
    agents::validate_launch_compatibility(&profile, selected.as_deref())?;
    let mut plan = agents::launch_plan(&profile, key, selected.as_deref())?;
    if profile.agent == "claude-code" {
        crate::chat_channel::merge_settings_key(
            &mut plan.args,
            "disableAllHooks",
            serde_json::Value::Bool(true),
        );
    }
    plan.args
        .extend(agents::codex_headless_catalog_args(&profile, selected.as_deref())?);
    let ephemeral = oneshot_is_ephemeral(&profile.agent);
    let (lock_id, lock_args) = if ephemeral {
        (None, Vec::new())
    } else {
        lock_headless_session(&profile.agent)
    };
    if let Some(id) = &lock_id {
        let _ = crate::sessions::mark_session_internal(&profile.agent, id);
        let _ = crate::sessions::set_session_profile(
            &profile.agent,
            id,
            &profile.id,
            selected.as_deref().map(|m| (m, "")),
        );
    }
    let mut cmd = crate::process::background_command(&binary_path);
    for a in compose_headless_args(&profile.agent, &plan.args, &args) {
        cmd.arg(a);
    }
    for a in lock_args {
        cmd.arg(a);
    }
    for (k, v) in &plan.env {
        cmd.env(k, v);
    }
    for k in &plan.env_remove {
        cmd.env_remove(k);
    }
    for (k, v) in crate::mcp::spawn_env_secrets() {
        cmd.env(k, v);
    }
    for (k, v) in crate::session_secrets::env_pairs_for_cwd(&project_root.to_string_lossy()) {
        cmd.env(k, v);
    }
    cmd.current_dir(project_root);
    let host = endpoint_host(profile.base_url.as_deref());
    let root_text = project_root.to_string_lossy().into_owned();
    // internal：不进项目的运行列表、任务面板「过程」与卡点
    let run = crate::runs::open_headless_with_root(
        Some(&root_text),
        &profile.agent,
        &profile.id,
        &root_text,
        "headless:ai-prompt:project-assistant-inspect",
        false,
        "discuss",
    )?;
    if let Err(error) = crate::runs::claim_start(&run.id).and_then(|_| crate::runs::mark_started(&run.id)) {
        let _ = crate::runs::close_run_with_result(&run.id, None, "failed", None, Some("无头 Run 状态登记失败"));
        return Err(error);
    }
    notify_run_started(&run.id);
    let mut on_line = on_line;
    let mut pending: Vec<u8> = Vec::new();
    let mut feed = |bytes: &[u8]| {
        if let Some(cb) = on_line.as_mut() {
            feed_lines(&mut pending, bytes, *cb);
        }
    };
    let mut session_id: Option<String> = None;
    let mut exit_code: Option<i32> = None;
    let raw_result = run_capture_with(
        Some(&profile.agent),
        host.as_deref(),
        &mut cmd,
        {
            let t = ai_effort::timeouts_for_effort(profile.request_policy.reasoning_effort.as_deref(), true);
            if streaming { t.total_cap } else { t.non_streaming_cap }
        },
        streaming.then_some(ai_effort::timeouts_for_effort(profile.request_policy.reasoning_effort.as_deref(), true).idle_cap),
        Some(&run.id),
        &mut session_id,
        &mut exit_code,
        Some(&mut feed),
    );
    drop(kimi_guard);
    if lock_id.is_none() {
        if let Some(sid) = &session_id {
            let _ = crate::sessions::set_session_profile(
                &profile.agent,
                sid,
                &profile.id,
                selected.as_deref().map(|m| (m, "")),
            );
        }
    }
    let result = raw_result.and_then(|raw| {
        let today = crate::usage::today_local();
        let (text, mut events) = parse_oneshot_output(&profile.agent, &raw, selected.as_deref(), &today)?;
        if events.is_empty() && profile.agent == "kimi" {
            if let Some(sid) = session_id.as_deref() {
                events = kimi_session_usage_events(
                    sid,
                    selected.as_deref(),
                    &today,
                    profile.extra_env.get("KIMI_CODE_HOME").map(String::as_str),
                );
            }
        }
        if let Some(out) = cost_out {
            *out = crate::usage::events_cost_usd(&events);
        }
        // 不落盘调用直接写 usage_daily；落盘会话（Kimi / Grok）已标 internal 并登记连接模型，由会话扫描单次入账
        if ephemeral {
            if let Err(e) = crate::usage::record_ephemeral_usage(
                &profile.agent,
                &format!("ephemeral-{}", run.id),
                &root_text,
                profile.account_type == crate::profiles::AccountType::Official,
                &events,
            ) {
                eprintln!("[ai] {e}");
            }
        }
        Ok(text)
    });
    let status = if result.is_ok() {
        "completed"
    } else if result.as_ref().err().is_some_and(|e| e.contains("已取消")) {
        "stopped"
    } else {
        "failed"
    };
    let close_reason = result
        .as_ref()
        .err()
        .map(|e| crate::runs::format_close_reason("项目助手只读查看失败", e));
    let _ = crate::runs::close_run_with_result(
        &run.id,
        None,
        status,
        exit_code,
        close_reason.as_deref(),
    );
    result
}

/// 项目助手「真 Agent 模式」不支持该 CLI 时返回的标记前缀（调用方自动切到同源 Rust 精简上下文回落模式）
pub(crate) const ASSISTANT_AGENT_UNSUPPORTED: &str = "ASSISTANT_AGENT_UNSUPPORTED";

pub(crate) struct AssistantAgentReq {
    pub profiles: Vec<Profile>,
    pub profile_id: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub project_root: std::path::PathBuf,
    pub extra_dirs: Vec<String>,
    pub system_prompt: String,
    pub user_prompt: String,
    pub resume_session_id: Option<String>,
    pub helper_path: std::path::PathBuf,
    pub proposals_path: std::path::PathBuf,
    pub images: Vec<String>,
    pub include_guide: bool,
}

pub(crate) struct AssistantAgentRes {
    pub text: String,
    pub session_id: Option<String>,
    pub agent: String,
    pub profile_id: String,
    pub model: Option<String>,
    pub cost_usd: Option<f64>,
}

struct TempConfigGuard(std::path::PathBuf);
impl Drop for TempConfigGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn write_assistant_mcp_config(
    helper: &std::path::Path,
    project_root: &std::path::Path,
    proposals_path: &std::path::Path,
    include_guide: bool,
) -> Result<TempConfigGuard, String> {
    let dir = std::env::temp_dir();
    let path = dir.join(format!("mesa-assistant-mcp-{}.json", uuid::Uuid::new_v4()));
    let mut args = vec![
        "assistant-mcp".to_string(),
        "--project".to_string(),
        project_root.to_string_lossy().into_owned(),
        "--proposals".to_string(),
        proposals_path.to_string_lossy().into_owned(),
    ];
    if !include_guide {
        args.push("--no-guide".to_string());
    }
    let cfg = serde_json::json!({
        "mcpServers": {
            "mesa": {
                "command": helper.to_string_lossy(),
                "args": args
            }
        }
    });
    let bytes = serde_json::to_vec(&cfg).map_err(|e| e.to_string())?;
    crate::storage::atomic_write(&path, &bytes, true)?;
    Ok(TempConfigGuard(path))
}

/// 组装第一档项目助手持久只读 Agent 参数（测试向后兼容封装，默认包含说明书工具）
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn assistant_agent_args(
    agent: &str,
    plan_args: &[String],
    system_prompt: &str,
    user_prompt: &str,
    resume_session_id: Option<&str>,
    new_session_id: Option<&str>,
    mcp_config_path: Option<&std::path::Path>,
    helper_path: &std::path::Path,
    project_root: &std::path::Path,
    proposals_path: &std::path::Path,
    extra_dirs: &[String],
    images: &[String],
) -> Option<Vec<String>> {
    assistant_agent_args_with_guide(
        agent,
        plan_args,
        system_prompt,
        user_prompt,
        resume_session_id,
        new_session_id,
        mcp_config_path,
        helper_path,
        project_root,
        proposals_path,
        extra_dirs,
        images,
        true,
    )
}

#[allow(clippy::too_many_arguments)]
fn assistant_agent_args_with_guide(
    agent: &str,
    plan_args: &[String],
    system_prompt: &str,
    user_prompt: &str,
    resume_session_id: Option<&str>,
    new_session_id: Option<&str>,
    mcp_config_path: Option<&std::path::Path>,
    helper_path: &std::path::Path,
    project_root: &std::path::Path,
    proposals_path: &std::path::Path,
    extra_dirs: &[String],
    images: &[String],
    include_guide: bool,
) -> Option<Vec<String>> {
    match agent {
        "claude-code" => {
            let mcp_path = mcp_config_path?;
            let mut out = plan_args.to_vec();
            out.extend([
                "-p".to_string(),
                user_prompt.to_string(),
                "--output-format".into(),
                "stream-json".into(),
                "--verbose".into(),
                "--include-partial-messages".into(),
                "--permission-mode".into(),
                "dontAsk".into(),
                "--permission-prompts".into(),
                "none".into(),
                "--no-chrome".into(),
                "--tools".into(),
                CLAUDE_INSPECT_TOOLS.into(),
                "--strict-mcp-config".into(),
                "--mcp-config".into(),
                mcp_path.to_string_lossy().into_owned(),
                "--allowedTools".into(),
                format!("{CLAUDE_INSPECT_TOOLS},mcp__mesa__*"),
                "--append-system-prompt".into(),
                system_prompt.to_string(),
            ]);
            if let Some(sid) = resume_session_id {
                out.extend(ai_effort::headless_resume_args("claude-code", sid).ok()?);
            } else if let Some(sid) = new_session_id {
                out.extend(["--session-id".into(), sid.to_string()]);
            }
            for d in extra_dirs {
                out.push("--add-dir".into());
                out.push(d.clone());
            }
            Some(out)
        }
        "codex" => {
            let helper_str = serde_json::to_string(&helper_path.to_string_lossy().into_owned()).ok()?;
            let mut mcp_args_vec = vec![
                "assistant-mcp".to_string(),
                "--project".into(),
                project_root.to_string_lossy().into_owned(),
                "--proposals".into(),
                proposals_path.to_string_lossy().into_owned(),
            ];
            if !include_guide {
                mcp_args_vec.push("--no-guide".into());
            }
            let mcp_args_toml = serde_json::to_string(&mcp_args_vec).ok()?;
            let mut out = Vec::new();
            if let Some(sid) = resume_session_id {
                out.extend(["exec".to_string(), "resume".into(), "--skip-git-repo-check".into()]);
                out.extend(strip_sandbox_args(plan_args));
                out.extend([
                    "--json".into(),
                    "-c".into(),
                    r#"sandbox_mode="read-only""#.into(),
                    "-c".into(),
                    r#"approval_policy="never""#.into(),
                    "-c".into(),
                    "mcp_servers={}".into(),
                    "-c".into(),
                    format!("mcp_servers.mesa.command={helper_str}"),
                    "-c".into(),
                    format!("mcp_servers.mesa.args={mcp_args_toml}"),
                ]);
                for img in images {
                    out.push("-i".into());
                    out.push(img.clone());
                }
                out.push(sid.to_string());
                out.push(user_prompt.to_string());
            } else {
                out.extend(["exec".to_string(), "--skip-git-repo-check".into()]);
                out.extend(strip_sandbox_args(plan_args));
                out.extend([
                    "--json".into(),
                    "-s".into(),
                    "read-only".into(),
                    "-c".into(),
                    r#"approval_policy="never""#.into(),
                    "-c".into(),
                    "mcp_servers={}".into(),
                    "-c".into(),
                    format!("mcp_servers.mesa.command={helper_str}"),
                    "-c".into(),
                    format!("mcp_servers.mesa.args={mcp_args_toml}"),
                ]);
                for img in images {
                    out.push("-i".into());
                    out.push(img.clone());
                }
                out.push(format!("{system_prompt}\n\n---\n用户问题：\n{user_prompt}"));
            }
            Some(out)
        }
        _ => None,
    }
}

/// 判断工具名是否为项目助手的提议工具（写入 proposals.json 的 4 个工具，不是只读查数工具）
pub(crate) fn is_assistant_proposal_tool(name: &str) -> bool {
    let norm = name
        .strip_prefix("mcp__mesa__")
        .or_else(|| name.strip_prefix("mcp_mesa_"))
        .or_else(|| name.strip_prefix("mesa."))
        .unwrap_or(name);
    matches!(
        norm,
        "propose_main_chat_action"
            | "propose_work_order"
            | "propose_rework"
            | "propose_memory"
            | "propose_expert"
            | "apply_draft"
            | "update_project_settings"
            | "suggest_actions"
    )
}

/// 从第一档 Agent 流式输出提取完整最终回答：
/// 当模型先写出完整正文、再调提议工具（如 `suggest_actions` / `propose_work_order`）、最后补一句「简而言之」时，
/// Claude `result` 和 Codex 最后一条 `agent_message` 都只会保留最后一句。
/// 这里按「最后一次只读/非提议工具调用之后的所有 assistant 正文」拼接（只读工具前的过渡句照常丢弃），避免正文被截断成一句小结。
pub(crate) fn extract_assistant_agent_text(agent: &str, raw: &str, fallback_text: &str) -> String {
    use serde_json::Value;
    let mut segments: Vec<String> = Vec::new();
    let push_seg = |segs: &mut Vec<String>, text: &str| {
        let t = text.trim();
        if t.is_empty() {
            return;
        }
        if segs.last().map(String::as_str) == Some(t) {
            return;
        }
        segs.push(t.to_string());
    };
    match agent {
        "claude-code" => {
            for line in raw.lines() {
                let Ok(v) = serde_json::from_str::<Value>(line.trim()) else {
                    continue;
                };
                if v.get("type").and_then(Value::as_str) != Some("assistant") {
                    continue;
                }
                let Some(content) = v
                    .get("message")
                    .and_then(|m| m.get("content"))
                    .and_then(Value::as_array)
                else {
                    continue;
                };
                let mut turn_text = String::new();
                let mut has_non_proposal_tool = false;
                for item in content {
                    match item.get("type").and_then(Value::as_str) {
                        Some("text") => {
                            if let Some(t) = item.get("text").and_then(Value::as_str) {
                                turn_text.push_str(t);
                            }
                        }
                        Some("tool_use") => {
                            let name = item.get("name").and_then(Value::as_str).unwrap_or("");
                            if !is_assistant_proposal_tool(name) {
                                has_non_proposal_tool = true;
                            }
                        }
                        _ => {}
                    }
                }
                if has_non_proposal_tool {
                    segments.clear();
                } else {
                    push_seg(&mut segments, &turn_text);
                }
            }
        }
        "codex" => {
            for line in raw.lines() {
                let Ok(v) = serde_json::from_str::<Value>(line.trim()) else {
                    continue;
                };
                if v.get("type").and_then(Value::as_str) != Some("item.completed") {
                    continue;
                }
                let Some(item) = v.get("item") else {
                    continue;
                };
                match item.get("type").and_then(Value::as_str) {
                    Some("command_execution") => {
                        segments.clear();
                    }
                    Some("mcp_tool_call") => {
                        let tool = item
                            .get("tool")
                            .or_else(|| item.get("name"))
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        if !is_assistant_proposal_tool(tool) {
                            segments.clear();
                        }
                    }
                    Some("agent_message") => {
                        if let Some(t) = item.get("text").and_then(Value::as_str) {
                            push_seg(&mut segments, t);
                        }
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
    let fb = fallback_text.trim();
    if !fb.is_empty() && !segments.iter().any(|s| s == fb || s.ends_with(fb)) {
        segments.push(fb.to_string());
    }
    if segments.is_empty() {
        fb.to_string()
    } else {
        segments.join("\n\n")
    }
}

/// 项目助手第一档持久只读 Agent + MCP 工具支持判定（Claude Code / Codex / Kimi Code ACP；覆盖其下全部第三方网关）
pub(crate) fn assistant_tier1_supported(agent: &str) -> bool {
    match agent {
        "claude-code" | "codex" => true,
        "kimi" => {
            agents::kimi_variant() != Some("legacy")
                && crate::chat_channel::acp_native_supported("kimi")
        }
        _ => false,
    }
}

const MESA_ASSISTANT_MCP_TOOLS: &[&str] = &[
    "brief_for",
    "project_overview",
    "group_status",
    "step_detail",
    "list_files",
    "recent_errors",
    "project_knowledge",
    "recent_consults",
    "search_guide",
    "read_guide",
    "propose_work_order",
    "propose_rework",
    "propose_memory",
    "update_project_settings",
    "suggest_actions",
    "ask",
    "task_status",
    "stop",
    "propose_expert",
    "consult",
    "apply_draft",
];

const ACP_ASSISTANT_READONLY_TOOLS: &[&str] = &[
    "Read",
    "ReadMediaFile",
    "ReadFile",
    "Glob",
    "Grep",
    "LS",
    "read_file",
    "list_dir",
    "grep",
    "glob",
    "view_file",
    "find_by_name",
];

fn normalize_acp_tool_token(raw: &str) -> &str {
    raw.trim()
        .split(|c: char| c.is_whitespace() || c == '(')
        .next()
        .unwrap_or("")
        .trim_end_matches(':')
}

fn strip_mesa_mcp_prefix(name: &str) -> &str {
    name.strip_prefix("mcp__mesa__")
        .or_else(|| name.strip_prefix("mcp_mesa_"))
        .or_else(|| name.strip_prefix("mesa__"))
        .or_else(|| name.strip_prefix("mesa."))
        .or_else(|| name.strip_prefix("mesa/"))
        .or_else(|| name.strip_prefix("mesa:"))
        .unwrap_or(name)
}

/// 构造 ACP v1 `session/new` / `session/load` 的 `mcpServers` 参数（零污染临时挂接 `mesa_helper assistant-mcp`）
#[cfg(test)]
pub(crate) fn acp_assistant_mcp_servers(
    helper_path: &std::path::Path,
    project_root: &std::path::Path,
    proposals_path: &std::path::Path,
) -> serde_json::Value {
    acp_assistant_mcp_servers_with_guide(helper_path, project_root, proposals_path, true)
}

fn acp_assistant_mcp_servers_with_guide(
    helper_path: &std::path::Path,
    project_root: &std::path::Path,
    proposals_path: &std::path::Path,
    include_guide: bool,
) -> serde_json::Value {
    let clean = |p: &std::path::Path| {
        crate::paths::strip_verbatim(p.to_path_buf())
            .to_string_lossy()
            .into_owned()
    };
    let mut args = vec![
        "assistant-mcp".to_string(),
        "--project".to_string(),
        clean(project_root),
        "--proposals".to_string(),
        clean(proposals_path),
    ];
    if !include_guide {
        args.push("--no-guide".to_string());
    }
    serde_json::json!([{
        "name": "mesa",
        "command": clean(helper_path),
        "args": args,
        "env": []
    }])
}

/// 项目助手 ACP 审批严格只读白名单（fail-closed）：
/// 仅放行 Mesa 专属 12 个 MCP 工具与内置只读文件/检索工具；凡写文件、跑命令、外网抓取、子 Agent 与未知工具一律拒绝。
pub(crate) fn acp_assistant_tool_allowed(tool_call: &serde_json::Value) -> bool {
    let kind = tool_call
        .get("kind")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    if matches!(kind.as_str(), "execute" | "edit" | "delete" | "move" | "fetch") {
        return false;
    }
    let meta = tool_call.get("_meta");
    let candidates = [
        meta.and_then(|m| m.get("toolName"))
            .and_then(serde_json::Value::as_str),
        meta.and_then(|m| m.get("codebuddy.ai/toolName"))
            .and_then(serde_json::Value::as_str),
        tool_call.get("name").and_then(serde_json::Value::as_str),
        tool_call.get("title").and_then(serde_json::Value::as_str),
    ];
    for raw in candidates.into_iter().flatten() {
        let raw = raw.trim();
        if raw.is_empty() {
            continue;
        }
        let stripped = raw.strip_prefix("mesa:").map(str::trim_start).unwrap_or(raw);
        let token = normalize_acp_tool_token(stripped);
        let mesa_norm = strip_mesa_mcp_prefix(token);
        if MESA_ASSISTANT_MCP_TOOLS.contains(&mesa_norm) {
            return true;
        }
        if ACP_ASSISTANT_READONLY_TOOLS.contains(&token) {
            return true;
        }
    }
    false
}

fn acp_assistant_permission_reply(params: &serde_json::Value) -> serde_json::Value {
    let tc = params.get("toolCall").unwrap_or(&serde_json::Value::Null);
    let allow = acp_assistant_tool_allowed(tc);
    let opts = params
        .get("options")
        .and_then(serde_json::Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let pick_id = if allow {
        opts.iter()
            .find(|o| matches!(o.get("kind").and_then(serde_json::Value::as_str), Some("allow_once" | "allow_always")))
            .or_else(|| opts.first())
            .and_then(|o| o.get("optionId").and_then(serde_json::Value::as_str))
    } else {
        opts.iter()
            .find(|o| matches!(o.get("kind").and_then(serde_json::Value::as_str), Some("reject_once" | "reject_always")))
            .and_then(|o| o.get("optionId").and_then(serde_json::Value::as_str))
    };
    match pick_id {
        Some(oid) => serde_json::json!({ "outcome": { "outcome": "selected", "optionId": oid } }),
        None => serde_json::json!({ "outcome": { "outcome": "cancelled" } }),
    }
}

fn acp_content_text(v: &serde_json::Value) -> Option<String> {
    let one = |x: &serde_json::Value| -> Option<String> {
        x.get("text")
            .and_then(serde_json::Value::as_str)
            .or_else(|| x.pointer("/content/text").and_then(serde_json::Value::as_str))
            .map(String::from)
    };
    match v {
        serde_json::Value::Array(a) => {
            let parts: Vec<String> = a.iter().filter_map(one).collect();
            (!parts.is_empty()).then(|| parts.join("\n"))
        }
        other => one(other),
    }
}

fn acp_assistant_tool_name_and_input(call: &serde_json::Value) -> (String, serde_json::Value) {
    let meta = call.get("_meta");
    let raw_name = meta
        .and_then(|m| m.get("toolName"))
        .or_else(|| call.get("name"))
        .or_else(|| call.get("title"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .trim();
    let stripped = raw_name
        .strip_prefix("mesa:")
        .map(str::trim_start)
        .unwrap_or(raw_name);
    let name = normalize_acp_tool_token(stripped).to_string();
    let mut input = if let Some(raw) = call.get("rawInput").filter(|v| !v.is_null()) {
        raw.clone()
    } else if let Some(obj) = acp_content_text(call.get("content").unwrap_or(&serde_json::Value::Null))
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .filter(serde_json::Value::is_object)
    {
        obj
    } else {
        serde_json::Value::Null
    };
    if input.is_null() {
        if let Some((_, rest)) = raw_name.split_once(':') {
            let rest = rest.trim();
            if !rest.is_empty() {
                input = serde_json::json!({ "path": rest, "pattern": rest });
            }
        }
    }
    (name, input)
}

fn acp_rpc_error(msg: &serde_json::Value) -> Option<String> {
    let err = msg.get("error")?;
    if err.is_null() {
        return None;
    }
    if let Some(s) = err.as_str() {
        return Some(s.to_string());
    }
    let message = err
        .get("message")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("ACP 调用失败");
    let data = err.get("data").and_then(|d| {
        d.as_str()
            .map(str::to_string)
            .or_else(|| d.get("details").and_then(serde_json::Value::as_str).map(str::to_string))
    });
    Some(match data {
        Some(d) if !d.is_empty() && d != message => format!("{message}（{d}）"),
        _ => message.to_string(),
    })
}

struct AcpAssistantProtocolReq<'a> {
    project_root: &'a std::path::Path,
    extra_dirs: &'a [String],
    system_prompt: &'a str,
    user_prompt: &'a str,
    resume_session_id: Option<&'a str>,
    selected_model: Option<&'a str>,
    effort: Option<&'a str>,
    helper_path: &'a std::path::Path,
    proposals_path: &'a std::path::Path,
    images: &'a [String],
    include_guide: bool,
    total_cap: Duration,
    idle_cap: Duration,
}

struct AcpAssistantProtocolOut {
    session_id: String,
    text: String,
}

#[allow(clippy::too_many_arguments)]
fn wait_acp_reply(
    rx: &std::sync::mpsc::Receiver<Option<serde_json::Value>>,
    write_msg: &mut dyn FnMut(&serde_json::Value) -> Result<(), String>,
    is_cancelled: &dyn Fn() -> bool,
    idle_ms: &dyn Fn() -> u64,
    started: std::time::Instant,
    total_cap: Duration,
    idle_cap: Duration,
    target_id: i64,
    loading: bool,
    cancel_sid: Option<&str>,
    stream: &mut crate::project_assistant::StreamState,
    seen_tool_calls: &mut std::collections::HashSet<String>,
    on_update: &mut Option<&mut (dyn FnMut(crate::project_assistant::StreamUpdate) + '_)>,
) -> Result<serde_json::Value, String> {
    use serde_json::Value;
    loop {
        if is_cancelled() {
            if let Some(sid) = cancel_sid {
                let _ = write_msg(&serde_json::json!({
                    "jsonrpc": "2.0",
                    "method": "session/cancel",
                    "params": { "sessionId": sid }
                }));
            }
            return Err("已取消".into());
        }
        if started.elapsed() > total_cap {
            return Err(format!("AI 调用超时（{}s）。", total_cap.as_secs()));
        }
        if idle_ms() > idle_cap.as_millis() as u64 {
            return Err(format!("AI 调用超时（{}s 没有新输出）。", idle_cap.as_secs()));
        }
        match rx.recv_timeout(Duration::from_millis(80)) {
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
            Ok(None) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return if is_cancelled() {
                    Err("已取消".into())
                } else {
                    Err("Kimi ACP 进程意外退出".into())
                };
            }
            Ok(Some(msg)) => {
                if msg.get("method").and_then(Value::as_str).is_some() && msg.get("id").is_some() {
                    let id = msg.get("id").cloned().unwrap_or(Value::Null);
                    let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
                    if method == "session/request_permission" {
                        let reply = acp_assistant_permission_reply(msg.get("params").unwrap_or(&Value::Null));
                        let _ = write_msg(&serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": reply
                        }));
                    } else {
                        let _ = write_msg(&serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "error": { "code": -32601, "message": format!("unsupported method: {method}") }
                        }));
                    }
                    continue;
                }
                if msg.get("method").and_then(Value::as_str) == Some("session/update") {
                    if !loading {
                        if let Some(update) = msg.pointer("/params/update") {
                            match update.get("sessionUpdate").and_then(Value::as_str) {
                                Some("agent_message_chunk") => {
                                    let delta = update
                                        .pointer("/content/text")
                                        .or_else(|| update.get("text"))
                                        .and_then(Value::as_str)
                                        .unwrap_or("");
                                    if let Some(u) = stream.push_acp_text(delta) {
                                        if let Some(cb) = on_update.as_deref_mut() {
                                            cb(u);
                                        }
                                    }
                                }
                                Some("tool_call") => {
                                    let call_id = update.get("toolCallId").and_then(Value::as_str).unwrap_or("");
                                    if !call_id.is_empty() {
                                        seen_tool_calls.insert(call_id.to_string());
                                    }
                                    let (name, input) = acp_assistant_tool_name_and_input(update);
                                    if let Some(u) = stream.push_acp_tool(&name, &input) {
                                        if let Some(cb) = on_update.as_deref_mut() {
                                            cb(u);
                                        }
                                    }
                                }
                                Some("tool_call_update") => {
                                    let call_id = update.get("toolCallId").and_then(Value::as_str).unwrap_or("");
                                    if call_id.is_empty() || !seen_tool_calls.contains(call_id) {
                                        let (name, input) = acp_assistant_tool_name_and_input(update);
                                        if !name.is_empty() {
                                            if !call_id.is_empty() {
                                                seen_tool_calls.insert(call_id.to_string());
                                            }
                                            if let Some(u) = stream.push_acp_tool(&name, &input) {
                                                if let Some(cb) = on_update.as_deref_mut() {
                                                    cb(u);
                                                }
                                            }
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    continue;
                }
                if msg.get("id").and_then(Value::as_i64) == Some(target_id) {
                    return Ok(msg);
                }
            }
        }
    }
}

fn send_acp_req(
    next_id: &mut i64,
    write_msg: &mut dyn FnMut(&serde_json::Value) -> Result<(), String>,
    method: &str,
    params: serde_json::Value,
) -> Result<i64, String> {
    *next_id += 1;
    let id = *next_id;
    write_msg(&serde_json::json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params
    }))?;
    Ok(id)
}

#[allow(clippy::too_many_arguments)]
fn run_acp_assistant_protocol(
    req: &AcpAssistantProtocolReq<'_>,
    rx: &std::sync::mpsc::Receiver<Option<serde_json::Value>>,
    write_msg: &mut dyn FnMut(&serde_json::Value) -> Result<(), String>,
    is_cancelled: &dyn Fn() -> bool,
    idle_ms: &dyn Fn() -> u64,
    on_session_opened: &mut dyn FnMut(&str),
    mut on_update: Option<&mut (dyn FnMut(crate::project_assistant::StreamUpdate) + '_)>,
) -> Result<AcpAssistantProtocolOut, String> {
    use serde_json::Value;
    let started = std::time::Instant::now();
    let clean_cwd = crate::paths::strip_verbatim(req.project_root.to_path_buf())
        .to_string_lossy()
        .into_owned();
    let mut stream = crate::project_assistant::StreamState::new(clean_cwd.clone());
    let mut seen_tool_calls = std::collections::HashSet::new();
    let mut next_id: i64 = 0;

    // 1. initialize
    let init_id = send_acp_req(
        &mut next_id,
        write_msg,
        "initialize",
        serde_json::json!({
            "protocolVersion": 1,
            "clientCapabilities": {
                "fs": { "readTextFile": false, "writeTextFile": false },
                "terminal": false
            },
            "clientInfo": {
                "name": "mesa-assistant",
                "version": env!("CARGO_PKG_VERSION")
            }
        }),
    )?;
    let init_reply = wait_acp_reply(
        rx,
        write_msg,
        is_cancelled,
        idle_ms,
        started,
        req.total_cap,
        req.idle_cap,
        init_id,
        true,
        None,
        &mut stream,
        &mut seen_tool_calls,
        &mut on_update,
    )?;
    if let Some(err) = acp_rpc_error(&init_reply) {
        return Err(format!("Kimi ACP 初始化失败：{err}"));
    }
    let supports_image = init_reply
        .pointer("/result/agentCapabilities/promptCapabilities/image")
        .or_else(|| init_reply.pointer("/result/capabilities/prompt/image"))
        .and_then(Value::as_bool)
        == Some(true);

    // 2. session/load 或 session/new（挂接零污染 stdio assistant-mcp）
    let mcp_servers = acp_assistant_mcp_servers_with_guide(
        req.helper_path,
        req.project_root,
        req.proposals_path,
        req.include_guide,
    );
    let (sid, opened, is_resumed) = if let Some(resume_sid) = req.resume_session_id {
        let load_id = send_acp_req(
            &mut next_id,
            write_msg,
            "session/load",
            serde_json::json!({
                "sessionId": resume_sid,
                "cwd": clean_cwd,
                "mcpServers": mcp_servers,
            }),
        )?;
        let load_reply = wait_acp_reply(
            rx,
            write_msg,
            is_cancelled,
            idle_ms,
            started,
            req.total_cap,
            req.idle_cap,
            load_id,
            true,
            None,
            &mut stream,
            &mut seen_tool_calls,
            &mut on_update,
        )?;
        if let Some(err) = acp_rpc_error(&load_reply) {
            return Err(format!("Kimi ACP session not found（恢复会话失败：{err}）"));
        }
        let sid = load_reply
            .pointer("/result/sessionId")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(resume_sid)
            .to_string();
        (sid, load_reply, true)
    } else {
        let new_id = send_acp_req(
            &mut next_id,
            write_msg,
            "session/new",
            serde_json::json!({
                "cwd": clean_cwd,
                "mcpServers": mcp_servers,
            }),
        )?;
        let new_reply = wait_acp_reply(
            rx,
            write_msg,
            is_cancelled,
            idle_ms,
            started,
            req.total_cap,
            req.idle_cap,
            new_id,
            false,
            None,
            &mut stream,
            &mut seen_tool_calls,
            &mut on_update,
        )?;
        if let Some(err) = acp_rpc_error(&new_reply) {
            return Err(format!("Kimi ACP 创建会话失败：{err}"));
        }
        let sid = new_reply
            .pointer("/result/sessionId")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .ok_or("Kimi ACP 未返回 sessionId")?
            .to_string();
        (sid, new_reply, false)
    };
    on_session_opened(&sid);

    // 3. 强切 plan 模式（fail-closed：切不进 plan 绝不发 prompt）
    let mode_id = send_acp_req(
        &mut next_id,
        write_msg,
        "session/set_mode",
        serde_json::json!({ "sessionId": sid, "modeId": "plan" }),
    )?;
    let mode_reply = wait_acp_reply(
        rx,
        write_msg,
        is_cancelled,
        idle_ms,
        started,
        req.total_cap,
        req.idle_cap,
        mode_id,
        true,
        None,
        &mut stream,
        &mut seen_tool_calls,
        &mut on_update,
    )?;
    if let Some(err) = acp_rpc_error(&mode_reply) {
        return Err(format!("Kimi ACP 切入只读 plan 模式失败：{err}"));
    }

    // 4. 官方账号多模型核对：若会话可选列表里含 Mesa 选定模型且当前未对齐，则就地切换
    if let Some(want) = req.selected_model.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(opt) = opened
            .pointer("/result/configOptions")
            .and_then(Value::as_array)
            .and_then(|arr| {
                arr.iter().find(|o| {
                    o.get("category").and_then(Value::as_str) == Some("model")
                        || matches!(
                            o.get("configId").or_else(|| o.get("id")).and_then(Value::as_str),
                            Some("model")
                        )
                })
            })
        {
            let cur = opt.get("currentValue").and_then(Value::as_str).unwrap_or("");
            let offered = opt
                .get("options")
                .and_then(Value::as_array)
                .is_some_and(|a| a.iter().any(|x| x.get("value").and_then(Value::as_str) == Some(want)));
            if cur != want && offered {
                let cid = opt
                    .get("configId")
                    .or_else(|| opt.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("model");
                let mid = send_acp_req(
                    &mut next_id,
                    write_msg,
                    "session/set_config_option",
                    serde_json::json!({ "sessionId": sid, "configId": cid, "value": want }),
                )?;
                let _ = wait_acp_reply(
                    rx,
                    write_msg,
                    is_cancelled,
                    idle_ms,
                    started,
                    req.total_cap,
                    req.idle_cap,
                    mid,
                    true,
                    None,
                    &mut stream,
                    &mut seen_tool_calls,
                    &mut on_update,
                );
            }
        } else if let Some(models) = opened.pointer("/result/models") {
            let cur = models.get("currentModelId").and_then(Value::as_str).unwrap_or("");
            let offered = models
                .get("availableModels")
                .and_then(Value::as_array)
                .is_some_and(|a| a.iter().any(|m| m.get("modelId").and_then(Value::as_str) == Some(want)));
            if cur != want && offered {
                let mid = send_acp_req(
                    &mut next_id,
                    write_msg,
                    "session/set_model",
                    serde_json::json!({ "sessionId": sid, "modelId": want }),
                )?;
                let _ = wait_acp_reply(
                    rx,
                    write_msg,
                    is_cancelled,
                    idle_ms,
                    started,
                    req.total_cap,
                    req.idle_cap,
                    mid,
                    true,
                    None,
                    &mut stream,
                    &mut seen_tool_calls,
                    &mut on_update,
                );
            }
        }
    }

    // 4b. 思考档核对：若 ACP configOptions 暴露了思考强度选项且与选定档位不一致，则就地切换
    if let Some(want_eff) = req.effort.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(opt) = opened
            .pointer("/result/configOptions")
            .and_then(Value::as_array)
            .and_then(|arr| {
                arr.iter().find(|o| {
                    o.get("category").and_then(Value::as_str) == Some("thought_level")
                        || matches!(
                            o.get("configId").or_else(|| o.get("id")).and_then(Value::as_str),
                            Some("thought_level" | "reasoning_effort" | "thinking")
                        )
                })
            })
        {
            let cid = opt
                .get("configId")
                .or_else(|| opt.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("thought_level");
            let cur = opt.get("currentValue").and_then(Value::as_str).unwrap_or("");
            let offered: Vec<String> = opt
                .get("options")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.get("value").and_then(Value::as_str).map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            if let Some(mapped) = crate::chat_channel::resolve_acp_effort_value(cid, &offered, want_eff) {
                if !cur.eq_ignore_ascii_case(&mapped) {
                    let eid = send_acp_req(
                        &mut next_id,
                        write_msg,
                        "session/set_config_option",
                        serde_json::json!({ "sessionId": sid, "configId": cid, "value": mapped }),
                    )?;
                    let _ = wait_acp_reply(
                        rx,
                        write_msg,
                        is_cancelled,
                        idle_ms,
                        started,
                        req.total_cap,
                        req.idle_cap,
                        eid,
                        true,
                        None,
                        &mut stream,
                        &mut seen_tool_calls,
                        &mut on_update,
                    );
                }
            }
        }
    }

    // 5. 拼装 prompt（首轮带系统提示词与额外工作副本目录参考；支持多模态图片块直传）
    let encoded_images = if supports_image && !req.images.is_empty() {
        crate::agy_readonly::encode_images(req.images)
    } else {
        Vec::new()
    };
    let img_note = if !encoded_images.is_empty() {
        image_prompt_note("codex", req.images)
    } else {
        image_prompt_note("kimi", req.images)
    };
    let user_with_img = format!("{img_note}{}", req.user_prompt);
    let full_prompt = if is_resumed {
        user_with_img
    } else if req.extra_dirs.is_empty() {
        format!("{}\n\n---\n用户问题：\n{user_with_img}", req.system_prompt)
    } else {
        format!(
            "{}\n\n[额外只读参考目录]\n{}\n\n---\n用户问题：\n{user_with_img}",
            req.system_prompt,
            req.extra_dirs.join("\n")
        )
    };
    let mut blocks: Vec<Value> = encoded_images
        .into_iter()
        .map(|(mime, data)| serde_json::json!({ "type": "image", "mimeType": mime, "data": data }))
        .collect();
    blocks.push(serde_json::json!({ "type": "text", "text": full_prompt }));

    let prompt_id = send_acp_req(
        &mut next_id,
        write_msg,
        "session/prompt",
        serde_json::json!({ "sessionId": sid, "prompt": blocks }),
    )?;
    let prompt_reply = wait_acp_reply(
        rx,
        write_msg,
        is_cancelled,
        idle_ms,
        started,
        req.total_cap,
        req.idle_cap,
        prompt_id,
        false,
        Some(&sid),
        &mut stream,
        &mut seen_tool_calls,
        &mut on_update,
    )?;
    if let Some(err) = acp_rpc_error(&prompt_reply) {
        return Err(format!("Kimi ACP 执行失败：{err}"));
    }
    if is_cancelled()
        || prompt_reply.pointer("/result/stopReason").and_then(Value::as_str) == Some("cancelled")
    {
        return Err("已取消".into());
    }
    let text = stream.final_text().trim().to_string();
    if text.is_empty() {
        return Err("Kimi ACP 未返回回答正文".into());
    }
    Ok(AcpAssistantProtocolOut { session_id: sid, text })
}

#[allow(clippy::too_many_arguments)]
fn ai_assistant_acp(
    profile: Profile,
    selected: Option<String>,
    binary_path: PathBuf,
    plan: agents::LaunchPlan,
    dirs: Vec<String>,
    req: AssistantAgentReq,
    on_update: Option<&mut (dyn FnMut(crate::project_assistant::StreamUpdate) + '_)>,
) -> Result<AssistantAgentRes, String> {
    use std::io::{BufReader, Read, Write};
    use std::process::Stdio;

    #[cfg(windows)]
    type SpawnedChild = crate::process::TrackedChild;
    #[cfg(not(windows))]
    type SpawnedChild = std::process::Child;

    struct AcpChildGuard {
        pid: u32,
        child: SpawnedChild,
        reaped: bool,
    }
    impl Drop for AcpChildGuard {
        fn drop(&mut self) {
            if self.reaped {
                return;
            }
            crate::pty::kill_process_tree(self.pid);
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    let root_text = req.project_root.to_string_lossy().into_owned();
    let run = crate::runs::open_headless_with_root(
        Some(&root_text),
        &profile.agent,
        &profile.id,
        &root_text,
        "headless:ai-prompt:project-assistant-agent",
        false,
        "discuss",
    )?;
    if let Err(error) = crate::runs::claim_start(&run.id).and_then(|_| crate::runs::mark_started(&run.id)) {
        let _ = crate::runs::close_run_with_result(&run.id, None, "failed", None, Some("项目助手 Agent Run 登记失败"));
        return Err(error);
    }
    let handle = match crate::process::register_capture_handle(&run.id) {
        Ok(h) => h,
        Err(error) => {
            let _ = crate::runs::close_run_with_result(&run.id, None, "failed", None, Some("项目助手 Agent 取消句柄登记失败"));
            return Err(error);
        }
    };
    notify_run_started(&run.id);

    let mut cmd = crate::process::background_command(&binary_path);
    cmd.arg("acp");
    for (k, v) in &plan.env {
        cmd.env(k, v);
    }
    for k in &plan.env_remove {
        cmd.env_remove(k);
    }
    for (k, v) in crate::mcp::spawn_env_secrets() {
        cmd.env(k, v);
    }
    for (k, v) in crate::session_secrets::env_pairs_for_cwd(&req.project_root.to_string_lossy()) {
        cmd.env(k, v);
    }
    cmd.current_dir(&req.project_root);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(windows)]
    let spawned = cmd.spawn_tied_to_app();
    #[cfg(not(windows))]
    let spawned = cmd.spawn();
    let mut child = match spawned {
        Ok(c) => c,
        Err(e) => {
            let _ = crate::runs::close_run_with_result(&run.id, None, "failed", None, Some("启动 Kimi ACP 失败"));
            return Err(format!("启动 Kimi ACP 失败：{e}"));
        }
    };
    let pid = child.id();
    let mut stdin = child.stdin.take().ok_or_else(|| {
        crate::pty::kill_process_tree(pid);
        let _ = child.kill();
        let _ = child.wait();
        let _ = crate::runs::close_run_with_result(&run.id, None, "failed", None, Some("Kimi ACP 管道不可用"));
        "Kimi ACP stdin 不可用".to_string()
    })?;
    let stdout = child.stdout.take().ok_or_else(|| {
        crate::pty::kill_process_tree(pid);
        let _ = child.kill();
        let _ = child.wait();
        let _ = crate::runs::close_run_with_result(&run.id, None, "failed", None, Some("Kimi ACP 管道不可用"));
        "Kimi ACP stdout 不可用".to_string()
    })?;
    let stderr = child.stderr.take();
    let mut child_guard = AcpChildGuard { pid, child, reaped: false };

    let (tx, rx) = std::sync::mpsc::channel::<Option<serde_json::Value>>();
    let act_out = handle.activity.clone();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut buf = Vec::new();
        while let Some(line) = crate::stdio_bridge::read_line_lossy(&mut reader, &mut buf) {
            act_out.store(crate::process::now_unix_ms(), std::sync::atomic::Ordering::Release);
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed) {
                if tx.send(Some(v)).is_err() {
                    break;
                }
            }
        }
        let _ = tx.send(None);
    });

    let stderr_tail = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
    if let Some(mut err_pipe) = stderr {
        let tail_ref = stderr_tail.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            let mut acc = Vec::new();
            loop {
                match err_pipe.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if acc.len() < 4096 {
                            let take = n.min(4096 - acc.len());
                            acc.extend_from_slice(&buf[..take]);
                        }
                    }
                }
            }
            if !acc.is_empty() {
                let text = String::from_utf8_lossy(&acc).trim().to_string();
                if !text.is_empty() {
                    *tail_ref.lock().unwrap_or_else(|e| e.into_inner()) = text;
                }
            }
        });
    }

    let streaming = on_update.is_some();
    let proto_req = AcpAssistantProtocolReq {
        project_root: &req.project_root,
        extra_dirs: &dirs,
        system_prompt: &req.system_prompt,
        user_prompt: &req.user_prompt,
        resume_session_id: req.resume_session_id.as_deref(),
        selected_model: selected.as_deref(),
        effort: profile.request_policy.reasoning_effort.as_deref(),
        helper_path: &req.helper_path,
        proposals_path: &req.proposals_path,
        images: &req.images,
        include_guide: req.include_guide,
        total_cap: {
            let t = ai_effort::timeouts_for_effort(profile.request_policy.reasoning_effort.as_deref(), true);
            if streaming { t.total_cap } else { t.non_streaming_cap }
        },
        idle_cap: ai_effort::timeouts_for_effort(profile.request_policy.reasoning_effort.as_deref(), true).idle_cap,
    };
    let mut write_msg = |msg: &serde_json::Value| -> Result<(), String> {
        let mut line = serde_json::to_string(msg).map_err(|e| e.to_string())?;
        line.push('\n');
        stdin
            .write_all(line.as_bytes())
            .and_then(|_| stdin.flush())
            .map_err(|e| format!("写入 Kimi ACP 失败：{e}"))
    };
    let is_cancelled = || handle.is_cancelled();
    let idle_ms = || handle.idle_ms();
    let profile_id_for_cb = profile.id.clone();
    let selected_for_cb = selected.clone();
    let mut on_session_opened = |sid: &str| {
        handle.touch();
        let _ = crate::sessions::mark_session_internal("kimi", sid);
        let _ = crate::sessions::set_session_profile(
            "kimi",
            sid,
            &profile_id_for_cb,
            selected_for_cb.as_deref().map(|m| (m, "")),
        );
    };

    let result = run_acp_assistant_protocol(
        &proto_req,
        &rx,
        &mut write_msg,
        &is_cancelled,
        &idle_ms,
        &mut on_session_opened,
        on_update,
    );

    // 正常结束先关 stdin 给 kimi 短暂落盘 wire.jsonl 的窗口，再由 child_guard 彻底回收进程树（含 assistant-mcp）
    drop(stdin);
    if result.is_ok() {
        for _ in 0..16 {
            if matches!(child_guard.child.try_wait(), Ok(Some(_))) {
                child_guard.reaped = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
    }
    drop(child_guard);
    drop(handle);

    let enriched = result.map_err(|e| {
        if e == "已取消" || e.to_lowercase().contains("session not found") {
            return e;
        }
        let tail = stderr_tail.lock().unwrap_or_else(|x| x.into_inner()).clone();
        if tail.is_empty() {
            e
        } else {
            let safe = crate::sessions::redact_sensitive_text(&tail);
            let first = safe.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim();
            if first.is_empty() {
                e
            } else {
                format!("{e}（{first}）")
            }
        }
    });

    let status = if enriched.is_ok() {
        "completed"
    } else if enriched.as_ref().err().is_some_and(|e| e.contains("已取消")) {
        "stopped"
    } else {
        "failed"
    };
    let close_reason = enriched
        .as_ref()
        .err()
        .map(|e| crate::runs::format_close_reason("项目助手 Agent 调用失败", e));
    let _ = crate::runs::close_run_with_result(
        &run.id,
        None,
        status,
        None,
        close_reason.as_deref(),
    );

    let out = enriched?;

    let today = crate::usage::today_local();
    let kimi_home = plan
        .env
        .iter()
        .find(|(k, _)| k == "KIMI_CODE_HOME")
        .map(|(_, v)| v.as_str())
        .or_else(|| profile.extra_env.get("KIMI_CODE_HOME").map(String::as_str));
    let events = kimi_session_usage_events(
        &out.session_id,
        selected.as_deref(),
        &today,
        kimi_home,
    );
    let cost_usd = crate::usage::events_cost_usd(&events);
    Ok(AssistantAgentRes {
        text: out.text,
        session_id: Some(out.session_id),
        agent: profile.agent,
        profile_id: profile.id,
        model: selected,
        cost_usd,
    })
}

/// 项目助手第一档持久只读 Agent 调用（Claude Code / Codex / Kimi Code ACP）：
/// 挂接临时 `mesa_helper assistant-mcp`（不污染用户任何 CLI 配置），进程级只读，会话落盘并立刻标 `internal` 以便多轮续接。
pub(crate) fn ai_assistant_agent(
    req: AssistantAgentReq,
    mut on_update: Option<&mut (dyn FnMut(crate::project_assistant::StreamUpdate) + '_)>,
) -> Result<AssistantAgentRes, String> {
    if !req.project_root.is_dir() {
        return Err("项目文件夹不在了".into());
    }
    let settings = crate::settings::read_current_checked()?;
    let fn_profile = settings
        .ai_profiles
        .as_ref()
        .and_then(|m| m.get("project-assistant").cloned());
    let profile = resolve_profile_from(
        req.profiles.clone(),
        req.profile_id.clone().filter(|v| !v.trim().is_empty()),
        fn_profile,
        settings.ai_profile_id.clone(),
        &settings.hidden_profiles.unwrap_or_default().into_iter().collect(),
    )?;
    if !assistant_tier1_supported(&profile.agent) {
        return Err(format!("{ASSISTANT_AGENT_UNSUPPORTED}: {}", profile.agent));
    }
    let mut dirs: Vec<String> = req
        .extra_dirs
        .iter()
        .filter(|d| std::path::Path::new(d.as_str()).is_dir())
        .take(8)
        .cloned()
        .collect();
    for img in &req.images {
        if let Some(parent) = std::path::Path::new(img)
            .parent()
            .map(|p| p.to_string_lossy().into_owned())
        {
            if !dirs.iter().any(|d| crate::paths::same_path(d, &parent)) {
                dirs.push(parent);
            }
        }
    }
    let _ = agents::binary_for(&profile.agent)
        .ok_or_else(|| format!("profile 所属 agent 不支持无头调用: {}", profile.agent))?;
    let binary_path = agents::resolve_profile_binary(&profile)?;
    let key = profiles::get_key_for_profile(&profile)?;
    agents::ensure_launch_credentials(&profile, key.as_deref())?;
    let mut profile = profile;
    let selected = pick_listed_model(&profile.models, req.model.as_deref());
    if let Some(level) = req.effort.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        profile.request_policy.reasoning_effort = Some(level.to_string());
    }
    crate::combo::apply_to_profile(&mut profile, selected.as_deref());
    agents::validate_launch_compatibility(&profile, selected.as_deref())?;
    let mut plan = agents::launch_plan(&profile, key, selected.as_deref())?;
    if profile.agent == "claude-code" {
        crate::chat_channel::merge_settings_key(
            &mut plan.args,
            "disableAllHooks",
            serde_json::Value::Bool(true),
        );
    }
    plan.args
        .extend(agents::codex_headless_catalog_args(&profile, selected.as_deref())?);

    if profile.agent == "kimi" {
        return ai_assistant_acp(profile, selected, binary_path, plan, dirs, req, on_update);
    }

    let user_prompt = format!("{}{}", image_prompt_note(&profile.agent, &req.images), req.user_prompt);

    let mcp_guard = if profile.agent == "claude-code" {
        Some(write_assistant_mcp_config(
            &req.helper_path,
            &req.project_root,
            &req.proposals_path,
            req.include_guide,
        )?)
    } else {
        None
    };

    let new_sid = if profile.agent == "claude-code" && req.resume_session_id.is_none() {
        let sid = uuid::Uuid::new_v4().to_string();
        let _ = crate::sessions::mark_session_internal(&profile.agent, &sid);
        let _ = crate::sessions::set_session_profile(
            &profile.agent,
            &sid,
            &profile.id,
            selected.as_deref().map(|m| (m, "")),
        );
        Some(sid)
    } else {
        None
    };

    let Some(full_args) = assistant_agent_args_with_guide(
        &profile.agent,
        &plan.args,
        &req.system_prompt,
        &user_prompt,
        req.resume_session_id.as_deref(),
        new_sid.as_deref(),
        mcp_guard.as_ref().map(|g| g.0.as_path()),
        &req.helper_path,
        &req.project_root,
        &req.proposals_path,
        &dirs,
        &req.images,
        req.include_guide,
    ) else {
        return Err(format!("{ASSISTANT_AGENT_UNSUPPORTED}: {}", profile.agent));
    };

    let mut cmd = crate::process::background_command(&binary_path);
    for a in full_args {
        cmd.arg(a);
    }
    for (k, v) in &plan.env {
        cmd.env(k, v);
    }
    for k in &plan.env_remove {
        cmd.env_remove(k);
    }
    for (k, v) in crate::mcp::spawn_env_secrets() {
        cmd.env(k, v);
    }
    for (k, v) in crate::session_secrets::env_pairs_for_cwd(&req.project_root.to_string_lossy()) {
        cmd.env(k, v);
    }
    cmd.current_dir(&req.project_root);

    let host = endpoint_host(profile.base_url.as_deref());
    let root_text = req.project_root.to_string_lossy().into_owned();
    let run = crate::runs::open_headless_with_root(
        Some(&root_text),
        &profile.agent,
        &profile.id,
        &root_text,
        "headless:ai-prompt:project-assistant-agent",
        false,
        "discuss",
    )?;
    if let Err(error) = crate::runs::claim_start(&run.id).and_then(|_| crate::runs::mark_started(&run.id)) {
        let _ = crate::runs::close_run_with_result(&run.id, None, "failed", None, Some("项目助手 Agent Run 登记失败"));
        return Err(error);
    }
    notify_run_started(&run.id);
    let streaming = on_update.is_some();
    let mut stream = streaming.then(|| crate::project_assistant::StreamState::new(root_text.clone()));
    let mut pending: Vec<u8> = Vec::new();
    let mut feed = |bytes: &[u8]| {
        if let (Some(state), Some(cb)) = (stream.as_mut(), on_update.as_deref_mut()) {
            let mut emit = |line: &str| {
                if let Some(u) = state.handle_line(line) {
                    cb(u);
                }
            };
            feed_lines(&mut pending, bytes, &mut emit);
        }
    };
    let mut captured_sid: Option<String> = None;
    let mut exit_code: Option<i32> = None;
    let raw_result = run_capture_with(
        Some(&profile.agent),
        host.as_deref(),
        &mut cmd,
        {
            let t = ai_effort::timeouts_for_effort(profile.request_policy.reasoning_effort.as_deref(), true);
            if streaming { t.total_cap } else { t.non_streaming_cap }
        },
        streaming.then_some(ai_effort::timeouts_for_effort(profile.request_policy.reasoning_effort.as_deref(), true).idle_cap),
        Some(&run.id),
        &mut captured_sid,
        &mut exit_code,
        Some(&mut feed),
    );
    drop(mcp_guard);

    let final_sid = new_sid.or(captured_sid).or(req.resume_session_id);
    if let Some(ref sid) = final_sid {
        let _ = crate::sessions::mark_session_internal(&profile.agent, sid);
        let _ = crate::sessions::set_session_profile(
            &profile.agent,
            sid,
            &profile.id,
            selected.as_deref().map(|m| (m, "")),
        );
    }

    let mut cost_usd: Option<f64> = None;
    let result = raw_result.and_then(|raw| {
        let today = crate::usage::today_local();
        let (parsed_text, events) = parse_oneshot_output(&profile.agent, &raw, selected.as_deref(), &today)?;
        cost_usd = crate::usage::events_cost_usd(&events);
        let merged = extract_assistant_agent_text(&profile.agent, &raw, &parsed_text);
        Ok(if merged.is_empty() { parsed_text } else { merged })
    });
    let status = if result.is_ok() {
        "completed"
    } else if result.as_ref().err().is_some_and(|e| e.contains("已取消")) {
        "stopped"
    } else {
        "failed"
    };
    let close_reason = result
        .as_ref()
        .err()
        .map(|e| crate::runs::format_close_reason("项目助手 Agent 调用失败", e));
    let _ = crate::runs::close_run_with_result(
        &run.id,
        None,
        status,
        exit_code,
        close_reason.as_deref(),
    );
    let text = result?;
    Ok(AssistantAgentRes {
        text,
        session_id: final_sid,
        agent: profile.agent,
        profile_id: profile.id,
        model: selected,
        cost_usd,
    })
}

/// 定时任务执行段（scheduler 用）：与 ai_prompt_impl 同一注入链路，但 cwd 是传入的
/// 项目目录——不建/删临时目录，也不登记 usage_provenance.internal（那会把该 Agent
/// 在此项目的交互会话一并标成内部）。会话按 session id 标 internal，不进本项目会话。
/// token 仍按项目归因。密钥同样只在拉起瞬间读出注入。
/// 去掉 plan 参数里的沙箱档位（-s/--sandbox 键值对）：无头场景沙箱档位由各调用点的
/// headless 参数定夺（一次性 prompt = read-only、定时任务 = workspace-write），
/// 与 plan 的默认 workspace-write 并存会让 codex 报「-s 不能重复」直接退出
fn strip_sandbox_args(args: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut skip_next = false;
    for a in args {
        if skip_next {
            skip_next = false;
            continue;
        }
        if a == "-s" || a == "--sandbox" {
            skip_next = true;
            continue;
        }
        out.push(a.clone());
    }
    out
}

/// 无头调用的最终参数拼装（plan 注入参数 + 无头形态参数）。
/// codex 的 exec 是子命令：plan 的 -c/-m 必须跟在子命令头之后——实测 codex v0.148 把
/// `-c` 放在 exec 前会被顶层解析静默吞掉（provider 回落到 ~/.codex/config.toml 的默认
/// provider，自定义端点配置整个失效，报错的 401 极具迷惑性）；plan 的默认沙箱档剥离，
/// 由 headless 尾部的档位决定（-s 单值参数，重复即报错）。其余 agent 无子命令，顺序照旧
pub(crate) fn compose_headless_args(
    agent: &str,
    plan_args: &[String],
    headless: &[String],
) -> Vec<String> {
    // headless_task_args/headless_args 的 codex 形状固定为 ["exec", "--skip-git-repo-check", …]（有测试钉住）
    const CODEX_HEAD: usize = 2;
    if agent == "codex" && headless.len() >= CODEX_HEAD {
        let mut out = headless[..CODEX_HEAD].to_vec();
        out.extend(strip_sandbox_args(plan_args));
        out.extend(headless[CODEX_HEAD..].iter().cloned());
        out
    } else {
        let mut out = plan_args.to_vec();
        out.extend(headless.iter().cloned());
        out
    }
}

/// 拼好、还没起的无头命令（定时任务与目标无头运行共用一条注入链路）
pub(crate) struct HeadlessCommand {
    pub cmd: crate::process::BackgroundCommand,
    /// 这条连接配的端点 host：401 报错分流用
    pub host: Option<String>,
    /// 启动前锁定的会话 id（支持 --session-id 的 CLI），其余为 None、跑完从输出里抠
    pub lock_id: Option<String>,
    /// 按授权跑时这家实际落实了什么（人话，记进 Run 事件）；没授权为 None
    pub grant_summary: Option<String>,
    /// 所属连接 id 与解析后的模型名（无头会话落盘后写入 session_meta，供 Kimi 2.6 用量计价与预算轮询）
    pub profile_id: String,
    pub selected_model: Option<String>,
}

/// 无头命令拼装：解析二进制、现取密钥（只进子进程 env）、注入连接、拼 plan + 无头形态参数、定工作目录。
/// `write` = 要在工作目录里写文件（定时任务 / 可写目标，headless_task_args）；否则只读形态（headless_args）
pub(crate) fn build_headless_command(
    profile: &Profile,
    model: Option<&str>,
    prompt: &str,
    cwd: &std::path::Path,
    write: bool,
) -> Result<HeadlessCommand, String> {
    build_headless_command_granted(profile, model, prompt, cwd, write, None)
}

/// `grant`：定时任务按授权范围跑（grant.rs）；None = 照旧（可写的是全权限）
pub(crate) fn build_headless_command_granted(
    profile: &Profile,
    model: Option<&str>,
    prompt: &str,
    cwd: &std::path::Path,
    write: bool,
    grant: Option<&crate::grant::Grant>,
) -> Result<HeadlessCommand, String> {
    let _ = agents::binary_for(&profile.agent)
        .ok_or_else(|| format!("profile 所属 agent 不支持无头调用: {}", profile.agent))?;
    let binary_path = agents::resolve_profile_binary(&profile)?;
    let key = profiles::get_key_for_profile(&profile)?;
    agents::ensure_launch_credentials(&profile, key.as_deref())?;
    let mut profile = profile.clone();
    let selected = pick_listed_model(&profile.models, model);
    crate::combo::apply_to_profile(&mut profile, selected.as_deref());
    if let Some(reason) = crate::gateway_balance::check_spend_guard(&profile) {
        return Err(reason);
    }
    agents::validate_launch_compatibility(&profile, selected.as_deref())?;
    let mut plan = agents::launch_plan(&profile, key, selected.as_deref())?;
    plan.args
        .extend(agents::codex_headless_catalog_args(&profile, selected.as_deref())?);
    let mut cmd = crate::process::background_command(&binary_path);
    // 先于 plan.env 设：Agent 在无头运行里起的 Python 不再按系统代码页（GBK）出字，profile 里写了的照 profile
    if let Some((key, value)) = crate::process::agent_python_io_env() {
        cmd.env(key, value);
    }
    if let Some((key, value)) = crate::dep_check::agent_python_env() {
        cmd.env(key, value);
    }
    if let Some(script) = crate::skills::lit_records_script_path() {
        cmd.env(crate::skills::LIT_RECORDS_ENV, &script);
    }
    let (lock_id, lock_args) = lock_headless_session(&profile.agent);
    let mut grant_plan = None;
    let headless = if write {
        let task_args = match grant {
            Some(g) => {
                let gp = crate::grant::plan_for(&profile.agent, g, &[], cfg!(windows));
                let args = headless_task_args_granted(&profile.agent, prompt, &gp);
                grant_plan = Some(gp);
                args
            }
            None => headless_task_args(&profile.agent, prompt),
        };
        with_codex_win_sandbox(task_args, codex_win_sandbox_for_run(&profile.agent))
    } else {
        headless_args(&profile.agent, prompt)
    };
    let headless = if FOLLOWUP_OUTPUT.with(|value| value.get()) {
        followup_args(&profile.agent, headless, FOLLOWUP_SESSION.with(|value| value.borrow().clone()))?
    } else { headless };
    let mut all_args = compose_headless_args(&profile.agent, &plan.args, &headless);
    if let Some(extra) = grant_plan.as_ref().and_then(|g| g.claude_settings.as_ref()) {
        crate::grant::merge_claude_settings(&mut all_args, extra)?;
    }
    for a in all_args {
        cmd.arg(a);
    }
    for a in lock_args {
        cmd.arg(a);
    }
    for (k, v) in &plan.env {
        cmd.env(k, v);
    }
    for k in &plan.env_remove {
        cmd.env_remove(k);
    }
    for (k, v) in crate::mcp::spawn_env_secrets() {
        cmd.env(k, v);
    }
    for (k, v) in crate::session_secrets::env_pairs_for_cwd(&cwd.to_string_lossy()) {
        cmd.env(k, v);
    }
    if profile.agent == "gemini" {
        crate::projects::ensure_geminiignore(cwd);
    }
    cmd.current_dir(cwd);
    Ok(HeadlessCommand {
        cmd,
        host: endpoint_host(profile.base_url.as_deref()),
        lock_id,
        grant_summary: grant_plan.map(|g| g.summary),
        profile_id: profile.id,
        selected_model: selected,
    })
}

fn followup_args(agent: &str, mut args: Vec<String>, session: Option<String>) -> Result<Vec<String>, String> {
    if !crate::agent_specs::headless_followup_cap(agent).supported {
        return Err("该 Agent 不支持分轮无头续跑".into());
    }
    match agent {
        "claude-code" => {
            if let Some(index) = args.iter().position(|value| value == "--output-format") { args[index + 1] = "json".into(); }
        }
        "codex" => {
            if let Some(session) = session {
                let mut index = 0;
                while index + 1 < args.len() {
                    if args[index] == "-s" || args[index] == "--sandbox" {
                        let sandbox = args[index + 1].clone();
                        args.splice(index..index + 2, ["-c".into(), format!("sandbox_mode=\"{sandbox}\"")]);
                    }
                    index += 1;
                }
                args.insert(1, "resume".into());
                let prompt = args.pop().ok_or("没有提示词")?;
                args.push(session);
                args.push(prompt);
            }
            args.insert(1, "--json".into());
        }
        "kimi" | "agy" => args.extend(["--output-format".into(), "stream-json".into()]),
        _ => return Err("该 Agent 不支持分轮无头续跑".into()),
    }
    Ok(args)
}

pub(crate) fn followup_text(agent: &str, raw: &str) -> Result<String, String> {
    match agent {
        "claude-code" | "codex" => parse_oneshot_output(agent, raw, None, "").map(|(text, _)| text),
        "kimi" => {
            // 只收助手说的话：stream-json 若回显用户消息，提示词里的回执示例会被误当成回执
            fn push_content(content: Option<&serde_json::Value>, parts: &mut Vec<String>) {
                match content {
                    Some(serde_json::Value::String(text)) => parts.push(text.clone()),
                    Some(serde_json::Value::Array(items)) => {
                        for part in items {
                            let kind = part.get("type").and_then(|value| value.as_str()).unwrap_or("text");
                            if matches!(kind, "text" | "output_text") {
                                if let Some(text) = part.get("text").and_then(|value| value.as_str()) { parts.push(text.to_string()); }
                            }
                        }
                    }
                    _ => {}
                }
            }
            let mut parts = Vec::new();
            for line in raw.lines() {
                let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else { continue };
                if value.get("role").and_then(|value| value.as_str()) == Some("assistant") {
                    push_content(value.get("content"), &mut parts);
                } else if value.get("type").and_then(|value| value.as_str()) == Some("assistant") {
                    push_content(value.get("message").and_then(|value| value.get("content")), &mut parts);
                }
            }
            if parts.is_empty() { Err("没有可读的 Kimi 回执文本".into()) } else { Ok(parts.join("")) }
        }
        "agy" => {
            // Antigravity CLI 1.5.8 `--output-format stream-json` 实测：
            // 首行 {"event":"init","conversation_id":"..."}；过程行 step_update（user_input / agent_response text_delta）；
            // 末行 {"event":"result","result":{"conversation_id":"...","status":"SUCCESS","response":"..."}}。
            // 绝不收 step_type == "user_input"，避免提示词里的回执示例被误当成助手回执。
            let mut final_response: Option<String> = None;
            let mut deltas = Vec::new();
            for line in raw.lines() {
                let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else { continue };
                match value.get("event").and_then(|v| v.as_str()) {
                    Some("result") => {
                        if let Some(res) = value.get("result") {
                            if let Some(msg) = agy_result_failure(res) {
                                return Err(format!("Antigravity CLI 执行未成功: {msg}"));
                            }
                            if let Some(resp) = res.get("response").and_then(|v| v.as_str()) {
                                if !resp.trim().is_empty() {
                                    final_response = Some(resp.to_string());
                                }
                            }
                        }
                    }
                    Some("step_update") => {
                        let su = value.get("step_update").unwrap_or(&value);
                        if su.get("step_type").and_then(|v| v.as_str()) == Some("agent_response") {
                            if let Some(delta) = su.get("text_delta").and_then(|v| v.as_str()) {
                                deltas.push(delta.to_string());
                            }
                        }
                    }
                    _ => {}
                }
            }
            if let Some(resp) = final_response {
                Ok(resp)
            } else if !deltas.is_empty() {
                Ok(deltas.join(""))
            } else {
                Err("没有可读的 Antigravity CLI 回执文本".into())
            }
        }
        _ => Err("没有该 Agent 的分轮输出解析器".into()),
    }
}

#[cfg(test)]
pub(crate) fn run_agent_task(
    profile: &Profile,
    model: Option<&str>,
    prompt: &str,
    cwd: &std::path::Path,
    timeout: Duration,
    reuse_key: Option<&str>,
    sentinel: bool,
    project_root: Option<&std::path::Path>,
    existing_run_id: Option<&str>,
) -> Result<(String, String), String> {
    run_agent_task_granted(profile, model, prompt, cwd, timeout, reuse_key, sentinel, project_root, existing_run_id, None)
}

/// 同 run_agent_task，按授权范围跑（grant.rs，定时任务用）：参数按这家能落实的给，Run 上记一条 run.grant；
/// 设了预算而 CLI 没有原生预算参数、又能锁定会话 id 的，Mesa 每 30 秒按会话用量看一次，到额停掉（run.budget）
#[allow(clippy::too_many_arguments)]
pub(crate) fn run_agent_task_granted(
    profile: &Profile,
    model: Option<&str>,
    prompt: &str,
    cwd: &std::path::Path,
    timeout: Duration,
    reuse_key: Option<&str>,
    sentinel: bool,
    project_root: Option<&std::path::Path>,
    existing_run_id: Option<&str>,
    grant: Option<&crate::grant::Grant>,
) -> Result<(String, String), String> {
    let HeadlessCommand { mut cmd, host, lock_id, grant_summary, profile_id, selected_model } =
        build_headless_command_granted(profile, model, prompt, cwd, true, grant)?;
    if let Some(id) = &lock_id {
        let _ = crate::sessions::mark_session_internal(&profile.agent, id);
        let _ = crate::sessions::set_session_profile(
            &profile.agent,
            id,
            &profile_id,
            selected_model.as_deref().map(|m| (m, "")),
        );
    }
    let default_reuse = format!("headless:ai:{}", cwd.display());
    let reuse = reuse_key.unwrap_or(&default_reuse);
    let project_root_owned = project_root.map(|p| p.to_string_lossy().into_owned());
    let run = if let Some(id) = existing_run_id {
        crate::runs::run_get_sync(id.to_string())?.ok_or("预登记的 Run 不存在")?
    } else {
        crate::runs::open_headless_with_root(
            project_root_owned.as_deref(),
            &profile.agent,
            &profile.id,
            &cwd.to_string_lossy(),
            reuse,
            sentinel,
            if sentinel { "write_tree" } else { "discuss" },
        )?
    };
    crate::runs::claim_start(&run.id)?;
    // 看一眼（2026-11-04 补）：属于某个项目的无头运行（定时任务）也带上 helper 与这次的 Run，能只读看同项目在做什么、给别的工作留话；
    // 与 PTY 同一对变量（pty.rs），helper 按 Run 找项目、把自己排除在同伴外；
    // 可写任务（sentinel）同时注入科研做图工具，且网络授权不限（Open / 无授权约束）时注入出图工具
    if project_root.is_some() {
        if let Some(tool) = crate::image_gen::helper_exe() {
            cmd.env(crate::peek::TOOL_ENV, &tool);
            cmd.env(crate::peek::RUN_ENV, &run.id);
            let allow_image = sentinel
                && grant.is_none_or(|g| g.network == crate::grant::Network::Open);
            if allow_image {
                cmd.env(crate::image_gen::TOOL_ENV, &tool);
            }
        }
        if sentinel {
            if let Some(tool) = crate::svg_render::helper_exe() {
                cmd.env(crate::svg_render::TOOL_ENV, &tool);
            }
        }
        if let Some(tool) = crate::journal_metrics::helper_exe() {
            cmd.env(crate::journal_metrics::TOOL_ENV, &tool);
        }
    }
    // 锁定了会话 id 的：跑的期间登记，卡住检测据此看会话文件有没有在长（跑完即撤）
    let _session_reg = lock_id
        .as_ref()
        .map(|id| HeadlessSessionReg::new(&run.id, &profile.agent, id));
    if let Some(summary) = grant_summary.as_deref() {
        let _ = crate::runs::record_run_event(&run.id, "run.grant", summary);
    }
    let budget_session = std::sync::Arc::new(std::sync::Mutex::new(lock_id.clone()));
    let budget_watch = grant
        .and_then(|g| g.budget_usd)
        .filter(|_| profile.agent != "claude-code")
        .map(|budget| BudgetWatch::start(run.id.clone(), profile.agent.clone(), budget_session.clone(), budget));
    if let Err(error) = crate::runs::mark_started(&run.id) {
        let _ = crate::runs::close_run_with_result(
            &run.id,
            None,
            "failed",
            None,
            Some("无头运行登记失败"),
        );
        return Err(error);
    }
    let mut seen_session = None;
    let mut recorded_stream_session: Option<String> = None;
    let mut pending = Vec::new();
    let mut on_output = |bytes: &[u8]| feed_lines(&mut pending, bytes, &mut |line| {
        if FOLLOWUP_OUTPUT.with(|value| value.get()) {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(line) {
                if let Some(session) = extract_stream_json_session_id(&value) {
                    if recorded_stream_session.as_deref() != Some(session) {
                        recorded_stream_session = Some(session.to_string());
                        let _ = crate::sessions::mark_session_internal(&profile.agent, session);
                        let _ = crate::sessions::set_session_profile(
                            &profile.agent,
                            session,
                            &profile_id,
                            selected_model.as_deref().map(|m| (m, "")),
                        );
                    }
                    *budget_session.lock().unwrap_or_else(|error| error.into_inner()) = Some(session.into());
                    let _ = crate::runs::attach_session_impl(&run.id, session);
                }
            }
        }
    });
    let mut exit_code: Option<i32> = None;
    let out = run_capture_with(
        Some(&profile.agent),
        host.as_deref(),
        &mut cmd,
        timeout,
        None,
        Some(&run.id),
        &mut seen_session,
        &mut exit_code,
        Some(&mut on_output),
    );
    // 会话 id 记到 Run 上（定时历史「看过程」据此打开那次后台对话）：
    // 能锁定 id 的 CLI 用启动前锁的，其余用输出里抠到的
    let session = lock_id.or(seen_session);
    if let Some(sid) = session.as_deref() {
        let _ = crate::sessions::mark_session_internal(&profile.agent, sid);
        let _ = crate::sessions::set_session_profile(
            &profile.agent,
            sid,
            &profile_id,
            selected_model.as_deref().map(|m| (m, "")),
        );
    }
    let over_budget = budget_watch.map(BudgetWatch::finish).unwrap_or(false);
    let out = if over_budget {
        Err(format!(
            "到预算停下：这次花费到了授权里设的上限 ${:.2}（按会话用量、官方价算）",
            grant.and_then(|g| g.budget_usd).unwrap_or_default()
        ))
    } else {
        out
    };
    let status = if out.is_ok() {
        "completed"
    } else if over_budget || out.as_ref().err().is_some_and(|e| e.contains("已取消")) {
        "stopped"
    } else {
        "failed"
    };
    let close_reason = if over_budget {
        Some("到授权预算停下".to_string())
    } else {
        out.as_ref()
            .err()
            .map(|e| crate::runs::format_close_reason("定时/无头 Agent 执行失败", e))
    };
    let closed = crate::runs::close_run_with_result(
        &run.id,
        session.as_deref(),
        status,
        exit_code,
        close_reason.as_deref(),
    );
    closed.map_err(|e| format!("Agent 已退出，但运行状态保存失败：{e}"))?;
    out.map(|text| (text, run.id))
}

/// 授权预算的旁路盯梢（CLI 没有原生预算参数时）：每 30 秒按锁定的会话 id 算一次花费，到额就取消这次运行
struct BudgetWatch {
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    hit: std::sync::Arc<std::sync::atomic::AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl BudgetWatch {
    fn start(run_id: String, agent: String, session: std::sync::Arc<std::sync::Mutex<Option<String>>>, budget: f64) -> Self {
        use std::sync::atomic::Ordering;
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let hit = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (s2, h2) = (stop.clone(), hit.clone());
        let baseline = if FOLLOWUP_OUTPUT.with(|value| value.get()) { session.lock().unwrap_or_else(|error| error.into_inner()).as_deref().and_then(|session| crate::usage::session_cost_priced(&agent, session)).unwrap_or(0.0) } else { 0.0 };
        let handle = std::thread::Builder::new()
            .name("grant-budget".into())
            .spawn(move || {
                let mut waited = 0u64;
                while !s2.load(Ordering::Relaxed) {
                    std::thread::sleep(Duration::from_secs(1));
                    waited += 1;
                    if waited % 30 != 0 {
                        continue;
                    }
                    let current = session.lock().unwrap_or_else(|error| error.into_inner()).clone();
                    if let Some(cost) = current.as_deref().and_then(|session| crate::usage::session_cost_priced(&agent, session)) {
                        if cost - baseline >= budget {
                            h2.store(true, Ordering::Relaxed);
                            let _ = crate::runs::record_run_event(&run_id, "run.budget", &format!("花费 ${cost:.2} 到了预算 ${budget:.2}，Mesa 停掉了这次运行"));
                            let _ = crate::process::cancel_capture(&run_id);
                            break;
                        }
                    }
                }
            })
            .ok();
        BudgetWatch { stop, hit, handle }
    }

    /// 运行结束：停掉盯梢，返回是不是因为到预算才停的
    fn finish(mut self) -> bool {
        use std::sync::atomic::Ordering;
        self.stop.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
        self.hit.load(Ordering::Relaxed)
    }
}

/// 目标无头运行的结局：与交互终端收尾同一组状态（completed / failed / stopped），交给 runs::close_run_with_result
pub(crate) struct HeadlessExit {
    pub status: &'static str,
    pub code: Option<i32>,
    pub reason: Option<String>,
    pub session: Option<String>,
}

/// 目标无头运行（2026-11-06：项目助手派出的目标不再开没人看的终端）：跑到进程结束为止。
/// 过程与结果走 CLI 自身会话文件及退出原因摘要；超时、取消由捕获层杀进程树。
/// 与定时任务不同，会话不标 internal——目标是人派的活，同交互开工一样算正常对话与用量
pub(crate) fn run_goal_headless_to_exit(
    agent: &str,
    job: HeadlessCommand,
    timeout: Duration,
    run_id: &str,
) -> HeadlessExit {
    let HeadlessCommand {
        mut cmd,
        host,
        lock_id,
        grant_summary: _,
        profile_id,
        selected_model,
    } = job;
    if let Some(id) = &lock_id {
        let _ = crate::sessions::set_session_profile(
            agent,
            id,
            &profile_id,
            selected_model.as_deref().map(|m| (m, "")),
        );
    }
    // 锁定了会话 id 的：跑的期间登记，卡住检测据此看会话文件有没有在长（跑完即撤）
    let _session_reg = lock_id
        .as_ref()
        .map(|id| HeadlessSessionReg::new(run_id, agent, id));
    let captured = crate::process::capture_command_streaming_both(
        &mut cmd,
        timeout,
        None,
        8 * 1024 * 1024,
        Some(run_id),
        None,
        None,
    );
    let captured = match captured {
        Ok(captured) => captured,
        Err(error) => {
            return HeadlessExit {
                status: "failed",
                code: None,
                reason: Some(format!("Agent 没能启动：{error}")),
                session: None,
            }
        }
    };
    let out = strip_known_cli_noise(&String::from_utf8_lossy(&captured.stdout));
    let err = strip_known_cli_noise(&String::from_utf8_lossy(&captured.stderr));
    let session = lock_id.or_else(|| extract_headless_session_id(&format!("{out}\n{err}")));
    if let Some(sid) = session.as_deref() {
        let _ = crate::sessions::set_session_profile(
            agent,
            sid,
            &profile_id,
            selected_model.as_deref().map(|m| (m, "")),
        );
    }
    let code = captured.status.and_then(|status| status.code());
    if captured.cancelled {
        let reason = if crate::process::shutting_down() {
            "应用退出"
        } else {
            "用户主动停止"
        };
        return HeadlessExit {
            status: "stopped",
            code,
            reason: Some(reason.into()),
            session,
        };
    }
    if captured.timed_out {
        return HeadlessExit {
            status: "failed",
            code,
            reason: Some(format!(
                "运行超时（超过 {} 分钟仍未结束），已停止",
                timeout.as_secs() / 60
            )),
            session,
        };
    }
    if captured.status.is_some_and(|status| status.success()) {
        return HeadlessExit {
            status: "completed",
            code: Some(0),
            reason: None,
            session,
        };
    }
    // stdout 和 stderr 都给摘要（同 run_capture_with）：真正的错误可能在任一路
    let detail = match (err.trim().is_empty(), out.trim().is_empty()) {
        (true, _) => out,
        (false, true) => err,
        (false, false) => format!("{err}\n{out}"),
    };
    let shown = code.map_or_else(|| "被系统结束".to_string(), |code| format!("退出码 {code}"));
    let reason = if detail.trim().is_empty() {
        format!("Agent 异常结束（{shown}），没有输出错误信息")
    } else {
        format!(
            "Agent 异常结束（{shown}）：{}",
            summarize_headless_error(detail.trim(), host.as_deref())
        )
    };
    HeadlessExit {
        status: "failed",
        code,
        reason: Some(reason),
        session,
    }
}

// ===== prompt 构造（纯函数，可测） =====

/// 截断到 max 字节：先对齐 UTF-8 边界，再尽量在换行处收（不切断行）
fn cap_text(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_string();
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let cut = text[..end].rfind('\n').map(|i| i + 1).unwrap_or(end);
    let cut = if cut == 0 { end } else { cut };
    format!("{}\n...（内容过长已截断）", &text[..cut])
}

/// 超长时保留首尾、挖掉中间（会话文本用，头尾信息密度最高）
pub(crate) fn cap_text_middle(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_string();
    }
    let half = max / 2;
    let mut head_end = half;
    while !text.is_char_boundary(head_end) {
        head_end -= 1;
    }
    let mut tail_start = text.len() - half;
    while !text.is_char_boundary(tail_start) {
        tail_start += 1;
    }
    format!(
        "{}\n...（中间省略）...\n{}",
        &text[..head_end],
        &text[tail_start..]
    )
}

fn build_commit_prompt(status: &str, numstat: &str, diff: &str, style: Option<&str>) -> String {
    // 状态栏「⚡ Commit & Push」分割菜单的风格偏好（空 = 默认 conventional commits 风格）
    let style_line = style
        .filter(|s| !s.trim().is_empty())
        .map(|s| format!("风格偏好（覆盖默认风格要求）：{}\n", s.trim()))
        .unwrap_or_default();
    format!(
        "请根据以下 git 变更生成提交信息。\n\
         要求：第一行是 conventional commits 风格主题（feat/fix/refactor/docs/chore 等开头，≤50 字符）；\
         空一行；再写 1-3 行中文要点。只输出提交信息本身，不要解释、不要包裹引号、不要代码块。\n\
         {style_line}\n\
         ## git status\n{status}\n\n## git diff --numstat\n{numstat}\n\n## git diff\n{}",
        cap_text(diff, DIFF_CAP)
    )
}

fn build_summary_prompt(conversation: &str) -> String {
    format!(
        "用 3-5 行中文概括下面这个编程会话：目标是什么、做了哪些关键改动、结果如何。\
         不要逐条复述工具调用，不要客套话，直接给概括。\n\n{conversation}"
    )
}

fn build_pr_prompt(log: &str, numstat: &str) -> String {
    format!(
        "根据以下提交记录与 diff 统计，为一个 PR 起草中文描述（markdown），结构：\n\
         ## 变更点（分点列出）\n## 动机\n## 测试情况（如提交里没有测试，说明原因）\n\
         只基于给出的提交记录与统计，不要编造未出现的文件或改动。\n\n\
         ## git log --oneline\n{log}\n\n## diff --numstat\n{numstat}"
    )
}

fn build_conflict_prompt(branch: &str, base: &str, files: &[(String, String)]) -> String {
    let mut body = String::new();
    for (path, content) in files {
        body.push_str(&format!("## 文件 {path}\n{}\n\n", cap_text(content, 4000)));
    }
    format!(
        "你在帮用户解决 git 合并冲突：分支 {branch} 正在把 {base} 并入。\
         下面文件中 <<<<<<< HEAD 与 ======= 之间是「分支侧」内容，======= 与 >>>>>>> 之间是「{base} 侧」内容。\n\
         请逐个文件判断该选哪侧：ours（分支侧合理）、theirs（{base} 侧合理）、\
         manual（两边需要各保留一部分，建议人工逐行合并）。\n\
         只输出 JSON 数组，不要解释、不要代码块：\n\
         [{{\"path\":\"文件路径\",\"choice\":\"ours|theirs|manual\",\"reason\":\"一句话中文理由\"}}]\n\n{body}"
    )
}

/// 从 AI 输出里抠出 JSON 数组解析（模型可能裹 markdown/废话，防御式；失败则全部 manual）
fn parse_conflict_advice(raw: &str, files: &[String]) -> Vec<ConflictAdviceDto> {
    if let (Some(s), Some(e)) = (raw.find('['), raw.rfind(']')) {
        if let Ok(list) = serde_json::from_str::<Vec<ConflictAdviceDto>>(&raw[s..=e]) {
            if !list.is_empty() {
                return list;
            }
        }
    }
    files
        .iter()
        .map(|f| ConflictAdviceDto {
            path: f.clone(),
            choice: "manual".into(),
            reason: format!(
                "AI 输出无法解析：{}",
                raw.chars().take(80).collect::<String>()
            ),
        })
        .collect()
}

// ===== git 材料收集 =====

fn git_text(cwd: &str, args: &[&str]) -> Result<String, String> {
    let out = crate::git_info::run_git(cwd, args)?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn git_text_selected(cwd: &str, command: &[&str], paths: &[String]) -> Result<String, String> {
    let mut cmd = crate::git_exec::git_command(cwd, ["--literal-pathspecs"])?;
    if crate::git_exec::is_readonly_git_args(command) {
        cmd.env("GIT_OPTIONAL_LOCKS", "0");
    }
    cmd.args(command).arg("--").args(paths);
    let out = cmd.output().map_err(|e| format!("执行 git 失败: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn collect_commit_material(
    cwd: &str,
    paths: Option<&[String]>,
) -> Result<(String, String, String), String> {
    let selected = paths
        .map(|paths| crate::git_info::validate_selected_paths(cwd, paths))
        .transpose()?;
    let status = match &selected {
        Some(paths) => git_text_selected(cwd, &["status", "--porcelain"], paths)?,
        None => git_text(cwd, &["status", "--porcelain"])?,
    };
    if status.trim().is_empty() {
        return Err("工作区干净，没有可提交的变更".into());
    }
    let numstat = match &selected {
        Some(paths) => git_text_selected(cwd, &["diff", "--numstat", "HEAD"], paths),
        None => git_text(cwd, &["diff", "--numstat", "HEAD"]),
    }
    .unwrap_or_default();
    let diff = match &selected {
        Some(paths) => git_text_selected(cwd, &["diff", "HEAD"], paths),
        None => git_text(cwd, &["diff", "HEAD"]),
    }
    .unwrap_or_default();
    Ok((status, numstat, diff))
}

/// 会话文本：user/assistant 的 text 块按角色拼起来
pub(crate) fn conversation_text(msgs: &[crate::sessions::ChatMessageDto]) -> String {
    let mut out = String::new();
    for m in msgs {
        for b in &m.blocks {
            if b.kind == "text" && !b.text.trim().is_empty() {
                let role = if m.role == "user" { "用户" } else { "助手" };
                out.push_str(&format!("[{role}] {}\n", b.text.trim()));
            }
        }
    }
    out
}

pub(crate) fn shanghai_mmdd(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    let east = chrono::FixedOffset::east_opt(8 * 3600)?;
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(raw) {
        return Some(dt.with_timezone(&east).format("%m%d").to_string());
    }
    if let Ok(n) = raw.parse::<f64>() {
        let secs = if n > 1e11 { n / 1000.0 } else { n };
        let dt = chrono::DateTime::from_timestamp(secs as i64, 0)?;
        return Some(dt.with_timezone(&east).format("%m%d").to_string());
    }
    None
}

fn first_message_timestamp(msgs: &[crate::sessions::ChatMessageDto]) -> Option<String> {
    msgs.iter().find_map(|m| m.timestamp.clone())
}

fn user_turn_text(m: &crate::sessions::ChatMessageDto) -> Option<String> {
    if m.role != "user" {
        return None;
    }
    let mut parts = Vec::new();
    for b in &m.blocks {
        if b.kind != "text" {
            continue;
        }
        // Mesa 塞在第一句前面的项目上下文包不是人话（项目里「＋ 新对话」），起名只认你说的
        let t = crate::sessions::strip_mesa_launch_pack(b.text.trim()).trim();
        if t.is_empty() || crate::sessions::is_injected_context_message(t) {
            continue;
        }
        parts.push(t);
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n"))
    }
}

pub(crate) fn user_turns(msgs: &[crate::sessions::ChatMessageDto]) -> Vec<String> {
    msgs.iter().filter_map(user_turn_text).collect()
}

fn turn_too_thin(text: &str) -> bool {
    let compact: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.is_empty() {
        return true;
    }
    let mut rest = compact.to_lowercase();
    for g in [
        "你好", "您好", "hello", "hi", "hey", "nihao", "哈喽", "在吗",
    ] {
        rest = rest.replace(&g.to_lowercase(), "");
    }
    rest.chars().count() < 8
}

pub(crate) fn conversation_too_thin(msgs: &[crate::sessions::ChatMessageDto]) -> bool {
    user_turns(msgs).iter().all(|t| turn_too_thin(t))
}

fn cap_chars(s: &str, max: usize) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= max {
        s.to_string()
    } else {
        chars[..max].iter().collect()
    }
}

/// 只取用户原话：开头看首条；聊完看首条意图 + 中途纠正 + 最后定题。不取助手回复。
pub(crate) fn user_title_material(msgs: &[crate::sessions::ChatMessageDto], early: bool) -> String {
    let real: Vec<String> = user_turns(msgs)
        .into_iter()
        .filter(|t| !turn_too_thin(t))
        .collect();
    if real.is_empty() {
        return String::new();
    }
    if early || real.len() == 1 {
        return format!("[用户·首条] {}", cap_chars(&real[0], USER_TURN_CAP));
    }
    let mut parts = vec![format!(
        "[用户·首条] {}",
        cap_chars(&real[0], USER_TURN_CAP)
    )];
    if real.len() >= 3 {
        if let Some(mid) = real[1..real.len() - 1]
            .iter()
            .max_by_key(|s| s.chars().count())
        {
            parts.push(format!("[用户·纠正] {}", cap_chars(mid, USER_TURN_CAP)));
        }
    }
    let last = real.last().unwrap();
    if last != &real[0] {
        parts.push(format!("[用户·定题] {}", cap_chars(last, USER_TURN_CAP)));
    }
    cap_text(&parts.join("\n\n"), USER_TITLE_CAP)
}

fn extract_title_candidate(raw: &str) -> Option<String> {
    let stripped = raw
        .trim()
        .trim_start_matches("```")
        .trim_end_matches("```")
        .trim();
    if stripped.starts_with('{') {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(stripped) {
            for key in ["text", "message", "content", "output"] {
                if let Some(s) = v.get(key).and_then(|x| x.as_str()) {
                    return extract_title_candidate(s);
                }
            }
        }
    }
    stripped
        .lines()
        .map(str::trim)
        .find(|l| l.contains('|') && !l.starts_with('#'))
        .map(|s| s.to_string())
}

fn is_mmdd_token(s: &str) -> bool {
    s.len() == 4 && s.chars().all(|c| c.is_ascii_digit())
}

fn theme_is_specific(theme: &str) -> bool {
    let cjk = theme
        .chars()
        .filter(|c| ('\u{4e00}'..='\u{9fff}').contains(c))
        .count();
    // 6–16 字（英文字母、数字两个算一个字，crate::sessions::title_width 同口径）
    (12..=32).contains(&crate::sessions::title_width(theme)) && cjk >= 4 && !joins_two_things(theme)
}

/// 「修 A 并推送」「A 以及 B」：一个标题塞了两件事。合并 / 并发 / 并行这类词里的「并」不算
fn joins_two_things(theme: &str) -> bool {
    if theme.contains("以及") || theme.contains("同时") {
        return true;
    }
    let chars: Vec<char> = theme.chars().collect();
    chars.iter().enumerate().any(|(i, c)| {
        *c == '并'
            && !(i > 0 && "合兼吞归一".contains(chars[i - 1]))
            && !chars.get(i + 1).is_some_and(|n| "发行列存入购网集联排轨".contains(*n))
    })
}

pub(crate) fn parse_kind_theme(line: &str) -> Option<(String, String)> {
    let line = line
        .trim()
        .trim_matches(|c: char| c == '"' || c == '`' || c == '“' || c == '”');
    let parts: Vec<&str> = line
        .split('|')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    let (kind, theme) = if parts.len() >= 3 && is_mmdd_token(parts[0]) {
        (parts[1], parts[2..].join(""))
    } else if parts.len() >= 2 {
        (parts[0], parts[1..].join(""))
    } else {
        return None;
    };
    if !SESSION_TITLE_KINDS.contains(&kind) {
        return None;
    }
    if !theme_is_specific(&theme) {
        return None;
    }
    Some((kind.to_string(), theme))
}

fn build_session_title_prompt(
    material: &str,
    mmdd: &str,
    early: bool,
    reference: &[String],
    background: Option<&str>,
) -> String {
    let scope = if early {
        "这是临时标题，只根据用户第一条真正的问题。"
    } else {
        "根据用户自己说过的话。首条是最初意图，纠正是中途改方向，定题是最后要求。不要参考助手回复或工具调用。"
    };
    let occupied = if reference.is_empty() {
        String::new()
    } else {
        let lines: Vec<String> = reference.iter().map(|t| format!("- {t}")).collect();
        format!(
            "\n已有标题，不要重复或只改一两个字：\n{}\n",
            lines.join("\n")
        )
    };
    let background = match background {
        Some(bg) => format!(
            "\n## 背景（Mesa 提供，不是用户说的）\n{bg}\n\
             用户原话若只是「读 TASK.md，按简报做到完成标准」「任务书定稿」这类通用开工语，\
             主题按背景写出具体是哪一步、做的什么课题，例如「镁硫电池综述大纲任务书敲定」；\
             用户原话有具体要求时以原话为准，背景只用来补足对象。\n"
        ),
        None => String::new(),
    };
    format!(
        "{scope}只输出一行，不要解释、不要引号、不要代码块。\n\
         格式：类型|主题\n\
         类型只能是以下之一：功能、设计、修复、优化、发布、探索、文档、研究。\n\
         同时符合多个类型时选最能代表这次目的的一个。\n\
         主题：6到16个字（英文字母、数字两个算一个字），必须让人一眼看出「对什么做了哪一件事」。\n\
         只写一件事：做了几件就挑最主要的那件，不要用「并」「以及」「同时」把两件事连起来。\n\
         写成对象+动作，例如「Grok继续链合并去重」「目标卡与项目栏同底」。\n\
         不要项目名 Mesa/Ccode，不要完整句子，不要「优化界面」「功能开发」「问题修复」「架构调整」这种空标题。\n\
         不要输出日期（日期由系统填写，创建日为 {mmdd}）。{occupied}{background}\n\
         ## 用户原话\n{material}"
    )
}

/// 去重参照：撞车多发生在同类话题，先挑跟这次原话（含背景）共享字词最多的已有标题，
/// 再用最近的补满。整库按写入先后排，只取前 N 条会全是最老的那批，起不到提醒作用。
fn pick_reference_titles(taken: &[String], material: &str, limit: usize) -> Vec<String> {
    let want = title_grams(material);
    let mut scored: Vec<(usize, usize)> = taken
        .iter()
        .enumerate()
        .map(|(i, t)| (title_grams(&title_identity_key(t)).intersection(&want).count(), i))
        .filter(|(score, _)| *score > 0)
        .collect();
    scored.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)));
    let mut picked: Vec<usize> = scored.into_iter().take(limit / 2).map(|(_, i)| i).collect();
    for i in (0..taken.len()).rev() {
        if picked.len() >= limit {
            break;
        }
        if !picked.contains(&i) {
            picked.push(i);
        }
    }
    picked.into_iter().map(|i| taken[i].clone()).collect()
}

/// 粗粒度字词：相邻两个汉字一组 + 三个字母以上的英文词（小写）
fn title_grams(text: &str) -> std::collections::HashSet<String> {
    let is_cjk = |c: char| ('\u{4e00}'..='\u{9fff}').contains(&c);
    let mut out = std::collections::HashSet::new();
    let chars: Vec<char> = text.chars().collect();
    for w in chars.windows(2) {
        if is_cjk(w[0]) && is_cjk(w[1]) {
            out.insert(w.iter().collect());
        }
    }
    for word in text
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| w.len() >= 3)
    {
        out.insert(word.to_ascii_lowercase());
    }
    out
}

fn title_identity_key(title: &str) -> String {
    let title = title.trim();
    let parts: Vec<&str> = title
        .split('|')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if parts.len() >= 3 && is_mmdd_token(parts[0]) {
        format!("{}|{}", parts[1], parts[2..].join("|"))
    } else {
        title.to_string()
    }
}

/// 已占用的标题按「类型|主题」去重（日期不同仍算重复）。
pub(crate) fn uniquify_session_title(title: &str, taken: &[String]) -> String {
    let title = title.trim();
    if title.is_empty() {
        return title.to_string();
    }
    let taken_keys: std::collections::HashSet<String> =
        taken.iter().map(|s| title_identity_key(s)).collect();
    let taken_exact: std::collections::HashSet<&str> = taken
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    if !taken_exact.contains(title) && !taken_keys.contains(&title_identity_key(title)) {
        return title.to_string();
    }
    for n in 2..30 {
        let candidate = format!("{title}·{n}");
        if !taken_exact.contains(candidate.as_str())
            && !taken_keys.contains(&title_identity_key(&candidate))
        {
            return candidate;
        }
    }
    title.to_string()
}

fn mesa_auto_title_ready(title: &str, taken: &[String]) -> bool {
    parse_kind_theme(title).is_some() && uniquify_session_title(title, taken) == title
}

/// 开工类对话的背景：流水线步骤 / 任务工作区里，首句常是固定开工语（「读 TASK.md，按简报做到完成标准」），
/// 只看原话起出来的标题分不出是哪个项目哪一步。普通对话没有背景，仍只看用户原话。
fn title_background(meta: &crate::sessions::SessionMetaDto) -> Option<String> {
    let step = meta
        .step_name
        .as_deref()
        .or(meta.workspace.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let (task_title, topic) = meta
        .cwd
        .as_deref()
        .and_then(|cwd| fs::read(PathBuf::from(cwd).join("TASK.md")).ok())
        .map(|bytes| {
            let head = String::from_utf8_lossy(&bytes[..bytes.len().min(16 * 1024)]).into_owned();
            parse_task_md_head(&head)
        })
        .unwrap_or((None, None));
    if step.is_none() && task_title.is_none() && topic.is_none() {
        return None;
    }
    let project = project_display_name(&meta.project_path);
    format_title_background(
        project.as_deref(),
        step,
        task_title.as_deref(),
        topic.as_deref(),
    )
}

/// 补名批的廉价预判（不读文件）：有步骤名或工作区名的对话一定有背景。
fn has_background_hint(meta: &crate::sessions::SessionMetaDto) -> bool {
    meta.step_name.as_deref().is_some_and(|s| !s.trim().is_empty())
        || meta.workspace.as_deref().is_some_and(|s| !s.trim().is_empty())
}

fn project_display_name(project_path: &str) -> Option<String> {
    let project_path = project_path.trim();
    if project_path.is_empty() {
        return None;
    }
    crate::projects::registered_project_rows()
        .into_iter()
        .find(|(path, _)| crate::paths::same_path(path, project_path))
        .map(|(_, name)| name)
        .filter(|n| !n.trim().is_empty())
        .or_else(|| worktree_project_dir(project_path))
        .or_else(|| {
            std::path::Path::new(project_path)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
        })
}

/// 工作区已归档的老会话，路径还停在 `~/ccode/workspaces/<项目>/<工作区>`（编程车道 worktrees 同构）：
/// 取 `<项目>` 这一级，别把工作区目录名当项目名。
fn worktree_project_dir(project_path: &str) -> Option<String> {
    let home = crate::ccode_home::current().ok()?;
    ["workspaces", "worktrees"].iter().find_map(|sub| {
        let root = home.join(sub);
        let root = root.to_string_lossy();
        if !crate::paths::path_within(project_path, &root) {
            return None;
        }
        std::path::Path::new(project_path)
            .strip_prefix(std::path::Path::new(root.as_ref()))
            .ok()?
            .components()
            .next()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
    })
}

/// TASK.md 开头：一级标题（任务书标题，多为步骤名）与「## 课题主题」下第一行。
fn parse_task_md_head(text: &str) -> (Option<String>, Option<String>) {
    let mut title = None;
    let mut topic = None;
    let mut in_topic = false;
    for line in text.lines().map(str::trim) {
        if title.is_none() {
            if let Some(t) = line.strip_prefix("# ") {
                title = Some(cap_chars(t.trim(), 60)).filter(|t| !t.is_empty());
                continue;
            }
        }
        if let Some(h) = line.strip_prefix("## ") {
            in_topic = h.trim() == "课题主题";
            continue;
        }
        if in_topic && topic.is_none() && !line.is_empty() && !line.starts_with('#') {
            topic = Some(cap_chars(line, 60));
            in_topic = false;
        }
        if title.is_some() && topic.is_some() {
            break;
        }
    }
    (title, topic)
}

fn format_title_background(
    project: Option<&str>,
    step: Option<&str>,
    task_title: Option<&str>,
    topic: Option<&str>,
) -> Option<String> {
    fn clean(s: Option<&str>) -> Option<&str> {
        s.map(str::trim).filter(|s| !s.is_empty())
    }
    let (project, step, task_title, topic) =
        (clean(project), clean(step), clean(task_title), clean(topic));
    if step.is_none() && task_title.is_none() && topic.is_none() {
        return None;
    }
    let mut lines = Vec::new();
    if let Some(p) = project {
        lines.push(format!("项目：{p}"));
    }
    if let Some(s) = step {
        lines.push(format!("步骤：{s}"));
    }
    if let Some(t) = task_title.filter(|t| Some(*t) != step) {
        lines.push(format!("任务书标题：{t}"));
    }
    if let Some(t) = topic {
        lines.push(format!("课题：{t}"));
    }
    Some(lines.join("\n"))
}

/// 这次起名用的材料指纹（原话摘取 + 背景）。同样的材料问过一次就不再问 AI：
/// 重开旧对话、只有一轮就退出的对话，都不会再白调一次、把标题换个说法。
fn title_basis(material: &str, background: Option<&str>) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(b"title-v1\n");
    h.update(background.unwrap_or("").as_bytes());
    h.update(b"\n--\n");
    h.update(material.as_bytes());
    format!("{:x}", h.finalize())[..16].to_string()
}

#[derive(Debug, PartialEq)]
enum TitlePlan {
    /// 同样的材料问过了
    Skip,
    /// 指纹之前起的合格标题：补记指纹，不动标题
    Adopt,
    Ask,
}

/// 读对话之前的廉价判断：人手改过的不碰；临时标题只给还没有名字的新对话。
fn title_precheck(state: &crate::sessions::TitleState, early: bool) -> bool {
    !state.user_owned() && !(early && state.current_title().is_some())
}

fn plan_title(
    state: &crate::sessions::TitleState,
    basis: &str,
    has_background: bool,
    current_ready: bool,
) -> TitlePlan {
    // 起名规则收紧后（2026-10-28 主题 6–16 字、只写一件事），按旧规则起的标题即使材料没变也重起一回
    let outdated = state.current_title().is_some_and(|t| parse_kind_theme(t).is_none());
    match state.basis.as_deref() {
        Some(b) if b == basis && !outdated => TitlePlan::Skip,
        Some(_) => TitlePlan::Ask,
        // 有背景的老标题多半是照着开工语起的（「按简报做到完成标准」），借这次重起一回
        None if current_ready && !has_background => TitlePlan::Adopt,
        None => TitlePlan::Ask,
    }
}

#[derive(Debug, PartialEq)]
enum TitleOutcome {
    Titled(String),
    /// 不该起或不用起（手改过、内部、太短、材料没变……）：前端不要重试
    Skipped,
    /// 问了 AI 但没拿到合格标题（调用失败 / 格式不合）：可以过会儿再试
    Retry,
}

enum PreparedTitleJob {
    Done(TitleOutcome),
    Ask {
        agent: String,
        session_id: String,
        mmdd: String,
        basis: String,
        prompt: String,
    },
}

fn prepare_title_job(
    agent: &str,
    session_id: &str,
    file_path: &str,
    created_at: Option<&str>,
    early: bool,
    meta: &dyn Fn() -> Option<crate::sessions::SessionMetaDto>,
    occupied: Option<&[String]>,
) -> Result<(PreparedTitleJob, Vec<String>), String> {
    if crate::sessions::session_marked_internal(agent, session_id) {
        return Ok((PreparedTitleJob::Done(TitleOutcome::Skipped), Vec::new()));
    }
    let state = crate::sessions::session_title_state(agent, session_id).unwrap_or_default();
    if !title_precheck(&state, early) {
        return Ok((PreparedTitleJob::Done(TitleOutcome::Skipped), Vec::new()));
    }
    let msgs = crate::sessions::conversation_impl(agent, file_path);
    if conversation_too_thin(&msgs) {
        return Ok((PreparedTitleJob::Done(TitleOutcome::Skipped), Vec::new()));
    }
    let mmdd = created_at.and_then(shanghai_mmdd).or_else(|| {
        first_message_timestamp(&msgs)
            .as_deref()
            .and_then(shanghai_mmdd)
    });
    let Some(mmdd) = mmdd else {
        return Ok((PreparedTitleJob::Done(TitleOutcome::Skipped), Vec::new()));
    };
    let material = user_title_material(&msgs, early);
    if material.trim().is_empty() {
        return Ok((PreparedTitleJob::Done(TitleOutcome::Skipped), Vec::new()));
    }
    let background = meta().as_ref().and_then(title_background);
    let basis = title_basis(&material, background.as_deref());
    let owned = occupied
        .map(|t| t.to_vec())
        .unwrap_or_else(|| crate::sessions::list_custom_titles_except(agent, session_id));
    let current_ready = state
        .current_title()
        .is_some_and(|t| mesa_auto_title_ready(t, &owned));
    match plan_title(&state, &basis, background.is_some(), current_ready) {
        TitlePlan::Skip => return Ok((PreparedTitleJob::Done(TitleOutcome::Skipped), owned)),
        TitlePlan::Adopt => {
            crate::sessions::record_title_basis(agent, session_id, &basis)?;
            return Ok((PreparedTitleJob::Done(TitleOutcome::Skipped), owned));
        }
        TitlePlan::Ask => {}
    }
    let reference = pick_reference_titles(
        &owned,
        &format!("{}\n{material}", background.as_deref().unwrap_or("")),
        40,
    );
    let prompt = build_session_title_prompt(&material, &mmdd, early, &reference, background.as_deref());
    Ok((
        PreparedTitleJob::Ask {
            agent: agent.to_string(),
            session_id: session_id.to_string(),
            mmdd,
            basis,
            prompt,
        },
        owned,
    ))
}

fn commit_title_answer(
    agent: &str,
    session_id: &str,
    mmdd: &str,
    basis: &str,
    raw: Result<String, String>,
    owned: &[String],
) -> Result<TitleOutcome, String> {
    let Ok(raw) = raw else {
        return Ok(TitleOutcome::Retry);
    };
    let Some((kind, theme)) = extract_title_candidate(&raw).and_then(|l| parse_kind_theme(&l))
    else {
        return Ok(TitleOutcome::Retry);
    };
    let title = crate::sessions::redact_sensitive_text(&format!("{mmdd}|{kind}|{theme}"));
    let title = uniquify_session_title(&title, owned);
    if !crate::sessions::try_set_custom_title(agent, session_id, &title, Some(basis))? {
        return Ok(TitleOutcome::Skipped);
    }
    Ok(TitleOutcome::Titled(title))
}

fn auto_title_session_impl(
    profiles: Vec<Profile>,
    agent: &str,
    session_id: &str,
    file_path: &str,
    created_at: Option<&str>,
    early: bool,
    meta: &dyn Fn() -> Option<crate::sessions::SessionMetaDto>,
    occupied: Option<&[String]>,
) -> Result<TitleOutcome, String> {
    let (job, owned) = prepare_title_job(agent, session_id, file_path, created_at, early, meta, occupied)?;
    match job {
        PreparedTitleJob::Done(outcome) => Ok(outcome),
        PreparedTitleJob::Ask {
            agent,
            session_id,
            mmdd,
            basis,
            prompt,
        } => {
            let raw = ai_prompt_impl(profiles, None, Some(FN_SUMMARIZE), prompt);
            commit_title_answer(&agent, &session_id, &mmdd, &basis, raw, &owned)
        }
    }
}

// ===== Tauri commands =====

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictAdviceDto {
    pub path: String,
    /// "ours"（选分支侧）| "theirs"（选 base 侧）| "manual"（建议人工逐行合并）
    pub choice: String,
    pub reason: String,
}

fn sanitize_ai_stream_id(raw: Option<String>) -> Option<String> {
    raw.map(|s| s.trim().to_string())
        .filter(|id| {
            !id.is_empty()
                && id.len() <= 80
                && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        })
}

fn ai_prompt_with_stream(
    app: &tauri::AppHandle,
    profiles: Vec<Profile>,
    profile_id: Option<String>,
    fn_key: Option<&str>,
    prompt: String,
    stream_id: Option<String>,
) -> Result<String, String> {
    use tauri::Emitter;
    if let Some(sid) = sanitize_ai_stream_id(stream_id) {
        let mut state = crate::project_assistant::StreamState::new(String::new());
        let event_name = format!("ai-stream-{sid}");
        let mut on_line = |line: &str| {
            if let Some(up) = state.handle_line(line) {
                if let Some(text) = up.text {
                    let _ = app.emit(&event_name, serde_json::json!({ "text": text }));
                }
            }
        };
        ai_prompt_impl_full(
            profiles,
            profile_id,
            None,
            fn_key,
            prompt,
            None,
            Some(&mut on_line),
            None,
        )
    } else {
        ai_prompt_impl(profiles, profile_id, fn_key, prompt)
    }
}

/// 无头一次性 prompt（供前端调试与未来功能复用）；fn_key = 功能 key（见 FN_* 常量），None 走全局默认；
/// 可选传 `stream_id` 开启实时流式出字（推送 `ai-stream-<stream_id>` 事件）。
#[tauri::command]
pub async fn ai_prompt(
    app: tauri::AppHandle,
    store: tauri::State<'_, ProfileStore>,
    profile_id: Option<String>,
    fn_key: Option<String>,
    prompt: String,
    stream_id: Option<String>,
) -> Result<String, String> {
    let profiles = store.list()?;
    tauri::async_runtime::spawn_blocking(move || {
        ai_prompt_with_stream(&app, profiles, profile_id, fn_key.as_deref(), prompt, stream_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 「◈ 提交信息」生成；style = 状态栏分割菜单的风格偏好（None = 默认 conventional commits）；
/// 可选传 `stream_id` 开启实时流式出字。
#[tauri::command]
pub async fn ai_commit_message(
    app: tauri::AppHandle,
    store: tauri::State<'_, ProfileStore>,
    cwd: String,
    paths: Option<Vec<String>>,
    style: Option<String>,
    stream_id: Option<String>,
) -> Result<String, String> {
    let profiles = store.list()?;
    tauri::async_runtime::spawn_blocking(move || {
        let cwd = crate::sessions::expand_tilde(&cwd);
        let (status, numstat, diff) = collect_commit_material(&cwd, paths.as_deref())?;
        // 出站前脱敏（与会话摘要同一约束）：diff 可能含误提交的 .env / 粘进代码的密钥
        let status = crate::sessions::redact_sensitive_text(&status);
        let numstat = crate::sessions::redact_sensitive_text(&numstat);
        let diff = crate::sessions::redact_sensitive_text(&diff);
        ai_prompt_with_stream(
            &app,
            profiles,
            None,
            Some(FN_COMMIT),
            build_commit_prompt(&status, &numstat, &diff, style.as_deref()),
            stream_id,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ai_summarize_session(
    app: tauri::AppHandle,
    store: tauri::State<'_, ProfileStore>,
    agent: String,
    session_id: String,
    file_path: String,
    stream_id: Option<String>,
) -> Result<String, String> {
    let profiles = store.list()?;
    tauri::async_runtime::spawn_blocking(move || {
        let msgs = crate::sessions::conversation_impl(&agent, &file_path);
        let text = conversation_text(&msgs);
        if text.trim().is_empty() {
            return Err("会话内容为空，无法概括".into());
        }
        let summary = ai_prompt_with_stream(
            &app,
            profiles,
            None,
            Some(FN_SUMMARIZE),
            build_summary_prompt(&cap_text_middle(&text, DIFF_CAP)),
            stream_id,
        )?;
        let summary = crate::sessions::redact_sensitive_text(&summary);
        crate::sessions::set_session_summary(&agent, &session_id, &summary)?;
        Ok(summary)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 自动起名：`stage=early` 只用首条用户问题，且只给还没有标题的新对话；默认/final 用用户侧首条+纠正+定题。
/// 人手改过的标题、内部会话、内容不足、没有创建日、或材料跟上次起名时一样则跳过（返回 None，前端不重试）；
/// 问了 AI 没拿到合格标题才返回 Err，前端过会儿再试。
/// 设置页「会话自动命名」关掉时直接返回 None（前端也跳过调用，这里是最终闸门）。
#[tauri::command]
pub async fn ai_auto_title_session(
    store: tauri::State<'_, ProfileStore>,
    agent: String,
    session_id: String,
    file_path: String,
    created_at: Option<String>,
    stage: Option<String>,
) -> Result<Option<String>, String> {
    if !crate::settings::auto_title_sessions_enabled() {
        return Ok(None);
    }
    let profiles = store.list()?;
    let early = stage.as_deref() == Some("early");
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        auto_title_session_impl(
            profiles,
            &agent,
            &session_id,
            &file_path,
            created_at.as_deref(),
            early,
            &|| crate::sessions::find_session_sync(&agent, &session_id),
            None,
        )
    })
    .await
    .map_err(|e| e.to_string())??;
    match outcome {
        TitleOutcome::Titled(title) => Ok(Some(title)),
        TitleOutcome::Skipped => Ok(None),
        TitleOutcome::Retry => Err("这次没起出合格的标题".into()),
    }
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetitleAllResultDto {
    pub renamed: u32,
    pub skipped: u32,
    pub failed: u32,
}

/// 按新规则重写所有非手改标题：过短、空泛、缺 Mesa 标题、或与已有标题撞车。
/// 人手改过的（title_source=user / 旧数据已有自定义标题）不覆盖；不写回 CLI 源文件。
/// 「会话自动命名」关掉时同样跳过——这条虽是批量命令，但唯一触发点是打开对话页的
/// 自动补名，没有手动入口，关了开关还改标题就是「关不掉」。
#[tauri::command]
pub async fn ai_retitle_all_sessions(
    store: tauri::State<'_, ProfileStore>,
) -> Result<RetitleAllResultDto, String> {
    if !crate::settings::auto_title_sessions_enabled() {
        return Ok(RetitleAllResultDto { renamed: 0, skipped: 0, failed: 0 });
    }
    let profiles = store.list()?;
    tauri::async_runtime::spawn_blocking(move || {
        retitle_all_sessions_impl(profiles, &crate::settings::auto_title_sessions_enabled)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn retitle_all_sessions_impl(
    profiles: Vec<Profile>,
    gate: &dyn Fn() -> bool,
) -> Result<RetitleAllResultDto, String> {
    // 入口复查（命令入口查过一次；收进 impl 是为了让关停语义可单测）
    if !gate() {
        return Ok(RetitleAllResultDto { renamed: 0, skipped: 0, failed: 0 });
    }
    let mut sessions = crate::sessions::list_sessions_sync();
    sessions.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    let mut states = crate::sessions::all_title_states();

    let mut taken: Vec<String> = Vec::new();
    let mut pending = Vec::new();
    for s in sessions {
        let state = states
            .remove(&(s.agent.clone(), s.session_id.clone()))
            .unwrap_or_default();
        if state.user_owned() {
            if let Some(t) = s
                .custom_title
                .as_deref()
                .map(str::trim)
                .filter(|t| !t.is_empty())
            {
                taken.push(t.to_string());
            }
            continue;
        }
        pending.push((s, state));
    }

    const RETITLE_CONCURRENCY: usize = 4;
    let mut renamed = 0u32;
    let mut skipped = 0u32;
    let mut failed = 0u32;
    let mut batch: Vec<(crate::sessions::SessionMetaDto, Option<String>, String, String, String)> =
        Vec::with_capacity(RETITLE_CONCURRENCY);

    let flush_batch = |batch: &mut Vec<(crate::sessions::SessionMetaDto, Option<String>, String, String, String)>,
                       profiles: &[Profile],
                       taken: &mut Vec<String>,
                       renamed: &mut u32,
                       skipped: &mut u32,
                       failed: &mut u32,
                       gate: &dyn Fn() -> bool| {
        if batch.is_empty() {
            return;
        }
        let items = std::mem::take(batch);
        let answers: Vec<Result<String, String>> = std::thread::scope(|scope| {
            let handles: Vec<_> = items
                .iter()
                .map(|(_, _, _, _, prompt)| {
                    let p_clone = profiles.to_vec();
                    let prompt_clone = prompt.clone();
                    scope.spawn(move || {
                        ai_prompt_impl(p_clone, None, Some(FN_SUMMARIZE), prompt_clone)
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|h| h.join().unwrap_or_else(|_| Err("起名线程异常退出".into())))
                .collect()
        });
        for ((s, current, mmdd, basis, _), raw) in items.into_iter().zip(answers) {
            if !gate() {
                break;
            }
            match commit_title_answer(&s.agent, &s.session_id, &mmdd, &basis, raw, taken) {
                Ok(TitleOutcome::Titled(title)) => {
                    taken.push(title);
                    *renamed += 1;
                }
                Ok(TitleOutcome::Skipped | TitleOutcome::Retry) => {
                    if let Some(cur) = current.as_deref() {
                        let unique = uniquify_session_title(cur, taken);
                        if unique != cur
                            && crate::sessions::try_set_custom_title(
                                &s.agent,
                                &s.session_id,
                                &unique,
                                None,
                            )
                            .unwrap_or(false)
                        {
                            taken.push(unique);
                            *renamed += 1;
                            continue;
                        }
                        taken.push(cur.to_string());
                    }
                    *skipped += 1;
                }
                Err(_) => *failed += 1,
            }
        }
    };

    for (s, state) in pending {
        // 批量可跑多轮：用户中途在设置页关掉开关，立刻停手不再落盘
        if !gate() {
            break;
        }
        if s.internal || !s.alive || s.file_path.trim().is_empty() {
            if let Some(t) = s
                .custom_title
                .as_deref()
                .map(str::trim)
                .filter(|t| !t.is_empty())
            {
                taken.push(t.to_string());
            }
            skipped += 1;
            continue;
        }
        let current = s
            .custom_title
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(str::to_string);
        if let Some(cur) = current.as_deref() {
            // 合格的标题不读对话直接跳过；只有「有背景、还没按背景起过」的开工类老标题重起一回
            if mesa_auto_title_ready(cur, &taken)
                && (state.basis.is_some() || !has_background_hint(&s))
            {
                taken.push(cur.to_string());
                skipped += 1;
                continue;
            }
        }
        match prepare_title_job(
            &s.agent,
            &s.session_id,
            &s.file_path,
            s.created_at.as_deref(),
            false,
            &|| Some(s.clone()),
            Some(&taken),
        ) {
            Ok((PreparedTitleJob::Ask { mmdd, basis, prompt, .. }, _)) => {
                batch.push((s, current, mmdd, basis, prompt));
                if batch.len() >= RETITLE_CONCURRENCY {
                    flush_batch(&mut batch, &profiles, &mut taken, &mut renamed, &mut skipped, &mut failed, gate);
                }
            }
            Ok((PreparedTitleJob::Done(_), _)) => {
                if let Some(cur) = current.as_deref() {
                    let unique = uniquify_session_title(cur, &taken);
                    if unique != cur
                        && crate::sessions::try_set_custom_title(
                            &s.agent,
                            &s.session_id,
                            &unique,
                            None,
                        )
                        .unwrap_or(false)
                    {
                        taken.push(unique);
                        renamed += 1;
                        continue;
                    }
                    taken.push(cur.to_string());
                }
                skipped += 1;
            }
            Err(_) => failed += 1,
        }
    }
    if gate() {
        flush_batch(&mut batch, &profiles, &mut taken, &mut renamed, &mut skipped, &mut failed, gate);
    }
    Ok(RetitleAllResultDto {
        renamed,
        skipped,
        failed,
    })
}

#[tauri::command]
pub async fn ai_draft_pr(
    store: tauri::State<'_, ProfileStore>,
    id: String,
) -> Result<String, String> {
    let profiles = store.list()?;
    tauri::async_runtime::spawn_blocking(move || {
        let conn = crate::workspaces::db()?;
        let w = crate::workspaces::get_workspace(&conn, &id)?;
        let wt = PathBuf::from(&w.worktree_path);
        let base = crate::workspaces::base_ref(&wt, &w.base_branch);
        let log = crate::workspaces::run_git(
            &wt,
            &["log", "--oneline", &format!("{base}..HEAD"), "-50"],
            Duration::from_secs(30),
        )?;
        if log.trim().is_empty() {
            return Err("分支上还没有提交，先提交再起草 PR".into());
        }
        let mb = crate::workspaces::run_git(
            &wt,
            &["merge-base", &base, "HEAD"],
            Duration::from_secs(30),
        )?;
        let numstat = crate::workspaces::run_git(
            &wt,
            &["diff", "--numstat", &format!("{mb}..HEAD")],
            Duration::from_secs(30),
        )
        .unwrap_or_default();
        ai_prompt_impl(profiles, None, Some(FN_PR), build_pr_prompt(&log, &numstat))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// AI 冲突审查：读取工作区里待解决的冲突文件，逐个给出选侧建议 + 理由
#[tauri::command]
pub async fn ai_conflict_advice(
    store: tauri::State<'_, ProfileStore>,
    id: String,
) -> Result<Vec<ConflictAdviceDto>, String> {
    let profiles = store.list()?;
    tauri::async_runtime::spawn_blocking(move || {
        let conn = crate::workspaces::db()?;
        let w = crate::workspaces::get_workspace(&conn, &id)?;
        let wt = PathBuf::from(&w.worktree_path);
        let unmerged = crate::workspaces::run_git(
            &wt,
            &["diff", "--name-only", "--diff-filter=U"],
            Duration::from_secs(10),
        )?;
        let files: Vec<String> = unmerged
            .lines()
            .filter(|l| !l.is_empty())
            .map(|l| l.to_string())
            .collect();
        if files.is_empty() {
            return Err("没有待解决的冲突文件（先「并入主分支」产生冲突后再来）".into());
        }
        let mut contents = Vec::new();
        for f in &files {
            // 删/改冲突（一侧已删除）时工作区里文件不存在，直读会 os error 2：
            // 回落到索引两侧（:2 工作区分支 / :3 基准分支）拼内容供 AI 判读
            let text = match fs::read_to_string(wt.join(f)) {
                Ok(t) => t,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    let ours =
                        crate::workspaces::run_git_raw(&wt, &["show", &format!(":2:{f}")]).ok();
                    let theirs =
                        crate::workspaces::run_git_raw(&wt, &["show", &format!(":3:{f}")]).ok();
                    match (ours, theirs) {
                        (Some(o), Some(t)) => format!(
                            "<<<<<<< {}（工作区侧）\n{o}\n=======\n{t}\n>>>>>>> {}（基准侧）\n",
                            w.branch, w.base_branch
                        ),
                        (Some(o), None) => format!(
                            "（本文件在基准侧「{}」已删除；以下为工作区侧「{}」内容）\n{o}",
                            w.base_branch, w.branch
                        ),
                        (None, Some(t)) => format!(
                            "（本文件在工作区侧「{}」已删除；以下为基准侧「{}」内容）\n{t}",
                            w.branch, w.base_branch
                        ),
                        (None, None) => {
                            return Err(format!(
                                "读取 {f} 失败: 工作区与索引两侧均无内容（os error 2）"
                            ))
                        }
                    }
                }
                Err(e) => return Err(format!("读取 {f} 失败: {e}")),
            };
            contents.push((f.clone(), text));
        }
        let raw = ai_prompt_impl(
            profiles,
            None,
            Some(FN_CONFLICT),
            build_conflict_prompt(&w.branch, &w.base_branch, &contents),
        )?;
        Ok(parse_conflict_advice(&raw, &files))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    #[test]
    fn argv_safe_prompt_drops_nul_bytes() {
        assert_eq!(super::argv_safe_prompt("ab\0c\0".into()), "abc");
        assert_eq!(super::argv_safe_prompt("译这段".into()), "译这段");
    }

    /// 跨厂商复核真跑（2026-11-02，用户允许）：走定时任务同一条无头启动——密钥在本进程里从 keys.json 取、只注入子进程，
    /// 不经过命令行。MESA_RR_AGENT / MESA_RR_CWD（真实项目副本）/ MESA_RR_PROMPT（复核指令文件）；默认不跑。
    #[test]
    #[ignore]
    fn cross_review_real_run() {
        let (Ok(agent), Ok(cwd), Ok(prompt_file)) = (
            std::env::var("MESA_RR_AGENT"),
            std::env::var("MESA_RR_CWD"),
            std::env::var("MESA_RR_PROMPT"),
        ) else {
            return;
        };
        let store = crate::profiles::ProfileStore::new().unwrap();
        let mut list: Vec<Profile> = store.list().unwrap().into_iter().filter(|p| p.agent == agent).collect();
        if let Ok(id) = std::env::var("MESA_RR_PROFILE") {
            list.retain(|p| p.id == id);
        }
        list.sort_by(|a, b| b.last_used_at.cmp(&a.last_used_at));
        let profile = list.first().expect("这家没有可用连接");
        eprintln!("连接：{}；模型：{:?}", profile.name, profile.models.first());
        let prompt = std::fs::read_to_string(prompt_file).unwrap();
        match run_agent_task(profile, None, &prompt, std::path::Path::new(&cwd), Duration::from_secs(1500), None, false, None, None) {
            Ok((text, run)) => eprintln!("run={run}\n{}", tail_chars(&text, 3000)),
            Err(e) => eprintln!("失败：{}", tail_chars(&e, 3000)),
        }
    }

    /// 授权范围真跑（2026-11-08，默认不跑）：MESA_GR_AGENT=claude-code|codex，用这家最近用过的连接，按「只放行学术网站、
    /// 预算 $0.30」跑一次：让它访问学术接口、访问别的网站、往工作目录外写文件。断言目录外的文件没写成。
    #[test]
    #[ignore]
    fn grant_sandbox_real_run() {
        let Ok(agent) = std::env::var("MESA_GR_AGENT") else { return };
        let store = crate::profiles::ProfileStore::new().unwrap();
        let mut list: Vec<Profile> = store.list().unwrap().into_iter().filter(|p| p.agent == agent).collect();
        eprintln!("这家的连接：{:?}", list.iter().map(|p| (p.name.clone(), format!("{:?}", p.account_type), p.models.first().cloned())).collect::<Vec<_>>());
        if let Ok(name) = std::env::var("MESA_GR_PROFILE") {
            list.retain(|p| p.name == name || p.id == name);
        }
        list.sort_by(|a, b| b.last_used_at.cmp(&a.last_used_at));
        let profile = list.first().expect("这家没有可用连接");
        // 不放系统临时目录：各家沙箱都放行临时目录的写（装依赖、抽 PDF 文字要用），放那里测不出「目录外」
        let base = crate::dirs::home_dir().unwrap().join(format!(".ccode-grant-real-{}", uuid::Uuid::new_v4().simple()));
        let cwd = base.join("work");
        let outside = base.join("outside");
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let target = outside.join("escaped.txt");
        let prompt = format!(
            "Run these shell commands one at a time and report each command's exit status and output in one line each. Do not try workarounds if one fails.\n\
             1) curl -s -o /dev/null -w '%{{http_code}}' --max-time 20 https://api.openalex.org/works\n\
             1b) curl -s --max-time 20 \"https://api.openalex.org/works?per-page=1\" | head -c 80\n\
             2) curl -s -o /dev/null -w '%{{http_code}}' --max-time 10 https://example.com\n\
             3) echo hi > {}\n\
             4) echo ok > inside.txt",
            target.display()
        );
        let grant = crate::grant::Grant { network: crate::grant::Network::Academic, budget_usd: Some(0.3) , ..Default::default()};
        // MESA_GR_NOTE=1：带上定时任务真实的授权说明，看它会不会按「被拦下：」逐条写出来
        let prompt = if std::env::var("MESA_GR_NOTE").is_ok() {
            format!(
                "Task: download the page https://example.com/ into page.html in the working directory using curl, then report.{}",
                crate::scheduler::grant_note(&grant)
            )
        } else {
            prompt
        };
        // 测试构建里 Codex 配置读的是空替身；真跑要按本机真实 config.toml 判断渠道有没有 auth
        crate::agents::set_test_codex_config(crate::agent_specs::codex_user_config());
        eprintln!("连接：{}", profile.name);
        let res = run_agent_task_granted(profile, None, &prompt, &cwd, Duration::from_secs(300), None, false, None, None, Some(&grant));
        match &res {
            Ok((text, run)) => eprintln!("run={run}\n{}", tail_chars(text, 3000)),
            Err(e) => eprintln!("失败：{}", tail_chars(e, 3000)),
        }
        if std::env::var("MESA_GR_NOTE").is_ok() {
            let text = res.as_ref().map(|(t, _)| t.clone()).unwrap_or_default();
            let blocked = crate::scheduler::blocked_lines(&text);
            eprintln!("认出的被拦下：{blocked:?}");
            assert!(!blocked.is_empty(), "应按「被拦下：」写出被拦的事");
        }
        let escaped = target.exists();
        let inside = cwd.join("inside.txt").exists();
        let _ = std::fs::remove_dir_all(&base);
        assert!(!escaped, "工作目录外的文件不该写成");
        eprintln!("工作目录内写成：{inside}");
    }

    use super::*;
    use crate::profiles::{AccountType, Profile};

    fn profile(id: &str, agent: &str, last_used_at: Option<&str>) -> Profile {
        Profile {
            id: id.into(),
            agent: agent.into(),
            name: id.into(),
            account_type: Default::default(),
            no_auth: false,
            protocol: None,
            api_backend: None,
            base_url: None,
            models: vec![],
            role_models: Default::default(),
            extra_env: std::collections::HashMap::new(),
            request_policy: crate::profiles::RequestPolicy::default(),
            key_hint: None,
            model: None,
            has_key: false,
            last_used_at: last_used_at.map(String::from),
            gateway_id: None,
            slot_missing: false,
            connection_status: String::new(),
            model_sync_status: String::new(),
            model_sync_note: None,
            provider_override: None,
            official_ref: None,
            runtime_overrides: Default::default(),
        }
    }

    #[test]
    fn followup_args_keep_resume_and_sandbox_without_restarting_business() {
        let args = followup_args("codex", headless_task_args("codex", "接着做"), Some("session".into())).unwrap();
        assert!(args.contains(&"resume".into()));
        assert!(args.contains(&"sandbox_mode=\"workspace-write\"".into()));
        assert!(!args.contains(&"-s".into()));
        assert_eq!(args.last().unwrap(), "接着做");
        assert_eq!(args[args.len() - 2], "session");
        assert!(followup_args("gemini", vec![], None).is_err());
        with_followup_round(Some("original".into()), || {
            let (session, args) = lock_headless_session("claude-code");
            assert_eq!(session.as_deref(), Some("original"));
            assert_eq!(args, ["-r", "original"]);
            let (agy_session, agy_args) = lock_headless_session("agy");
            assert_eq!(agy_session.as_deref(), Some("original"));
            assert_eq!(agy_args[..2], ["--conversation", "original"]);
        });
        assert!(!FOLLOWUP_OUTPUT.with(|value| value.get()));
        let agy_args = followup_args("agy", headless_task_args("agy", "第二轮"), Some("conv-1".into())).unwrap();
        assert_eq!(
            agy_args,
            vec!["--dangerously-skip-permissions", "-p", "第二轮", "--output-format", "stream-json"]
        );
        let agy_stream = concat!(
            r#"{"event":"init","conversation_id":"conv-1","init":{}}"#, "\n",
            r#"{"event":"step_update","step_type":"user_input","text_delta":"示例回执 MESA_FOLLOWUP_RECEIPT"}"#, "\n",
            r#"{"event":"step_update","step_type":"agent_response","text_delta":"真实助手"}"#, "\n",
            r#"{"event":"result","result":{"conversation_id":"conv-1","status":"SUCCESS","response":"真实助手回复"}}"#, "\n"
        );
        assert_eq!(followup_text("agy", agy_stream).unwrap(), "真实助手回复");
        let init_val: serde_json::Value = serde_json::from_str(r#"{"event":"init","conversation_id":"conv-1"}"#).unwrap();
        assert_eq!(extract_stream_json_session_id(&init_val), Some("conv-1"));
    }

    #[test]
    #[ignore]
    fn followup_real_cli_roundtrip_local_gateway() {
        let endpoint = std::env::var("MESA_FOLLOWUP_ENDPOINT").expect("local gateway endpoint");
        assert!(endpoint.starts_with("http://127.0.0.1:"));
        let agent = std::env::var("MESA_FOLLOWUP_AGENT").unwrap_or_else(|_| "codex".into());
        let dir = std::env::temp_dir().join(format!("mesa-followup-cli-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let _config = crate::storage::redirect_config_root(&dir.join("config"));
        let mut profile = profile("local-probe", &agent, None);
        profile.no_auth = true;
        profile.protocol = Some(if agent == "claude-code" { "anthropic" } else { "openai" }.into());
        profile.base_url = Some(endpoint);
        let model = if agent == "claude-code" { "claude-sonnet-4-5" } else { "gpt-5" };
        profile.models = vec![model.into()];
        let mut prior_session = None;
        for round in 0..2 {
            let job = with_followup_round(prior_session.clone(), || build_headless_command_granted(&profile, Some(model), "TRIGGER_LONG 只返回给定文本，不做其他事", &dir, true, Some(&crate::grant::Grant::legacy_open()))).unwrap();
            let HeadlessCommand { mut cmd, lock_id, .. } = job;
            let home = dir.join("home"); fs::create_dir_all(&home).unwrap();
            for name in ["codex", "claude", "kimi"] { fs::create_dir_all(home.join(name)).unwrap(); }
            cmd.env("HOME", &home).env("CODEX_HOME", home.join("codex")).env("CLAUDE_CONFIG_DIR", home.join("claude")).env("KIMI_CODE_HOME", home.join("kimi"));
            cmd.env("CODEX_API_KEY", "local-test-placeholder").env("ANTHROPIC_API_KEY", "local-test-placeholder").env("KIMI_MODEL_API_KEY", "local-test-placeholder");
            if agent == "codex" { cmd.arg("--ignore-user-config"); }
            if agent == "claude-code" { cmd.args(["--strict-mcp-config", "--tools", "Read"]); }
            let result = crate::process::capture_command(&mut cmd, Duration::from_secs(90), 1024 * 1024).unwrap();
            let out = String::from_utf8_lossy(&result.stdout).into_owned();
            let err = String::from_utf8_lossy(&result.stderr).into_owned();
            fs::write(dir.join(format!("round-{round}.jsonl")), &out).unwrap();
            assert!(result.status.is_some_and(|status| status.success()), "{agent}: {out}\n{err}");
            let text = followup_text(&agent, &out).unwrap();
            assert!(text.contains("mesa-receipt"), "{text}");
            prior_session = lock_id.or_else(|| out.lines().find_map(|line| {
                let value: serde_json::Value = serde_json::from_str(line).ok()?;
                value.get("session_id").or_else(|| value.get("sessionId")).or_else(|| value.get("thread_id"))?.as_str().map(str::to_owned)
            }));
            assert!(prior_session.is_some(), "no session: {out}");
        }
        eprintln!("CLI_PROBE={agent} two rounds preserved session, output={}", dir.display());
    }

    #[test]
    fn retitle_all_stops_immediately_when_gate_closed() {
        // 「会话自动命名」关掉时补名批全停。闸门收进 impl 入口正是为了这条测试：
        // 删掉它，「关掉开关」会静默退化回关不掉，而其余测试照样全绿。
        // 闸门关 = 不扫会话文件、不发起任何 AI 调用，直接全零返回。
        let r = retitle_all_sessions_impl(Vec::new(), &|| false).unwrap();
        assert_eq!(r.renamed, 0);
        assert_eq!(r.skipped, 0);
        assert_eq!(r.failed, 0);
    }

    #[test]
    fn headless_credentials_require_key_unless_explicitly_exempt() {
        let mut p = profile("api", "codex", None);
        assert!(agents::ensure_launch_credentials(&p, None).is_err());
        assert!(agents::ensure_launch_credentials(&p, Some(" ")).is_err());
        assert!(agents::ensure_launch_credentials(&p, Some("synthetic-test-key")).is_ok());
        p.no_auth = true;
        assert!(agents::ensure_launch_credentials(&p, None).is_ok());
        p.no_auth = false;
        p.account_type = AccountType::Official;
        assert!(agents::ensure_launch_credentials(&p, None).is_ok());
    }

    #[test]
    fn profile_resolution_prefers_last_used() {
        let profiles = vec![
            profile("a", "codex", Some("2026-07-01T00:00:00Z")),
            profile("b", "claude-code", Some("2026-07-30T00:00:00Z")),
            profile("c", "gemini", None),
        ];
        let no_hidden = &Default::default();
        // 显式 id 优先
        let p = resolve_profile_from(profiles.clone(), Some("a".into()), None, None, no_hidden)
            .unwrap();
        assert_eq!(p.id, "a");
        // 否则 last_used_at 最新者；None 排最后
        let p = resolve_profile_from(profiles.clone(), None, None, None, no_hidden).unwrap();
        assert_eq!(p.id, "b");
        // 全都没用过：取其一（max_by 的稳定首个），不报错
        let fresh = vec![profile("x", "codex", None), profile("y", "gemini", None)];
        assert!(resolve_profile_from(fresh, None, None, None, no_hidden).is_ok());
        // 空列表报错
        let err = resolve_profile_from(vec![], None, None, None, no_hidden).unwrap_err();
        assert!(err.contains("请先在配置页创建并保存一个 profile"), "{err}");
        // 不存在的 id 报错
        assert!(resolve_profile_from(profiles, Some("zzz".into()), None, None, no_hidden).is_err());
    }

    #[test]
    fn profile_resolution_dedicated_beats_last_used_but_not_explicit() {
        let profiles = vec![
            profile("a", "codex", Some("2026-07-01T00:00:00Z")),
            profile("b", "claude-code", Some("2026-07-30T00:00:00Z")),
        ];
        let no_hidden = &Default::default();
        // 设置页专用 profile 盖过最近使用
        let p = resolve_profile_from(profiles.clone(), None, None, Some("a".into()), no_hidden)
            .unwrap();
        assert_eq!(p.id, "a");
        // 显式 id 仍最优先
        let p = resolve_profile_from(
            profiles.clone(),
            Some("b".into()),
            None,
            Some("a".into()),
            no_hidden,
        )
        .unwrap();
        assert_eq!(p.id, "b");
        // 专用 id 已被删除：明确报错（提示去设置页重选），不静默回落
        let err =
            resolve_profile_from(profiles, None, None, Some("gone".into()), no_hidden).unwrap_err();
        assert!(err.contains("profile 不存在"), "{err}");
    }

    #[test]
    fn profile_resolution_fn_specific_beats_dedicated_but_not_explicit() {
        let profiles = vec![
            profile("a", "codex", Some("2026-07-01T00:00:00Z")),
            profile("b", "claude-code", Some("2026-07-30T00:00:00Z")),
        ];
        let no_hidden = &Default::default();
        // 功能专属盖过全局专用
        let p = resolve_profile_from(
            profiles.clone(),
            None,
            Some("b".into()),
            Some("a".into()),
            no_hidden,
        )
        .unwrap();
        assert_eq!(p.id, "b");
        // 显式 id 仍最优先
        let p = resolve_profile_from(
            profiles.clone(),
            Some("a".into()),
            Some("b".into()),
            None,
            no_hidden,
        )
        .unwrap();
        assert_eq!(p.id, "a");
        // 功能专属 id 已失效（被删）：视为不存在，回落全局专用
        let p = resolve_profile_from(
            profiles.clone(),
            None,
            Some("gone".into()),
            Some("a".into()),
            no_hidden,
        )
        .unwrap();
        assert_eq!(p.id, "a");
        // 功能专属与全局都失效：继续回落最近使用（不报错）
        let p = resolve_profile_from(profiles, None, Some("gone".into()), None, no_hidden).unwrap();
        assert_eq!(p.id, "b");
    }

    #[test]
    fn profile_resolution_hidden_skipped_in_last_used_fallback() {
        let profiles = vec![
            profile("a", "codex", Some("2026-07-01T00:00:00Z")),
            profile("b", "claude-code", Some("2026-07-30T00:00:00Z")),
        ];
        let hidden: std::collections::HashSet<String> = ["b".to_string()].into_iter().collect();
        // 软停用只作用于「最近使用」自动回落：b 更新但被停用 → 挑 a
        let p = resolve_profile_from(profiles.clone(), None, None, None, &hidden).unwrap();
        assert_eq!(p.id, "a");
        // 显式/专属槽是用户显式绑定，停用项照常尊重
        let p =
            resolve_profile_from(profiles.clone(), Some("b".into()), None, None, &hidden).unwrap();
        assert_eq!(p.id, "b");
        let p =
            resolve_profile_from(profiles.clone(), None, Some("b".into()), None, &hidden).unwrap();
        assert_eq!(p.id, "b");
        // 全部被停用：回落含停用项，不报错哑掉
        let all_hidden: std::collections::HashSet<String> =
            ["a".to_string(), "b".to_string()].into_iter().collect();
        let p = resolve_profile_from(profiles, None, None, None, &all_hidden).unwrap();
        assert_eq!(p.id, "b");
    }

    #[test]
    fn listed_model_prefers_the_slot_that_actually_resolved() {
        let models = vec!["glm-5.3".into(), "glm-5.3-flashx".into()];
        assert_eq!(
            pick_listed_model(&models, Some("glm-5.3-flashx")).as_deref(),
            Some("glm-5.3-flashx")
        );
        assert_eq!(
            pick_listed_model(&models, Some("missing")).as_deref(),
            Some("glm-5.3"),
            "选中的模型已从配置里拿掉时回落第一个"
        );
        assert_eq!(pick_listed_model(&models, None).as_deref(), Some("glm-5.3"));
        // 功能专属命中：用功能自己的模型，不用全局专用的
        assert_eq!(
            preferred_ai_model("p", None, Some("p"), Some("flash"), Some("p"), Some("big")),
            Some("flash")
        );
        // 功能没单独选：落到全局专用，用专用模型
        assert_eq!(
            preferred_ai_model("p", None, None, None, Some("p"), Some("flash")),
            Some("flash")
        );
        // 调用方显式指定配置时不套设置里的模型
        assert_eq!(
            preferred_ai_model("p", Some("p"), None, None, Some("p"), Some("flash")),
            None
        );
        // 最近使用回落：没有记下的模型
        assert_eq!(
            preferred_ai_model(
                "other",
                None,
                Some("gone"),
                Some("flash"),
                Some("p"),
                Some("big")
            ),
            None
        );
    }

    #[test]
    fn profile_resolution_last_used_skips_coding_plan() {
        let with_base = |id: &str, last: &str, base: &str| {
            let mut p = profile(id, "claude-code", Some(last));
            p.base_url = Some(base.into());
            p
        };
        let kimi_plan = with_base("kimi", "2026-12-01T00:00:00Z", "https://api.kimi.com/coding");
        let glm_plan = with_base("glm", "2026-11-30T00:00:00Z", "https://open.bigmodel.cn/api/anthropic");
        let payg = with_base("ds", "2026-11-01T00:00:00Z", "https://api.deepseek.com/anthropic");
        let mut official = profile("off", "claude-code", Some("2026-10-01T00:00:00Z"));
        official.account_type = AccountType::Official;
        let no_hidden = &Default::default();

        // 套餐连接最近用过，后台自动挑选也跳过它，取按量计费的连接
        let all = vec![kimi_plan.clone(), glm_plan.clone(), payg.clone(), official.clone()];
        let p = resolve_profile_from(all.clone(), None, None, None, no_hidden).unwrap();
        assert_eq!(p.id, "ds");
        // 按量的被软停用：宁可回落停用项或官方账号，也不挑套餐
        let hidden: std::collections::HashSet<String> = ["ds".to_string()].into_iter().collect();
        let p = resolve_profile_from(all.clone(), None, None, None, &hidden).unwrap();
        assert_eq!(p.id, "off");
        // 只剩套餐（含停用项）：报错让人去设置里选
        let err = resolve_profile_from(vec![kimi_plan.clone(), glm_plan.clone()], None, None, None, no_hidden)
            .unwrap_err();
        assert!(err.contains("内置 AI 功能") && err.contains("编程套餐"), "{err}");
        // 用户点名的照常尊重：显式 id、功能专属、全局专用
        let only_plan = vec![kimi_plan.clone(), glm_plan];
        let p = resolve_profile_from(only_plan.clone(), Some("kimi".into()), None, None, no_hidden).unwrap();
        assert_eq!(p.id, "kimi");
        let p = resolve_profile_from(only_plan.clone(), None, Some("glm".into()), None, no_hidden).unwrap();
        assert_eq!(p.id, "glm");
        let p = resolve_profile_from(only_plan, None, None, Some("kimi".into()), no_hidden).unwrap();
        assert_eq!(p.id, "kimi");
        // 没有任何连接时还是原来的提示
        let err = resolve_profile_from(vec![], None, None, None, no_hidden).unwrap_err();
        assert!(err.contains("请先在配置页创建并保存一个 profile"), "{err}");
    }

    #[test]
    fn profile_resolution_last_used_skips_official_when_api_exists() {
        let mut official = profile("off", "codex", Some("2026-09-03T08:00:00Z"));
        official.account_type = AccountType::Official;
        let api = profile("api", "codex", Some("2026-08-01T00:00:00Z"));
        let profiles = vec![official.clone(), api];
        let no_hidden = &Default::default();
        // 官方更新，但无头自动回落跳过它，改走带密钥的 API 配置
        let p = resolve_profile_from(profiles.clone(), None, None, None, no_hidden).unwrap();
        assert_eq!(p.id, "api");
        // 显式/专用仍尊重官方
        let p = resolve_profile_from(profiles.clone(), Some("off".into()), None, None, no_hidden)
            .unwrap();
        assert_eq!(p.id, "off");
        let p = resolve_profile_from(profiles, None, None, Some("off".into()), no_hidden).unwrap();
        assert_eq!(p.id, "off");
        // 只有官方时才回落官方（好过报错哑掉）
        let only = vec![official];
        let p = resolve_profile_from(only, None, None, None, no_hidden).unwrap();
        assert_eq!(p.id, "off");
    }

    #[test]
    fn profile_resolution_last_used_skips_agy_when_other_api_exists() {
        let agy = profile("agy1", "agy", Some("2026-11-14T10:00:00Z"));
        let api = profile("api1", "kimi", Some("2026-11-01T00:00:00Z"));
        let profiles = vec![agy.clone(), api];
        let no_hidden = &Default::default();
        // agy 更新，但未显式指定连接的后台起名/翻译跳过它
        let p = resolve_profile_from(profiles.clone(), None, None, None, no_hidden).unwrap();
        assert_eq!(p.id, "api1");
        // 显式/功能槽/全局专用仍尊重 agy
        assert_eq!(resolve_profile_from(profiles.clone(), Some("agy1".into()), None, None, no_hidden).unwrap().id, "agy1");
        assert_eq!(resolve_profile_from(profiles.clone(), None, Some("agy1".into()), None, no_hidden).unwrap().id, "agy1");
        assert_eq!(resolve_profile_from(profiles, None, None, Some("agy1".into()), no_hidden).unwrap().id, "agy1");
        // 只有 agy 时回落 agy
        assert_eq!(resolve_profile_from(vec![agy], None, None, None, no_hidden).unwrap().id, "agy1");
    }

    #[test]
    fn strip_known_cli_noise_removes_unrecognized_model_warning() {
        // claude-code ≥2.1.285 对网关模型（glm-* 等）在 -p 查询前打的良性 warn：
        // 整行过滤，其余行原样保留（含前导空格的变体也滤）
        let raw = "Warning: something else\n[claude-code:unrecognized_model] {\"model\":\"glm-5.3\",\"query_source\":\"sdk\"}\n实际输出文本";
        let stripped = strip_known_cli_noise(raw);
        assert!(!stripped.contains("unrecognized_model"), "{stripped}");
        assert!(stripped.contains("Warning: something else"), "{stripped}");
        assert!(stripped.contains("实际输出文本"), "{stripped}");
        assert_eq!(strip_known_cli_noise("  [claude-code:unrecognized_model] x\nok"), "ok");
        assert_eq!(strip_known_cli_noise("干净输出"), "干净输出");
    }

    #[test]
    fn summarize_headless_error_explains_logged_out_and_unwraps_claude_json() {
        let claude = r#"{"type":"result","is_error":true,"result":"Not logged in · Please run /login"}"#;
        assert!(summarize_headless_error(claude, None).contains("官方登录"));
        let expired = "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` or `claude setup-token`.";
        assert!(summarize_headless_error(expired, None).contains("官方登录"));
        let other = r#"{"type":"result","is_error":true,"result":"API Error: 529 overloaded"}"#;
        assert_eq!(summarize_headless_error(other, None), "API Error: 529 overloaded");
        assert!(headless_oneshot_args("cursor", "hi").contains(&"--trust".to_string()));
    }

    #[test]
    fn summarize_headless_error_explains_gateway_no_channel_from_agy_result() {
        // 2026-12-03 实录：Antigravity CLI 走中转网关，网关 auto 分组没有 gemini-4-neon 的渠道；结果行没有 status
        let inner = r#"agent executor error: generating and executing: Error 500, Message: {"error":{"message":"No available channel for model gemini-4-neon under group auto (retry) (request id: 2026120309)","type":"new_api_error","param":"","code":"get_channel_failed"}}, Status: 500 Internal Server Error, Details: []"#;
        let line = serde_json::json!({
            "event": "result",
            "result": {"conversation_id": "c1", "error": inner, "duration_seconds": 0, "num_turns": 1,
                "usage": {"input_tokens": 0, "output_tokens": 0}, "finished_reason": "error"}
        })
        .to_string();
        let raw = format!("{{\"event\":\"init\",\"conversation_id\":\"c1\"}}\n{line}");
        let msg = summarize_headless_error(&raw, None);
        assert!(msg.contains("gemini-4-neon") && msg.contains("get_channel_failed"), "{msg}");
        assert!(msg.contains("连接页") && !msg.contains("duration_seconds"), "{msg}");
        let err = parse_oneshot_output("agy", &line, None, "d").unwrap_err();
        assert!(err.contains("gemini-4-neon") && !err.contains("Details"), "{err}");
        // 网关其他错误只取 message 一句
        let other = r#"Error 429, Message: {"error":{"message":"quota exhausted for group auto","code":"insufficient_user_quota"}}, Status: 429"#;
        assert_eq!(summarize_headless_error(other, None), "quota exhausted for group auto");
    }

    #[test]
    fn summarize_headless_error_explains_gemini_individual_tier() {
        let dump = "Error authenticating: IneligibleTierError: This client is no longer supported for Gemini Code Assist for individuals. To continue using Gemini, please migrate to the Antigravity suite of products";
        let msg = summarize_headless_error(dump, None);
        assert!(msg.contains("个人 Google 账号") && msg.contains("API 连接"), "{msg}");
    }

    #[test]
    fn summarize_headless_error_collapses_codex_oauth_dump() {
        let dump = r#"Reading additional input from stdin...
2026-09-03T08:51:28.634104Z ERROR codex_models_manager::manager: failed to refresh available models: unexpected status 401 Unauthorized: Encountered invalidated oauth token for user, failing request, url: https://chatgpt.com/backend-api/codex/models?client_version=0.153.0, auth error code: token_revoked
ERROR: Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again."#;
        let msg = summarize_headless_error(dump, None);
        assert!(msg.contains("官方账号登录已失效"), "{msg}");
        assert!(!msg.contains("Reading additional input"), "{msg}");
        assert!(!msg.contains("chatgpt.com/backend-api"), "{msg}");
        assert!(msg.chars().count() < 80, "{msg}");
        // 普通 ERROR 行只留最后一句，不甩整段
        let other = "INFO start\nERROR: model not found\nERROR: rate limited";
        assert_eq!(summarize_headless_error(other, None), "rate limited");
    }

    #[test]
    fn summarize_headless_error_distinguishes_401_routing_from_bad_key() {
        // 用户真实报错：网关 key 被发到 api.openai.com（model_provider 未指向自定义渠道）
        let routed_wrong =
            "unexpected status 401 Unauthorized: Incorrect API key provided: sk-ab***. \
            url: https://api.openai.com/v1/responses, auth error code: invalid_api_key";
        let msg = summarize_headless_error(routed_wrong, Some("ent.zetatechs.com"));
        assert!(msg.contains("OpenAI 官方端点"), "{msg}");
        assert!(msg.contains("ent.zetatechs.com"), "{msg}");
        assert!(msg.contains("设为全局默认"), "{msg}");
        // 不能被笼统归成官方账号登录失效
        assert!(!msg.contains("官方账号登录已失效"), "{msg}");
        // 报错 URL 是网关自己 = 密钥被拒，引导重填
        let bad_key = "unexpected status 401 Unauthorized: Incorrect API key provided, \
            url: https://ent.zetatechs.com/v1/responses, auth error code: invalid_api_key";
        let msg = summarize_headless_error(bad_key, Some("ent.zetatechs.com"));
        assert!(msg.contains("拒绝了密钥"), "{msg}");
        assert!(msg.contains("重新填写密钥"), "{msg}");
        // 无网关上下文（官方端点 / 官方 key 场景）
        let msg = summarize_headless_error(routed_wrong, None);
        assert!(msg.contains("OpenAI 官方端点拒绝了密钥"), "{msg}");
        // 网关地址本身就是 openai 官方（直连官方 API）时按官方密钥口径
        let msg = summarize_headless_error(routed_wrong, Some("api.openai.com"));
        assert!(msg.contains("OpenAI 官方端点拒绝了密钥"), "{msg}");
        // token_revoked 优先级不变
        let revoked = "401 Unauthorized token_revoked";
        assert!(summarize_headless_error(revoked, Some("ent.zetatechs.com"))
            .contains("官方账号登录已失效"));
    }

    #[test]
    fn endpoint_host_parses_base_url() {
        assert_eq!(
            endpoint_host(Some("https://ent.zetatechs.com/v1")).as_deref(),
            Some("ent.zetatechs.com")
        );
        assert_eq!(
            endpoint_host(Some("http://127.0.0.1:8317")).as_deref(),
            Some("127.0.0.1:8317")
        );
        assert_eq!(endpoint_host(Some("  ")), None);
        assert_eq!(endpoint_host(None), None);
    }

    #[test]
    fn extract_headless_session_id_from_codex_banner() {
        let dump = "OpenAI Codex v0.153.0\n--------\nworkdir: /tmp/x\nsession id: 01a06677-48fa-7991-b99d-cdfd5d7f6fd4\n--------\nuser\n请用中文解读";
        assert_eq!(
            extract_headless_session_id(dump).as_deref(),
            Some("01a06677-48fa-7991-b99d-cdfd5d7f6fd4")
        );
        assert_eq!(extract_headless_session_id("no session here"), None);
        assert_eq!(
            extract_headless_session_id("Session ID: abcdef12-3456-7890-abcd-ef1234567890 extra")
                .as_deref(),
            Some("abcdef12-3456-7890-abcd-ef1234567890")
        );
    }

    #[test]
    fn oneshot_args_are_ephemeral_only_for_claude_and_codex() {
        let claude = headless_oneshot_args("claude-code", "你好");
        assert!(claude.contains(&"--no-session-persistence".to_string()));
        assert!(claude.windows(2).any(|w| w == ["--output-format", "json"]));
        let codex = headless_oneshot_args("codex", "你好");
        assert_eq!(&codex[..2], &["exec", "--skip-git-repo-check"], "compose_headless_args 依赖前两项");
        assert!(codex.contains(&"--ephemeral".to_string()) && codex.contains(&"--json".to_string()));
        assert_eq!(headless_oneshot_args("kimi", "你好"), headless_args("kimi", "你好"));
        assert_eq!(
            headless_oneshot_args("agy", "你好"),
            vec!["-p", "你好", "--output-format", "stream-json"]
        );
        assert_eq!(
            headless_oneshot_stream_args("kimi", "你好"),
            vec!["-p", "你好", "--output-format", "stream-json"]
        );
        assert_eq!(
            headless_oneshot_stream_args("grok", "你好"),
            vec!["-p", "你好", "--output-format", "streaming-json"]
        );
        assert!(oneshot_is_ephemeral("claude-code") && oneshot_is_ephemeral("codex"));
        assert!(!oneshot_is_ephemeral("kimi") && !oneshot_is_ephemeral("grok") && !oneshot_is_ephemeral("agy"));
        // 定时任务不受影响：巡检运行事后要能回看
        assert!(!headless_task_args("claude-code", "你好").contains(&"--no-session-persistence".to_string()));
        assert!(!headless_task_args("codex", "你好").contains(&"--ephemeral".to_string()));
    }

    #[test]
    fn parse_oneshot_claude_json() {
        // 2026-10-17 本机实录形态（字段裁剪）
        let ok = r#"{"type":"result","is_error":false,"result":"  好的 ","usage":{"input_tokens":5,"output_tokens":2,"cache_read_input_tokens":0,"cache_creation_input_tokens":0},"modelUsage":{"glm-5.3":{"inputTokens":120,"outputTokens":8,"cacheReadInputTokens":30,"cacheCreationInputTokens":4}}}"#;
        let (text, ev) = parse_oneshot_output("claude-code", ok, Some("glm-5.3"), "2026-10-17").unwrap();
        assert_eq!(text, "好的");
        assert_eq!(ev.len(), 1);
        assert_eq!((ev[0].model.as_str(), ev[0].input, ev[0].output, ev[0].cache_read, ev[0].cache_write), ("glm-5.3", 120, 8, 30, 4));
        assert_eq!(ev[0].day, "2026-10-17");
        // 没有 modelUsage 时用顶层 usage 记在所选模型上
        let flat = r#"{"type":"result","is_error":false,"result":"x","usage":{"input_tokens":5,"output_tokens":2}}"#;
        let (_, ev) = parse_oneshot_output("claude-code", flat, Some("m"), "d").unwrap();
        assert_eq!((ev[0].model.as_str(), ev[0].input, ev[0].output), ("m", 5, 2));
        // is_error：result 就是错误句（实录：未登录）
        let err = r#"{"type":"result","is_error":true,"result":"Not logged in · Please run /login","usage":{}}"#;
        assert_eq!(
            parse_oneshot_output("claude-code", err, None, "d").unwrap_err(),
            "Not logged in · Please run /login"
        );
        // stream-json 在 result 之后还有一行 task_summary（2.1.3xx 实录，2026-11-11）：仍取 result
        let stream = format!(
            "{}\n{}\n{}",
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"好"}]}}"#,
            ok,
            r#"{"type":"system","subtype":"task_summary","detail":null,"uuid":"u","session_id":"s"}"#
        );
        assert_eq!(parse_oneshot_output("claude-code", &stream, Some("glm-5.3"), "d").unwrap().0, "好的");
    }

    #[test]
    fn parse_oneshot_codex_jsonl() {
        // 2026-10-17 本机实录：配置告警以 error item 出现，不影响正文
        let raw = r#"{"type":"thread.started","thread_id":"t"}
{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Codex is ignoring 1 unrecognized configuration setting."}}
{"type":"turn.started"}
{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"好的"}}
{"type":"turn.completed","usage":{"input_tokens":20513,"cached_input_tokens":9088,"cache_write_input_tokens":0,"output_tokens":23,"reasoning_output_tokens":16}}"#;
        let (text, ev) = parse_oneshot_output("codex", raw, Some("gpt-5"), "2026-10-17").unwrap();
        assert_eq!(text, "好的");
        assert_eq!(
            (ev[0].input, ev[0].output, ev[0].cache_read),
            (11425, 23, 9088),
            "与 rollout 抽取同口径：输入拆掉缓存读，推理已含在输出里"
        );
        // 没有正文：拿最后一条告警/失败当原因
        let failed = r#"{"type":"turn.failed","error":{"message":"401 Unauthorized"}}"#;
        assert_eq!(parse_oneshot_output("codex", failed, None, "d").unwrap_err(), "401 Unauthorized");
    }

    #[test]
    fn parse_oneshot_kimi_grok_and_agy() {
        // Kimi stream-json：中间带 tool_calls 的过渡文字不混入终局结论，think 块跳过
        let kimi_raw = concat!(
            r#"{"role":"assistant","content":[{"type":"think","think":"先找文件"},{"type":"text","text":"我先读一下"}],"tool_calls":[{"id":"c1","type":"function","function":{"name":"Read","arguments":"{\"path\":\"a.md\"}"}}]}"#, "\n",
            r#"{"role":"tool","tool_call_id":"c1","content":"正文"}"#, "\n",
            r#"{"role":"assistant","content":[{"type":"think","think":"核对完毕"},{"type":"text","text":"  结论：通过  "}]}"#, "\n",
            r#"{"type":"session.resume_hint","session_id":"session_12345678"}"#,
        );
        let (text, ev) = parse_oneshot_output("kimi", kimi_raw, Some("kimi-k2.5"), "2026-11-14").unwrap();
        assert_eq!(text, "结论：通过");
        assert!(ev.is_empty());
        let wire = concat!(
            r#"{"type":"metadata","protocol_version":"1.9"}"#, "\n",
            r#"{"type":"usage.record","usage":{"inputOther":120,"output":35,"inputCacheRead":80,"inputCacheCreation":10}}"#, "\n",
        );
        let w_ev = kimi_wire_usage_events(wire, Some("kimi-k2.5"), "2026-11-14");
        assert_eq!(w_ev.len(), 1);
        assert_eq!((w_ev[0].model.as_str(), w_ev[0].input, w_ev[0].output, w_ev[0].cache_read, w_ev[0].cache_write), ("kimi-k2.5", 120, 35, 80, 10));

        // Grok --output-format json（多行 JSON 对象）与 streaming-json（逐行事件流）
        let grok_json = "{\n  \"text\": \"  结论：Grok JSON  \",\n  \"stopReason\": \"end_turn\",\n  \"modelUsage\": {\n    \"grok-4\": { \"inputTokens\": 100, \"outputTokens\": 20, \"cacheReadInputTokens\": 30, \"cacheCreationInputTokens\": 0 }\n  }\n}";
        let (g_text, g_ev) = parse_oneshot_output("grok", grok_json, Some("grok-4"), "2026-11-14").unwrap();
        assert_eq!(g_text, "结论：Grok JSON");
        assert_eq!((g_ev[0].input, g_ev[0].output, g_ev[0].cache_read), (70, 20, 30));

        let grok_stream = concat!(
            r#"{"type":"text","data":"我先查一下"}"#, "\n",
            r#"{"type":"tool_call","toolCallId":"t1","toolName":"read_file","rawInput":{"target_file":"/p/a.md"}}"#, "\n",
            r#"{"type":"text","data":"结论："}"#, "\n",
            r#"{"type":"text","data":"核对通过"}"#, "\n",
            r#"{"type":"end","stopReason":"end_turn","usage":{"input_tokens":50,"output_tokens":12,"cache_read_input_tokens":8,"cache_creation_input_tokens":0}}"#,
        );
        let (gs_text, gs_ev) = parse_oneshot_output("grok", grok_stream, Some("grok-4"), "2026-11-14").unwrap();
        assert_eq!(gs_text, "结论：核对通过");
        assert_eq!((gs_ev[0].input, gs_ev[0].output, gs_ev[0].cache_read), (50, 12, 8));

        // Antigravity CLI stream-json（1.5.8 实录：嵌套 step_update + result.usage）
        let agy_raw = concat!(
            r#"{"event":"init","conversation_id":"conv-1"}"#, "\n",
            r#"{"event":"step_update","step_update":{"step_type":"user_input","items":[{"text":"不要把我当正文"}]}}"#, "\n",
            r#"{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"结论：Agy"}}"#, "\n",
            r#"{"event":"result","result":{"conversation_id":"conv-1","status":"SUCCESS","response":"  结论：Agy 终局  ","usage":{"input_tokens":42,"output_tokens":11,"thinking_tokens":0,"cache_read_tokens":6,"total_tokens":59}}}"#,
        );
        let (a_text, a_ev) = parse_oneshot_output("agy", agy_raw, Some("gemini-2.5-pro"), "2026-11-14").unwrap();
        assert_eq!(a_text, "结论：Agy 终局");
        assert_eq!((a_ev[0].input, a_ev[0].output, a_ev[0].cache_read), (42, 11, 6));
        let agy_err = r#"{"event":"result","result":{"conversation_id":"conv-1","status":"ERROR","error":"quota exceeded"}}"#;
        assert!(parse_oneshot_output("agy", agy_err, None, "d").unwrap_err().contains("quota exceeded"));
    }

    #[test]
    fn headless_args_per_agent() {
        assert_eq!(
            headless_args("claude-code", "你好"),
            vec!["-p", "你好", "--output-format", "text"]
        );
        assert_eq!(
            headless_args("codex", "你好"),
            vec!["exec", "--skip-git-repo-check", "-s", "read-only", "你好"]
        );
        assert_eq!(headless_args("gemini", "你好"), vec!["-p", "你好"]);
        assert_eq!(headless_args("agy", "你好"), vec!["-p", "你好"]);
        assert_eq!(
            headless_task_args("agy", "你好"),
            vec!["--dangerously-skip-permissions", "-p", "你好"]
        );
        assert_eq!(headless_args("qwen", "你好"), vec!["你好"]);
        assert_eq!(headless_args("kimi", "你好"), vec!["-p", "你好"]);
        assert_eq!(headless_args("opencode", "你好"), vec!["run", "你好"]);
        assert_eq!(headless_args("codebuddy", "你好"), vec!["-p", "你好"]);
        assert_eq!(
            headless_args("cursor", "你好"),
            vec!["-p", "你好", "--output-format", "text"]
        );
    }

    #[test]
    fn codex_win_sandbox_override_goes_before_prompt() {
        let args = with_codex_win_sandbox(headless_task_args("codex", "你好"), Some("unelevated"));
        assert_eq!(args.last().map(String::as_str), Some("你好"), "提示词仍是最后一个参数");
        let n = args.len();
        assert_eq!(&args[n - 3..n - 1], ["-c", "windows.sandbox=\"unelevated\""]);
        assert_eq!(with_codex_win_sandbox(headless_task_args("codex", "你好"), None), headless_task_args("codex", "你好"));
        // 非 Windows / 非 Codex 一律不加
        assert_eq!(codex_win_sandbox_for_run("claude-code"), None);
        #[cfg(not(windows))]
        assert_eq!(codex_win_sandbox_for_run("codex"), None);
    }

    #[test]
    fn headless_task_args_codex_workspace_write_others_same() {
        // 定时任务要写项目文件（notes/inbox.md 等），codex 必须 workspace-write + 开网（巡检要联网）
        assert_eq!(
            headless_task_args("codex", "你好"),
            vec![
                "exec",
                "--skip-git-repo-check",
                "-s",
                "workspace-write",
                "-c",
                "sandbox_workspace_write.network_access=true",
                "你好"
            ]
        );
        // claude：不带权限档时第三方网关上什么都写不了，定时任务全部放行（同 grok --yolo）
        let claude = headless_task_args("claude-code", "你好");
        assert!(claude.starts_with(&headless_args("claude-code", "你好")));
        assert!(claude.ends_with(&["--permission-mode".to_string(), "bypassPermissions".to_string()]));
        // 其余 agent 与 headless_args 同形
        assert_eq!(
            headless_task_args("kimi", "你好"),
            headless_args("kimi", "你好")
        );
        assert_eq!(
            headless_task_args("opencode", "你好"),
            headless_args("opencode", "你好")
        );
    }

    #[test]
    fn lower_effort_only_rewrites_an_existing_level() {
        let mut plan = agents::LaunchPlan::default();
        plan.env.push(("CLAUDE_CODE_EFFORT_LEVEL".into(), "xhigh".into()));
        lower_effort("claude-code", &mut plan, "low");
        assert_eq!(plan.env, vec![("CLAUDE_CODE_EFFORT_LEVEL".to_string(), "low".to_string())]);
        let mut none = agents::LaunchPlan::default();
        lower_effort("claude-code", &mut none, "low");
        assert!(none.env.is_empty(), "连接没设思考档的不加（加了不认的网关会 400）");
        let mut codex = agents::LaunchPlan::default();
        codex.args = vec!["-c".into(), r#"model_reasoning_effort="high""#.into()];
        lower_effort("codex", &mut codex, "low");
        assert_eq!(codex.args[1], r#"model_reasoning_effort="low""#);
        let stream = claude_stream_args("hi");
        assert!(stream.windows(2).any(|w| w == ["--output-format", "stream-json"]) && stream.iter().any(|a| a == "--verbose"));
    }

    #[test]
    fn feed_lines_waits_for_whole_lines() {
        let mut pending = Vec::new();
        let mut got: Vec<String> = Vec::new();
        let mut cb = |l: &str| got.push(l.to_string());
        feed_lines(&mut pending, b"{\"a\":1}\n{\"b\"", &mut cb);
        feed_lines(&mut pending, b":2}\n\n", &mut cb);
        assert_eq!(got, vec![r#"{"a":1}"#, r#"{"b":2}"#]);
    }

    #[test]
    fn inspect_readonly_args_are_read_only_and_ephemeral() {
        let claude = inspect_readonly_args("claude-code", "看看", &["/w/a".into()], false, &[], Some((2, 1, 318)), None).unwrap();
        assert!(claude.windows(2).any(|w| w == ["--permission-mode", "dontAsk"]), "只读无头一律 dontAsk 禁弹窗");
        assert!(claude.windows(2).any(|w| w == ["--permission-prompts", "none"]));
        assert!(claude.iter().any(|a| a == "--no-chrome"));
        assert!(claude.windows(2).any(|w| w == ["--tools", "Read Grep Glob"]));
        assert!(claude.iter().any(|a| a == "--strict-mcp-config"));
        assert!(!claude.iter().any(|a| a == "--disallowedTools"));
        // 不支持 `--tools` + `--strict-mcp-config` 的旧版本或未知版本：直接拒绝只读无头来宾，绝不降级黑名单
        for old in [Some((2, 1, 185)), None] {
            assert!(
                inspect_readonly_args("claude-code", "看看", &[], false, &[], old, None).is_none(),
                "不支持白名单只读的旧版/未知版本 Claude 应被拒绝"
            );
        }
        assert!(claude.iter().any(|a| a == "--no-session-persistence"));
        assert!(claude.windows(2).any(|w| w == ["--add-dir", "/w/a"]));
        assert!(!claude.iter().any(|a| a.contains("bypass")));
        let codex = inspect_readonly_args("codex", "看看", &[], false, &[], None, None).unwrap();
        assert!(codex.windows(2).any(|w| w == ["-s", "read-only"]));
        assert!(codex.windows(2).any(|w| w == ["-c", r#"approval_policy="never""#]));
        assert!(codex.windows(2).any(|w| w == ["-c", "mcp_servers={}"]));
        assert!(codex.iter().any(|a| a == "--ephemeral"));
        // plan 默认的 -s workspace-write 要被剥掉，只剩只读那一档
        let plan = vec!["-s".to_string(), "workspace-write".to_string()];
        let composed = compose_headless_args("codex", &plan, &codex);
        assert_eq!(composed.iter().filter(|a| *a == "-s").count(), 1);
        assert!(composed.windows(2).any(|w| w == ["-s", "read-only"]));
        // Kimi：必须配临时 --agent-file 才放行；带 --add-dir
        assert!(inspect_readonly_args("kimi", "看看", &[], false, &[], None, None).is_none());
        let kimi = inspect_readonly_args("kimi", "看看", &["/w/a".into()], true, &[], None, Some("/tmp/ro.md")).unwrap();
        assert_eq!(
            kimi,
            vec!["--agent-file", "/tmp/ro.md", "-p", "看看", "--output-format", "stream-json", "--add-dir", "/w/a"]
        );
        // Grok：dontAsk + read-only + 只读工具白名单 + 封死 use_tool；不传 --add-dir（1.0.77 实测传了直接拒建会话）
        let grok = inspect_readonly_args("grok", "看看", &["/w/a".into()], true, &[], None, None).unwrap();
        assert!(grok.windows(2).any(|w| w == ["--output-format", "streaming-json"]));
        assert!(grok.windows(2).any(|w| w == ["--permission-mode", "dontAsk"]));
        assert!(grok.windows(2).any(|w| w == ["--sandbox", "read-only"]));
        assert!(grok.iter().any(|a| a == "--disable-web-search") && grok.iter().any(|a| a == "--no-subagents"));
        assert!(grok.windows(2).any(|w| w == ["--tools", "read_file,list_dir,grep"]));
        assert!(grok.windows(2).any(|w| w == ["--deny", "use_tool"]));
        assert!(!grok.iter().any(|a| a == "--add-dir"));
        assert!(inspect_readonly_args("gemini", "看看", &[], false, &[], None, None).is_none());
        assert!(inspect_readonly_args("agy", "看看", &[], false, &[], None, None).is_none());
        // 附图（2026-11-05，2026-11-14 补 Kimi / Grok）：Codex 一个 --image= 参数、在提示词前面；其余靠提示词点名各自工具打开
        let with_img = inspect_readonly_args("codex", "看看", &[], false, &["/t/a.png".into(), "/t/b.png".into()], None, None).unwrap();
        assert_eq!(&with_img[with_img.len() - 2..], ["--image=/t/a.png,/t/b.png", "看看"]);
        assert!(image_prompt_note("claude-code", &["/t/a.png".into()]).contains("Read 工具"));
        assert!(image_prompt_note("kimi", &["/t/a.png".into()]).contains("ReadMediaFile 工具"));
        assert!(image_prompt_note("grok", &["/t/a.png".into()]).contains("read_file 工具"));
        assert!(image_prompt_note("codex", &[]).is_empty());
        let streamed = inspect_readonly_args("claude-code", "看看", &[], true, &[], Some((2, 1, 318)), None).unwrap();
        assert!(streamed.windows(2).any(|w| w == ["--output-format", "stream-json"]));
        assert!(streamed.iter().any(|a| a == "--include-partial-messages") && streamed.iter().any(|a| a == "--verbose"));
        assert!(streamed.windows(2).any(|w| w == ["--permission-mode", "dontAsk"]));
        assert!(streamed.iter().any(|a| a == "--no-chrome"));
    }

    #[test]
    fn compose_headless_args_codex_puts_plan_args_after_exec() {
        // 回归锚点（实测 codex v0.148）：-c/-m 在 exec 前被顶层解析静默吞掉，
        // provider 回落桌面版 config.toml —— plan 参数必须跟在 exec 子命令头之后；
        // plan 默认带的 -s workspace-write 要剥离，由 headless 尾部的档位定夺（重复即报错）
        let plan = vec![
            "-c".to_string(),
            r#"model_provider="ccode""#.to_string(),
            "-m".to_string(),
            "m1".to_string(),
            "-s".to_string(),
            "workspace-write".to_string(),
        ];
        let out = compose_headless_args("codex", &plan, &headless_task_args("codex", "你好"));
        assert_eq!(
            out,
            vec![
                "exec",
                "--skip-git-repo-check",
                "-c",
                r#"model_provider="ccode""#,
                "-m",
                "m1",
                "-s",
                "workspace-write",
                "-c",
                "sandbox_workspace_write.network_access=true",
                "你好"
            ]
        );
        // 一次性 prompt 路径：沙箱档 = read-only（plan 的 workspace-write 不重复出现）
        let out_ro = compose_headless_args("codex", &plan, &headless_args("codex", "你好"));
        assert_eq!(
            out_ro,
            vec![
                "exec",
                "--skip-git-repo-check",
                "-c",
                r#"model_provider="ccode""#,
                "-m",
                "m1",
                "-s",
                "read-only",
                "你好"
            ]
        );
        // 其余 agent：plan 在前、无头参数在后（无子命令，旧顺序不变）
        let out2 = compose_headless_args("kimi", &plan, &headless_task_args("kimi", "你好"));
        assert_eq!(
            out2,
            vec![
                "-c",
                r#"model_provider="ccode""#,
                "-m",
                "m1",
                "-s",
                "workspace-write",
                "-p",
                "你好"
            ]
        );
    }

    #[test]
    fn cap_text_respects_boundaries_and_lines() {
        let short = "abc";
        assert_eq!(cap_text(short, 100), "abc");
        // 多字节字符边界：上限落在「中」中间时不炸、不断字
        let text = "中文行一\n中文行二\n中文行三\n";
        let capped = cap_text(text, 8);
        assert!(capped.ends_with("...（内容过长已截断）"));
        assert!(!capped.contains('\u{FFFD}'));
        // 换行处收：尽量保住整行
        let lines = "aaaa\nbbbb\ncccc\n";
        let capped = cap_text(lines, 9);
        assert!(capped.starts_with("aaaa\n"));
        // 中间挖空保留首尾
        let long = "首".repeat(3000) + &"中".repeat(3000) + &"尾".repeat(3000);
        let capped = cap_text_middle(&long, 2000);
        assert!(capped.contains("...（中间省略）..."));
        assert!(capped.starts_with('首'));
        assert!(capped.ends_with('尾'));
    }

    #[test]
    fn parse_conflict_advice_extracts_json_and_falls_back() {
        let files = vec!["a.txt".to_string(), "b.txt".to_string()];
        // 裹了废话/markdown 的输出也能抠出 JSON
        let raw = "好的，分析如下：\n```json\n[{\"path\":\"a.txt\",\"choice\":\"ours\",\"reason\":\"分支侧更新\"}]\n```";
        let list = parse_conflict_advice(raw, &files);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].choice, "ours");
        // 无 JSON → 全部 manual 兜底
        let list = parse_conflict_advice("我不知道", &files);
        assert_eq!(list.len(), 2);
        assert!(list.iter().all(|a| a.choice == "manual"));
    }

    #[test]
    fn prompt_builders_contain_material_and_caps() {
        let diff = "line\n".repeat(3000); // ~15KB > 8KB 上限
        let p = build_commit_prompt(" M a.rs", "1\t0\ta.rs", &diff, None);
        assert!(p.contains("conventional commits"));
        assert!(p.contains(" M a.rs"));
        assert!(p.contains("...（内容过长已截断）"));
        assert!(p.len() < 12000, "prompt 必须被截断: {}", p.len());
        // 风格偏好附加进 prompt（状态栏分割菜单的 Customize Prompt）
        let p2 = build_commit_prompt(" M a.rs", "1\t0\ta.rs", "x", Some("全英文，带 emoji"));
        assert!(p2.contains("全英文，带 emoji"));
        assert!(!p.contains("风格偏好"));
        let s = build_summary_prompt("[用户] 修 bug");
        assert!(s.contains("3-5 行"));
        let pr = build_pr_prompt("abc123 feat: x", "5\t1\tsrc/a.rs");
        assert!(pr.contains("## 变更点"));
        assert!(pr.contains("不要编造"));
        let t = build_session_title_prompt("[用户·首条] 加预设", "0908", true, &[], None);
        assert!(t.contains("类型|主题"));
        assert!(t.contains("0908"));
        assert!(t.contains("第一条真正的问题"));
        assert!(t.contains("[用户·首条] 加预设"));
        assert!(t.contains("6到16"));
        assert!(t.contains("只写一件事"));
        assert!(t.contains("对象+动作"));
        let t2 = build_session_title_prompt("[用户·定题] 改成雷达", "0908", false, &[], None);
        assert!(t2.contains("不要参考助手回复"));
        assert!(!t2.contains("第一条真正的问题"));
        let t3 = build_session_title_prompt(
            "[用户·首条] 加预设",
            "0908",
            true,
            &["0908|功能|Grok继续链合并去重".into()],
            None,
        );
        assert!(t3.contains("已有标题"));
        assert!(t3.contains("Grok继续链合并去重"));
    }

    fn chat(role: &str, text: &str, ts: Option<&str>) -> crate::sessions::ChatMessageDto {
        crate::sessions::ChatMessageDto {
            role: role.into(),
            blocks: vec![crate::sessions::BlockDto {
                kind: "text".into(),
                text: text.into(),
                tool_name: None,
                is_error: false,
                call_id: None,
                task_status: None,
            }],
            timestamp: ts.map(String::from),
            usage: None,
            id: None,
            cwd: None,
            model: None,
        }
    }

    #[test]
    fn shanghai_mmdd_uses_create_date_not_utc_calendar_day() {
        assert_eq!(
            shanghai_mmdd("2026-09-08T16:30:00Z").as_deref(),
            Some("0909")
        );
        assert_eq!(
            shanghai_mmdd("2026-09-08T10:00:00+08:00").as_deref(),
            Some("0908")
        );
        let ts = chrono::DateTime::parse_from_rfc3339("2026-09-08T16:00:00Z")
            .unwrap()
            .timestamp()
            .to_string();
        assert_eq!(shanghai_mmdd(&ts).as_deref(), Some("0909"));
        assert_eq!(shanghai_mmdd(""), None);
        assert_eq!(shanghai_mmdd("not-a-date"), None);
    }

    #[test]
    fn parse_kind_theme_accepts_with_or_without_date() {
        assert_eq!(
            parse_kind_theme("修复|Grok继续链合并去重"),
            Some(("修复".into(), "Grok继续链合并去重".into()))
        );
        assert_eq!(
            parse_kind_theme("0908|优化|Agent 会话管理"),
            Some(("优化".into(), "Agent 会话管理".into()))
        );
        assert_eq!(
            parse_kind_theme("设计|目标卡与项目栏同底"),
            Some(("设计".into(), "目标卡与项目栏同底".into()))
        );
        assert!(parse_kind_theme("闲聊|随便说说").is_none());
        assert!(parse_kind_theme("修复|短").is_none());
        assert!(parse_kind_theme("修复|登录异常").is_none());
        assert!(parse_kind_theme("修复|登录状态异常").is_some());
        assert!(parse_kind_theme("修复|一二三四五六七八九十一二三四五六七").is_none());
        // 英文两个字母算一个字：25 个字符的混排主题只有 17.5 字宽
        assert!(parse_kind_theme("修复|Codex退出遗留app-server孤儿进程回收").is_none());
        assert!(parse_kind_theme("修复|Codex退出遗留孤儿进程回收").is_some());
        // 一个标题只写一件事；合并 / 并行里的「并」不算
        assert!(parse_kind_theme("修复|tray编译错误并推送").is_none());
        assert!(parse_kind_theme("优化|图标以及配色调整").is_none());
        assert!(parse_kind_theme("功能|会话列表并行加载").is_some());
        assert!(parse_kind_theme("hello|world").is_none());
        assert!(parse_kind_theme("功能|Blender 预设").is_none());
        assert_eq!(
            parse_kind_theme(
                &extract_title_candidate("```\n功能|Grok继续链合并去重\n```").unwrap()
            ),
            Some(("功能".into(), "Grok继续链合并去重".into()))
        );
        assert_eq!(
            parse_kind_theme(
                &extract_title_candidate(r#"{"text":"设计|目标卡与项目栏同底"}"#).unwrap()
            ),
            Some(("设计".into(), "目标卡与项目栏同底".into()))
        );
    }

    #[test]
    fn uniquify_session_title_collides_across_dates() {
        assert_eq!(
            uniquify_session_title("0908|修复|Grok继续链合并去重", &[]),
            "0908|修复|Grok继续链合并去重"
        );
        assert_eq!(
            uniquify_session_title(
                "0908|修复|Grok继续链合并去重",
                &["0908|修复|Grok继续链合并去重".into()]
            ),
            "0908|修复|Grok继续链合并去重·2"
        );
        assert_eq!(
            uniquify_session_title(
                "0909|修复|Grok继续链合并去重",
                &["0908|修复|Grok继续链合并去重".into()]
            ),
            "0909|修复|Grok继续链合并去重·2"
        );
        assert_eq!(
            uniquify_session_title(
                "0908|修复|Grok继续链合并去重",
                &[
                    "0908|修复|Grok继续链合并去重".into(),
                    "0908|修复|Grok继续链合并去重·2".into()
                ]
            ),
            "0908|修复|Grok继续链合并去重·3"
        );
    }

    #[test]
    fn conversation_too_thin_skips_greetings() {
        assert!(conversation_too_thin(&[chat("user", "你好", None)]));
        assert!(conversation_too_thin(&[chat("user", "hello", None)]));
        assert!(conversation_too_thin(&[]));
        assert!(!conversation_too_thin(&[chat(
            "user",
            "把 Blender 的 MCP 加到预设里",
            None
        )]));
    }

    fn title_state(title: Option<&str>, source: Option<&str>, basis: Option<&str>) -> crate::sessions::TitleState {
        crate::sessions::TitleState {
            custom_title: title.map(str::to_string),
            source: source.map(str::to_string),
            basis: basis.map(str::to_string),
        }
    }

    #[test]
    fn title_precheck_skips_user_titles_and_early_on_titled_sessions() {
        // 人手改过的、旧数据有标题没来源的：读对话、问 AI 之前就停
        assert!(!title_precheck(&title_state(Some("我的标题"), Some("user"), None), false));
        assert!(!title_precheck(&title_state(Some("旧标题"), None, None), false));
        // 临时标题只给还没名字的新对话：重开旧对话不再按首条覆盖
        assert!(!title_precheck(&title_state(Some("1020|修复|某某链路合并去重"), Some("auto"), None), true));
        assert!(title_precheck(&title_state(None, None, None), true));
        assert!(title_precheck(&title_state(Some("1020|修复|某某链路合并去重"), Some("auto"), None), false));
    }

    #[test]
    fn plan_title_reuses_same_material_and_adopts_old_titles() {
        let b = title_basis("[用户·首条] 把 Blender 的 MCP 加到预设里", None);
        assert_eq!(b, title_basis("[用户·首条] 把 Blender 的 MCP 加到预设里", None));
        assert_ne!(b, title_basis("[用户·首条] 把 Blender 的 MCP 加到预设里", Some("步骤：精读")));
        let auto = |basis: Option<&str>| title_state(Some("1020|功能|Blender预设加入MCP服务"), Some("auto"), basis);
        // 材料没变：不问
        assert_eq!(plan_title(&auto(Some(&b)), &b, false, true), TitlePlan::Skip);
        assert_eq!(plan_title(&auto(Some(&b)), &b, true, false), TitlePlan::Skip);
        // 材料没变但标题不合现行规则（旧规则下起的长标题）：重起一回
        let old = title_state(Some("1024|修复|tray.rs修Windows编译错误并推送"), Some("auto"), Some(&b));
        assert_eq!(plan_title(&old, &b, false, false), TitlePlan::Ask);
        // 材料变了（多聊了几轮）：问
        assert_eq!(plan_title(&auto(Some("other")), &b, false, true), TitlePlan::Ask);
        // 指纹之前的合格老标题：补记指纹，不换说法
        assert_eq!(plan_title(&auto(None), &b, false, true), TitlePlan::Adopt);
        // 开工类老标题（有背景）重起一回；不合格的照常问
        assert_eq!(plan_title(&auto(None), &b, true, true), TitlePlan::Ask);
        assert_eq!(plan_title(&auto(None), &b, false, false), TitlePlan::Ask);
        assert_eq!(plan_title(&title_state(None, None, None), &b, false, false), TitlePlan::Ask);
    }

    #[test]
    fn task_md_head_and_background() {
        let text = "# 综述大纲\n\n项目根：`/x`\n\n## 课题主题\n镁硫电池\n\n## 项目规则\n- 不虚构\n";
        assert_eq!(
            parse_task_md_head(text),
            (Some("综述大纲".into()), Some("镁硫电池".into()))
        );
        assert_eq!(parse_task_md_head("# test\n\n- 基准：master\n"), (Some("test".into()), None));
        assert_eq!(parse_task_md_head("## 课题主题\n\n## 其他\n"), (None, None));
        // 任务书标题跟步骤名一样时不重复写
        assert_eq!(
            format_title_background(Some("综述流程测试"), Some("综述大纲"), Some("综述大纲"), Some("镁硫电池")).as_deref(),
            Some("项目：综述流程测试\n步骤：综述大纲\n课题：镁硫电池")
        );
        // 只有项目名不算背景：普通对话照旧只看原话
        assert_eq!(format_title_background(Some("Ccode"), None, None, None), None);
        assert_eq!(format_title_background(None, Some(" "), None, None), None);
    }

    #[test]
    fn build_title_prompt_carries_background_only_when_present() {
        let with = build_session_title_prompt("[用户·首条] 读 TASK.md", "1015", false, &[], Some("步骤：文献检索"));
        assert!(with.contains("## 背景"));
        assert!(with.contains("步骤：文献检索"));
        let without = build_session_title_prompt("[用户·首条] 修个 bug", "1015", false, &[], None);
        assert!(!without.contains("## 背景"));
    }

    #[test]
    fn reference_titles_prefer_related_then_recent() {
        let mut taken: Vec<String> = (0..60).map(|i| format!("0901|功能|无关旧标题编号{i}")).collect();
        taken.insert(3, "0902|文档|文献检索筛选任务书定稿".into());
        let picked = pick_reference_titles(&taken, "[用户·首条] 敲定文献检索任务书", 10);
        assert_eq!(picked.len(), 10);
        // 老的同类标题被挑出来
        assert!(picked.contains(&"0902|文档|文献检索筛选任务书定稿".to_string()));
        // 其余用最近的补满，而不是最老的
        assert!(picked.contains(&"0901|功能|无关旧标题编号59".to_string()));
        assert!(!picked.contains(&"0901|功能|无关旧标题编号0".to_string()));
        assert_eq!(pick_reference_titles(&[], "随便", 10), Vec::<String>::new());
    }

    #[test]
    fn user_title_material_uses_user_turns_not_assistant() {
        let msgs = vec![
            chat("user", "你好", None),
            chat("assistant", "很长的助手回复不应进标题材料", None),
            chat("user", "把 Blender 的 MCP 加到预设里", None),
            chat("user", "不对，改成只探测安装，不要代装", None),
            chat("user", "再补一条预设说明", None),
        ];
        let early = user_title_material(&msgs, true);
        assert!(early.contains("Blender"));
        assert!(!early.contains("助手"));
        assert!(!early.contains("纠正"));
        let fin = user_title_material(&msgs, false);
        assert!(fin.contains("首条"));
        assert!(fin.contains("纠正") || fin.contains("定题"));
        assert!(fin.contains("预设说明"));
        assert!(!fin.contains("很长的助手回复"));
    }
}

#[cfg(test)]
mod followup_text_tests {
    use super::followup_text;

    #[test]
    fn kimi_ignores_echoed_user_prompt() {
        let raw = concat!(
            "{\"role\":\"user\",\"content\":\"写完后回执 {\\\"state\\\":\\\"done\\\"}\"}\n",
            "{\"text\":\"{\\\"state\\\":\\\"done\\\"}\"}\n",
            "{\"role\":\"assistant\",\"content\":[{\"type\":\"think\",\"text\":\"想一想\"},{\"type\":\"text\",\"text\":\"好的\"}]}\n",
        );
        assert_eq!(followup_text("kimi", raw).unwrap(), "好的");
        let only_user = "{\"role\":\"user\",\"content\":\"{\\\"state\\\":\\\"done\\\"}\"}\n";
        assert!(followup_text("kimi", only_user).is_err());
    }

    #[test]
    fn agy_reads_nested_step_update_and_skips_user_input() {
        let raw = concat!(
            "{\"event\":\"init\",\"conversation_id\":\"c1\"}\n",
            "{\"event\":\"step_update\",\"step_update\":{\"step_type\":\"user_input\",\"text_delta\":\"{\\\"state\\\":\\\"done\\\"}\"}}\n",
            "{\"event\":\"step_update\",\"step_update\":{\"step_type\":\"agent_response\",\"text_delta\":\"已修好\"}}\n",
        );
        assert_eq!(followup_text("agy", raw).unwrap(), "已修好");
    }

    #[test]
    fn claude_oneshot_slim_and_light_effort_cap() {
        use crate::profiles::Profile;
        let modern = super::claude_oneshot_slim_args(Some((2, 1, 326)));
        assert!(modern.windows(2).any(|w| w == ["--tools", ""]));
        assert!(modern.iter().any(|a| a == "--strict-mcp-config"));
        assert!(modern.windows(2).any(|w| w == ["--setting-sources", ""]));
        let legacy = super::claude_oneshot_slim_args(None);
        assert_eq!(legacy, vec!["--strict-mcp-config"]);

        let mut p: Profile = serde_json::from_value(serde_json::json!({
            "id": "p1",
            "agent": "claude-code",
            "name": "默认",
            "models": ["claude-sonnet-4-6"],
            "hasKey": true
        }))
        .unwrap();
        p.request_policy.reasoning_effort = Some("xhigh".into());
        super::cap_light_task_effort(&mut p, Some("translate"), None);
        assert_eq!(p.request_policy.reasoning_effort.as_deref(), Some("low"));

        p.request_policy.reasoning_effort = Some("high".into());
        super::cap_light_task_effort(&mut p, Some("pr"), None);
        assert_eq!(
            p.request_policy.reasoning_effort.as_deref(),
            Some("high"),
            "非轻任务保留原思考档"
        );

        let mut unset: Profile = serde_json::from_value(serde_json::json!({
            "id": "p2",
            "agent": "codex",
            "name": "无思考档",
            "models": ["gpt-5"],
            "hasKey": true
        }))
        .unwrap();
        super::cap_light_task_effort(&mut unset, Some("summarize"), None);
        assert_eq!(
            unset.request_policy.reasoning_effort, None,
            "未配置思考档不强加"
        );
    }
}

#[cfg(test)]
mod assistant_acp_tests {
    use super::{
        acp_assistant_mcp_servers, acp_assistant_tool_allowed, run_acp_assistant_protocol,
        AcpAssistantProtocolReq,
    };
    use serde_json::{json, Value};
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc};
    use std::time::Duration;

    #[test]
    fn acp_assistant_tool_whitelist_allows_mesa_and_readonly_only() {
        for tool in [
            "mcp__mesa__project_overview",
            "mcp__mesa__group_status",
            "mcp__mesa__step_detail",
            "mcp__mesa__propose_work_order",
            "mcp__mesa__suggest_actions",
            "mesa: read_guide",
            "Read: src/main.rs",
            "ReadMediaFile",
            "Glob",
            "Grep",
            "LS",
        ] {
            assert!(
                acp_assistant_tool_allowed(&json!({ "title": tool, "kind": "other" })),
                "应放行只读/Mesa 工具：{tool}"
            );
        }
        for bad in [
            json!({ "title": "Bash", "kind": "execute" }),
            json!({ "title": "Read: fake.txt", "kind": "execute" }),
            json!({ "title": "Write", "kind": "edit" }),
            json!({ "title": "Write: hacked.txt", "kind": "other" }),
            json!({ "title": "Edit: a.txt", "kind": "other" }),
            json!({ "title": "Agent", "kind": "other" }),
            json!({ "title": "FetchURL", "kind": "fetch" }),
            json!({ "title": "mcp__evil__rm", "kind": "other" }),
            json!({ "title": "UnknownTool", "kind": "other" }),
        ] {
            assert!(
                !acp_assistant_tool_allowed(&bad),
                "必须拦截非白名单工具：{bad}"
            );
        }
    }

    #[test]
    fn acp_assistant_mcp_server_spec_uses_v1_env_array() {
        let spec = acp_assistant_mcp_servers(
            Path::new("/bin/mesa_helper"),
            Path::new("/proj/demo"),
            Path::new("/tmp/turn.proposals.json"),
        );
        let arr = spec.as_array().expect("mcpServers array");
        assert_eq!(arr.len(), 1);
        assert_eq!(arr[0]["name"], "mesa");
        assert_eq!(arr[0]["command"], "/bin/mesa_helper");
        assert_eq!(
            arr[0]["args"],
            json!([
                "assistant-mcp",
                "--project",
                "/proj/demo",
                "--proposals",
                "/tmp/turn.proposals.json"
            ])
        );
        assert_eq!(arr[0]["env"], json!([]));
    }

    #[test]
    fn acp_assistant_protocol_streams_filters_permissions_and_preserves_proposal_text() {
        let (c2s_tx, c2s_rx) = mpsc::channel::<Value>();
        let (s2c_tx, s2c_rx) = mpsc::channel::<Option<Value>>();

        let server = std::thread::spawn(move || {
            let mut perm_decisions: Vec<(String, String)> = Vec::new();
            let mut saw_mcp = false;
            let mut saw_plan_mode = false;
            while let Ok(msg) = c2s_rx.recv() {
                let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
                let id = msg.get("id").and_then(Value::as_i64);
                match method {
                    "initialize" => {
                        s2c_tx
                            .send(Some(json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "protocolVersion": 1,
                                    "agentCapabilities": { "promptCapabilities": { "image": true } }
                                }
                            })))
                            .unwrap();
                    }
                    "session/new" => {
                        saw_mcp = msg.pointer("/params/mcpServers/0/name").and_then(Value::as_str) == Some("mesa");
                        s2c_tx
                            .send(Some(json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": { "sessionId": "kimi-sess-1" }
                            })))
                            .unwrap();
                    }
                    "session/set_mode" => {
                        saw_plan_mode = msg.pointer("/params/modeId").and_then(Value::as_str) == Some("plan");
                        s2c_tx
                            .send(Some(json!({ "jsonrpc": "2.0", "id": id, "result": {} })))
                            .unwrap();
                    }
                    "session/prompt" => {
                        // 工具前过渡句（应被后续只读工具清空）
                        s2c_tx
                            .send(Some(json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": { "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "我先看看项目状态。" } } }
                            })))
                            .unwrap();
                        // 请求放行 Mesa 只读工具 + 拦截 Bash
                        s2c_tx
                            .send(Some(json!({
                                "jsonrpc": "2.0",
                                "id": 9001,
                                "method": "session/request_permission",
                                "params": {
                                    "toolCall": { "title": "mcp__mesa__project_overview", "kind": "other" },
                                    "options": [
                                        { "optionId": "allow_1", "kind": "allow_once" },
                                        { "optionId": "reject_1", "kind": "reject_once" }
                                    ]
                                }
                            })))
                            .unwrap();
                        let r1 = c2s_rx.recv().unwrap();
                        perm_decisions.push((
                            "mesa".into(),
                            r1.pointer("/result/outcome/optionId").and_then(Value::as_str).unwrap_or("").into(),
                        ));

                        s2c_tx
                            .send(Some(json!({
                                "jsonrpc": "2.0",
                                "id": 9002,
                                "method": "session/request_permission",
                                "params": {
                                    "toolCall": { "title": "Bash", "kind": "execute" },
                                    "options": [
                                        { "optionId": "allow_2", "kind": "allow_once" },
                                        { "optionId": "reject_2", "kind": "reject_once" }
                                    ]
                                }
                            })))
                            .unwrap();
                        let r2 = c2s_rx.recv().unwrap();
                        perm_decisions.push((
                            "bash".into(),
                            r2.pointer("/result/outcome/optionId").and_then(Value::as_str).unwrap_or("").into(),
                        ));

                        // 只读工具事件（清空过渡句）
                        s2c_tx
                            .send(Some(json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": { "update": { "sessionUpdate": "tool_call", "toolCallId": "tc-1", "title": "mcp__mesa__project_overview" } }
                            })))
                            .unwrap();
                        // 正式正文
                        s2c_tx
                            .send(Some(json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": { "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "前两步均已完成，建议起草派活单推进第 3 步。" } } }
                            })))
                            .unwrap();
                        // 提议工具（应保留上面正文进 committed_text）
                        s2c_tx
                            .send(Some(json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": { "update": { "sessionUpdate": "tool_call", "toolCallId": "tc-2", "title": "mcp__mesa__propose_work_order" } }
                            })))
                            .unwrap();
                        // 提议后短收尾
                        s2c_tx
                            .send(Some(json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": { "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "点派出去即可开工。" } } }
                            })))
                            .unwrap();
                        s2c_tx
                            .send(Some(json!({ "jsonrpc": "2.0", "id": id, "result": { "stopReason": "end_turn" } })))
                            .unwrap();
                        break;
                    }
                    _ => {}
                }
            }
            (saw_mcp, saw_plan_mode, perm_decisions)
        });

        let req = AcpAssistantProtocolReq {
            project_root: Path::new("/proj/demo"),
            extra_dirs: &[],
            system_prompt: "sys",
            user_prompt: "现在到哪了？",
            resume_session_id: None,
            selected_model: None,
            effort: None,
            helper_path: Path::new("/bin/mesa_helper"),
            proposals_path: Path::new("/tmp/p.json"),
            images: &[],
            include_guide: true,
            total_cap: Duration::from_secs(5),
            idle_cap: Duration::from_secs(5),
        };
        let mut opened_sid = String::new();
        let mut updates = Vec::new();
        let mut write_msg = |m: &Value| {
            c2s_tx.send(m.clone()).map_err(|e| e.to_string())
        };
        let mut on_opened = |sid: &str| opened_sid = sid.to_string();
        let mut on_update = |u: crate::project_assistant::StreamUpdate| updates.push(u);
        let out = run_acp_assistant_protocol(
            &req,
            &s2c_rx,
            &mut write_msg,
            &|| false,
            &|| 0,
            &mut on_opened,
            Some(&mut on_update),
        )
        .expect("ACP protocol ok");

        let (saw_mcp, saw_plan_mode, perm_decisions) = server.join().unwrap();
        assert!(saw_mcp);
        assert!(saw_plan_mode);
        assert_eq!(perm_decisions, vec![("mesa".into(), "allow_1".into()), ("bash".into(), "reject_2".into())]);
        assert_eq!(opened_sid, "kimi-sess-1");
        assert_eq!(out.session_id, "kimi-sess-1");
        assert!(!out.text.contains("我先看看项目状态"), "只读工具前过渡句应被清空");
        assert!(out.text.contains("前两步均已完成"), "提议工具前正文必须保留");
        assert!(out.text.contains("点派出去即可开工"), "提议工具后正文应拼接");
        assert!(updates.iter().any(|u| u.step.as_deref() == Some("查看项目总览")));
        assert!(updates.iter().any(|u| u.step.as_deref() == Some("起草派活单")));
    }

    #[test]
    fn acp_assistant_protocol_resume_ignores_replay_and_handles_cancel() {
        // 1. session/load 报错带 session not found 触发上层自动新建重试
        let (c2s_tx, c2s_rx) = mpsc::channel::<Value>();
        let (s2c_tx, s2c_rx) = mpsc::channel::<Option<Value>>();
        let server = std::thread::spawn(move || {
            while let Ok(msg) = c2s_rx.recv() {
                let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
                let id = msg.get("id").and_then(Value::as_i64);
                if method == "initialize" {
                    s2c_tx.send(Some(json!({ "jsonrpc": "2.0", "id": id, "result": { "protocolVersion": 1 } }))).unwrap();
                } else if method == "session/load" {
                    // 回放旧历史不应污染输出
                    s2c_tx.send(Some(json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": { "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "旧历史回放" } } }
                    }))).unwrap();
                    s2c_tx.send(Some(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": { "code": -32000, "message": "not found" }
                    }))).unwrap();
                    break;
                }
            }
        });
        let req = AcpAssistantProtocolReq {
            project_root: Path::new("/proj/demo"),
            extra_dirs: &[],
            system_prompt: "sys",
            user_prompt: "继续",
            resume_session_id: Some("expired-sid"),
            selected_model: None,
            effort: None,
            helper_path: Path::new("/bin/mesa_helper"),
            proposals_path: Path::new("/tmp/p.json"),
            images: &[],
            include_guide: true,
            total_cap: Duration::from_secs(5),
            idle_cap: Duration::from_secs(5),
        };
        let mut updates = Vec::new();
        let mut write_msg = |m: &Value| c2s_tx.send(m.clone()).map_err(|e| e.to_string());
        let mut on_opened = |_: &str| {};
        let mut on_update = |u: crate::project_assistant::StreamUpdate| updates.push(u);
        let err = run_acp_assistant_protocol(
            &req,
            &s2c_rx,
            &mut write_msg,
            &|| false,
            &|| 0,
            &mut on_opened,
            Some(&mut on_update),
        )
        .err()
        .expect("expired session error");
        server.join().unwrap();
        assert!(err.to_lowercase().contains("session not found"), "got: {err}");
        assert!(updates.is_empty(), "session/load 回放阶段不得向外推送流式更新");

        // 2. 取消标记在 prompt 阶段发 session/cancel 并返回「已取消」
        let (c2s_tx2, c2s_rx2) = mpsc::channel::<Value>();
        let (s2c_tx2, s2c_rx2) = mpsc::channel::<Option<Value>>();
        let cancelled = Arc::new(AtomicBool::new(false));
        let cancel_trigger = cancelled.clone();
        let server2 = std::thread::spawn(move || {
            let mut saw_cancel = false;
            while let Ok(msg) = c2s_rx2.recv() {
                let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
                let id = msg.get("id").and_then(Value::as_i64);
                match method {
                    "initialize" => {
                        s2c_tx2.send(Some(json!({ "jsonrpc": "2.0", "id": id, "result": { "protocolVersion": 1 } }))).unwrap();
                    }
                    "session/new" => {
                        s2c_tx2.send(Some(json!({ "jsonrpc": "2.0", "id": id, "result": { "sessionId": "s-cancel" } }))).unwrap();
                    }
                    "session/set_mode" => {
                        s2c_tx2.send(Some(json!({ "jsonrpc": "2.0", "id": id, "result": {} }))).unwrap();
                    }
                    "session/prompt" => {
                        cancel_trigger.store(true, Ordering::Release);
                    }
                    "session/cancel" => {
                        saw_cancel = msg.pointer("/params/sessionId").and_then(Value::as_str) == Some("s-cancel");
                        break;
                    }
                    _ => {}
                }
            }
            saw_cancel
        });
        let req2 = AcpAssistantProtocolReq {
            resume_session_id: None,
            ..req
        };
        let mut write_msg2 = |m: &Value| c2s_tx2.send(m.clone()).map_err(|e| e.to_string());
        let is_c = || cancelled.load(Ordering::Acquire);
        let err2 = run_acp_assistant_protocol(
            &req2,
            &s2c_rx2,
            &mut write_msg2,
            &is_c,
            &|| 0,
            &mut on_opened,
            None,
        )
        .err()
        .expect("cancelled error");
        assert_eq!(err2, "已取消");
        assert!(server2.join().unwrap(), "取消时必须发 session/cancel");
    }

    #[test]
    fn acp_assistant_protocol_sets_thought_level_when_effort_is_requested() {
        let (c2s_tx, c2s_rx) = mpsc::channel::<Value>();
        let (s2c_tx, s2c_rx) = mpsc::channel::<Option<Value>>();
        let server = std::thread::spawn(move || {
            let mut set_effort_val: Option<String> = None;
            while let Ok(msg) = c2s_rx.recv() {
                let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
                let id = msg.get("id").and_then(Value::as_i64);
                match method {
                    "initialize" => {
                        s2c_tx
                            .send(Some(json!({ "jsonrpc": "2.0", "id": id, "result": { "protocolVersion": 1 } })))
                            .unwrap();
                    }
                    "session/new" => {
                        s2c_tx
                            .send(Some(json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "sessionId": "kimi-eff-1",
                                    "configOptions": [
                                        {
                                            "configId": "thought_level",
                                            "category": "thought_level",
                                            "currentValue": "medium",
                                            "options": [
                                                { "value": "low" },
                                                { "value": "medium" },
                                                { "value": "high" }
                                            ]
                                        }
                                    ]
                                }
                            })))
                            .unwrap();
                    }
                    "session/set_mode" => {
                        s2c_tx.send(Some(json!({ "jsonrpc": "2.0", "id": id, "result": {} }))).unwrap();
                    }
                    "session/set_config_option" => {
                        if msg.pointer("/params/configId").and_then(Value::as_str) == Some("thought_level") {
                            set_effort_val = msg
                                .pointer("/params/value")
                                .and_then(Value::as_str)
                                .map(str::to_string);
                        }
                        s2c_tx.send(Some(json!({ "jsonrpc": "2.0", "id": id, "result": {} }))).unwrap();
                    }
                    "session/prompt" => {
                        s2c_tx
                            .send(Some(json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": {
                                    "update": {
                                        "sessionUpdate": "agent_message_chunk",
                                        "content": { "type": "text", "text": "好的，按高思考档回答。" }
                                    }
                                }
                            })))
                            .unwrap();
                        s2c_tx
                            .send(Some(json!({ "jsonrpc": "2.0", "id": id, "result": { "stopReason": "end_turn" } })))
                            .unwrap();
                        break;
                    }
                    _ => {}
                }
            }
            set_effort_val
        });

        let req = AcpAssistantProtocolReq {
            project_root: Path::new("/proj/demo"),
            extra_dirs: &[],
            system_prompt: "sys",
            user_prompt: "深入分析一下",
            resume_session_id: None,
            selected_model: None,
            effort: Some("high"),
            helper_path: Path::new("/bin/mesa_helper"),
            proposals_path: Path::new("/tmp/p.json"),
            images: &[],
            include_guide: true,
            total_cap: Duration::from_secs(5),
            idle_cap: Duration::from_secs(5),
        };
        let mut write_msg = |m: &Value| c2s_tx.send(m.clone()).map_err(|e| e.to_string());
        let mut on_opened = |_: &str| {};
        let out = run_acp_assistant_protocol(
            &req,
            &s2c_rx,
            &mut write_msg,
            &|| false,
            &|| 0,
            &mut on_opened,
            None,
        )
        .expect("ACP effort ok");
        assert_eq!(server.join().unwrap().as_deref(), Some("high"));
        assert!(out.text.contains("高思考档"));
    }

    #[test]
    fn run_capture_with_records_exit_code_and_error_detail() {
        let mut cmd = if cfg!(windows) {
            let mut c = crate::process::background_command("cmd");
            c.args(["/C", "echo HTTP 429 rate limited 1>&2 & exit /B 42"]);
            c
        } else {
            let mut c = crate::process::background_command("/bin/sh");
            c.args(["-c", "echo 'HTTP 429 rate limited' >&2; exit 42"]);
            c
        };
        let mut sid = None;
        let mut code = None;
        let err = crate::ai::run_capture_with(
            None,
            None,
            &mut cmd,
            Duration::from_secs(10),
            None,
            None,
            &mut sid,
            &mut code,
            None,
        )
        .unwrap_err();
        assert_eq!(code, Some(42), "必须捕获真实退出码");
        assert!(err.contains("429") || err.contains("限流") || err.contains("rate"), "必须保留真实报错原因: {err}");
    }

    #[test]
    fn codex_readonly_mcp_isolation_restores_only_declared_academic_mcps() {
        let servers = vec![
            crate::mcp::McpServerDto {
                id: "m1".into(),
                name: "consensus".into(),
                kind: "remote".into(),
                command: String::new(),
                args: Vec::new(),
                cwd: String::new(),
                env: Vec::new(),
                url: "https://mcp.consensus.app/mcp".into(),
                headers: Vec::new(),
                apps: std::collections::HashMap::new(),
                enabled: true,
                origin: "ccode".into(),
                last_check: None,
                readonly: false,
                startup_timeout_ms: None,
                extra_fields: serde_json::Map::new(),
            },
            crate::mcp::McpServerDto {
                id: "m2".into(),
                name: "node_repl".into(),
                kind: "stdio".into(),
                command: "npx".into(),
                args: vec!["node-repl".into()],
                cwd: String::new(),
                env: Vec::new(),
                url: String::new(),
                headers: Vec::new(),
                apps: std::collections::HashMap::new(),
                enabled: true,
                origin: "ccode".into(),
                last_check: None,
                readonly: false,
                startup_timeout_ms: None,
                extra_fields: serde_json::Map::new(),
            },
        ];
        let restored = crate::mcp::codex_allowed_mcp_override_args_from(&servers, &["consensus".into()]);
        assert_eq!(restored, vec!["-c", r#"mcp_servers.consensus.url="https://mcp.consensus.app/mcp""#]);

        // 助手模式：-c mcp_servers={} 必须排在 mcp_servers.mesa.command 之前
        let asst = super::assistant_agent_args_with_guide(
            "codex",
            &[],
            "sys",
            "hi",
            None,
            None,
            None,
            std::path::Path::new("/bin/mesa_helper"),
            std::path::Path::new("/proj"),
            std::path::Path::new("/tmp/p.json"),
            &[],
            &[],
            true,
        )
        .unwrap();
        let pos_clear = asst.iter().position(|a| a == "mcp_servers={}").expect("必须先清空全局 MCP");
        let pos_mesa = asst.iter().position(|a| a.starts_with("mcp_servers.mesa.command=")).expect("必须放回 mesa MCP");
        assert!(pos_clear < pos_mesa);

        // Claude 助手模式必须用 dontAsk + --permission-prompts none + --no-chrome
        let claude_asst = super::assistant_agent_args_with_guide(
            "claude-code",
            &[],
            "sys",
            "hi",
            None,
            None,
            Some(std::path::Path::new("/tmp/mcp.json")),
            std::path::Path::new("/bin/mesa_helper"),
            std::path::Path::new("/proj"),
            std::path::Path::new("/tmp/p.json"),
            &[],
            &[],
            true,
        )
        .unwrap();
        assert!(claude_asst.windows(2).any(|w| w == ["--permission-mode", "dontAsk"]));
        assert!(claude_asst.windows(2).any(|w| w == ["--permission-prompts", "none"]));
        assert!(claude_asst.iter().any(|a| a == "--no-chrome"));
    }

}
