//! 对话开着时直接向 CLI 要上下文分类（上下文卡的实时数据，2026-12-24）：不起子进程、不调模型。
//!
//! - Claude Code 原生：控制请求 `get_context_usage`，`detail: "summary"`（2.1.357 实测 0 次计数请求、约 20ms；
//!   `full` 首次要向网关发二十多次 count_tokens，不用）；
//! - Qwen Code：ACP 扩展方法 `qwen/status/session/context_usage`（0.31.0，约 5ms）；
//! - Grok：ACP 扩展方法 `_x.ai/session/info`（1.0.116）。它不发 `usage_update`，每轮结束后补问一次，圆环才有数；
//! - CodeBuddy：`usage_update` 帧自带 `_meta["codebuddy.ai/usageByCategory"]`，收到就记下来。
//!
//! 其余家的协议只有总量或什么都没有，返回 None，界面照旧用会话文件估算。

use super::*;
use crate::context_breakdown::{
    category_key, ContextBreakdownDto, ContextCategoryDto, ContextDetailGroupDto, ContextDetailItemDto,
};

const CALL_TIMEOUT: Duration = Duration::from_secs(8);
/// 每组明细最多带多少条（MCP 工具装得多的有好几百个）
const ITEMS_CAP: usize = 500;

fn num(v: &Value, key: &str) -> u64 {
    v.get(key).and_then(Value::as_u64).unwrap_or(0)
}

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).map(str::trim).unwrap_or("")
}

fn cat(key: &str, tokens: u64) -> ContextCategoryDto {
    ContextCategoryDto { key: key.into(), tokens }
}

/// 明细里的名字来自用户的文件路径、技能和 MCP 服务：出站前脱敏并限长
fn clean(raw: &str) -> String {
    crate::sessions::redact_sensitive_text(raw).chars().take(160).collect()
}

/// 从数组里取一组明细：占用大的在前，0 token 的不列
fn group(key: &str, list: Option<&Value>, name: impl Fn(&Value) -> String, source: &str) -> Option<ContextDetailGroupDto> {
    let items = list?.as_array()?.iter().map(|v| ContextDetailItemDto {
        name: clean(&name(v)),
        tokens: num(v, "tokens"),
        source: (!source.is_empty())
            .then(|| clean(text(v, source)))
            .filter(|s| !s.is_empty()),
    });
    finish_group(key, items.collect())
}

fn finish_group(key: &str, mut items: Vec<ContextDetailItemDto>) -> Option<ContextDetailGroupDto> {
    items.retain(|i| i.tokens > 0 && !i.name.is_empty());
    items.sort_by(|a, b| b.tokens.cmp(&a.tokens).then_with(|| a.name.cmp(&b.name)));
    items.truncate(ITEMS_CAP);
    (!items.is_empty()).then(|| ContextDetailGroupDto { key: key.into(), items })
}

/// 分类之和比实际用量少的部分单列一行，列表加起来才对得上总量
fn with_remainder(mut categories: Vec<ContextCategoryDto>, used: u64) -> Vec<ContextCategoryDto> {
    categories.retain(|c| c.tokens > 0);
    let sum: u64 = categories.iter().map(|c| c.tokens).sum();
    if used > sum && (used - sum) * 50 > used {
        categories.push(cat("Unattributed", used - sum));
    }
    categories
}

/// Claude `get_context_usage` 的回包（`response.response`）
pub(crate) fn parse_claude(r: &Value) -> Option<ContextBreakdownDto> {
    let window = num(r, "maxTokens");
    let used = num(r, "totalTokens");
    let mut categories = Vec::new();
    let mut deferred = Vec::new();
    for c in r.get("categories")?.as_array()? {
        let tokens = num(c, "tokens");
        let name = text(c, "name").trim_end_matches("(deferred)");
        let Some(key) = category_key(name) else { continue };
        match text(c, "kind") {
            "used" => categories.push(ContextCategoryDto { key, tokens }),
            "deferred" if tokens > 0 => deferred.push(ContextCategoryDto { key, tokens }),
            _ => {}
        }
    }
    if window == 0 || categories.is_empty() {
        return None;
    }
    let compact_on = r.get("isAutoCompactEnabled").and_then(Value::as_bool) != Some(false);
    let until_compact = r
        .get("autoCompactThreshold")
        .and_then(Value::as_u64)
        .filter(|_| compact_on)
        .map(|t| t.saturating_sub(used));
    let mcp_name = |v: &Value| {
        let full = text(v, "name");
        full.strip_prefix(&format!("mcp__{}__", text(v, "serverName"))).unwrap_or(full).to_string()
    };
    let mcp = |loaded: bool| {
        let list = r.get("mcpTools").and_then(Value::as_array)?;
        let part: Vec<Value> = list
            .iter()
            .filter(|t| (t.get("isLoaded").and_then(Value::as_bool) != Some(false)) == loaded)
            .cloned()
            .collect();
        group(if loaded { "MCP tools" } else { "MCP tools (deferred)" }, Some(&Value::Array(part)), mcp_name, "serverName")
    };
    // 工具搜索没开时回包里的 isLoaded 也是 false，但它们全在上下文里：按分类里有没有延迟加载那一行认
    let mcp_deferred = deferred.iter().any(|c| c.key == "MCP tools");
    let mut mcp_groups = vec![mcp(true), mcp(false)];
    if !mcp_deferred {
        let merged: Vec<ContextDetailItemDto> = mcp_groups.drain(..).flatten().flat_map(|g| g.items).collect();
        mcp_groups.push(finish_group("MCP tools", merged));
    }
    let calls = r
        .pointer("/messageBreakdown/toolCallsByType")
        .and_then(Value::as_array)
        .and_then(|list| {
            finish_group(
                "Tool calls",
                list.iter()
                    .map(|v| ContextDetailItemDto {
                        name: clean(text(v, "name")),
                        tokens: num(v, "callTokens") + num(v, "resultTokens"),
                        source: None,
                    })
                    .collect(),
            )
        });
    let mut details: Vec<Option<ContextDetailGroupDto>> = vec![calls];
    details.extend(mcp_groups);
    details.extend([
        group("MCP server instructions", r.get("mcpInstructions"), |v| text(v, "serverName").into(), ""),
        group("Skills", r.pointer("/skills/skillFrontmatter"), |v| text(v, "name").into(), "source"),
        group("Memory files", r.get("memoryFiles"), |v| text(v, "path").into(), "type"),
        group("Custom agents", r.get("agents"), |v| text(v, "agentType").into(), "source"),
    ]);
    let usage = r.get("apiUsage").filter(|u| u.is_object());
    Some(ContextBreakdownDto {
        window,
        used,
        until_compact,
        categories,
        cache_read: usage.map(|u| num(u, "cache_read_input_tokens")),
        fresh_input: usage.map(|u| num(u, "input_tokens") + num(u, "cache_creation_input_tokens")),
        deferred,
        details: details.into_iter().flatten().collect(),
        ..Default::default()
    })
}

/// Qwen `qwen/status/session/context_usage` 的回包（`result`）
pub(crate) fn parse_qwen(r: &Value) -> Option<ContextBreakdownDto> {
    let u = r.get("usage")?;
    let b = u.get("breakdown")?;
    let window = num(u, "contextWindowSize");
    let categories = vec![
        cat("Messages", num(b, "messages")),
        cat("MCP tools", num(b, "mcpTools")),
        cat("Built-in tools", num(b, "builtinTools")),
        cat("System prompt", num(b, "systemPrompt")),
        cat("Skills", num(b, "skills")),
        cat("Instruction files", num(b, "instructionFiles")),
        cat("Memory files", num(b, "memoryFiles")),
        cat("Startup context", num(b, "startupContext")),
    ];
    let sum: u64 = categories.iter().map(|c| c.tokens).sum();
    // 还没有接口回报时 totalTokens 是 0：用各类估算之和
    let reported = num(u, "totalTokens");
    let used = if reported > 0 { reported } else { sum };
    if window == 0 || used == 0 {
        return None;
    }
    let cached = num(b, "cachedTokens").min(used);
    let name = |v: &Value| text(v, "name").to_string();
    let path = |v: &Value| text(v, "path").to_string();
    Some(ContextBreakdownDto {
        window,
        used,
        until_compact: b
            .pointer("/thresholds/auto")
            .and_then(Value::as_u64)
            .filter(|t| *t > 0)
            .map(|t| t.saturating_sub(used)),
        categories: with_remainder(categories, used),
        cache_read: (reported > 0).then_some(cached),
        fresh_input: (reported > 0).then(|| used - cached),
        details: [
            group("MCP tools", u.get("mcpTools"), name, ""),
            group("Built-in tools", u.get("builtinTools"), name, ""),
            group("Skills", u.get("skills"), name, ""),
            group("Instruction files", u.get("instructionFiles"), path, ""),
            group("Memory files", u.get("memoryFiles"), path, ""),
        ]
        .into_iter()
        .flatten()
        .collect(),
        ..Default::default()
    })
}

/// Grok `_x.ai/session/info` 的回包（扩展方法自己又包了一层 `result`）
pub(crate) fn parse_grok(r: &Value) -> Option<ContextBreakdownDto> {
    let c = r.pointer("/result/context").or_else(|| r.get("context"))?;
    let window = num(c, "total");
    let used = num(c, "used");
    if window == 0 {
        return None;
    }
    let categories = vec![
        cat("Messages", num(c, "messageTokens")),
        cat("Built-in tools", num(c, "toolDefinitionsTokens")),
        cat("System prompt", num(c, "systemPromptTokens")),
    ];
    let pct = num(c, "autoCompactThresholdPercent");
    Some(ContextBreakdownDto {
        window,
        used,
        until_compact: (pct > 0 && pct <= 100).then(|| (window * pct / 100).saturating_sub(used)),
        categories: with_remainder(categories, used),
        compactions: u32::try_from(num(c, "compactionCount")).ok().filter(|n| *n > 0),
        // 它另报的小类（工作流等）没说是否已含在上面几项里，只放进明细、不参与加总
        details: group("Other usage", c.get("usageCategories"), |v| text(v, "label").into(), "detail")
            .into_iter()
            .collect(),
        ..Default::default()
    })
}

/// CodeBuddy 的 `usage_update` 帧；它认不出的模型不带分类
pub(crate) fn parse_codebuddy(update: &Value) -> Option<ContextBreakdownDto> {
    let by = update.pointer("/_meta/codebuddy.ai~1usageByCategory")?;
    let used = num(update, "used");
    let window = num(update, "size");
    if used == 0 {
        return None;
    }
    let categories = vec![
        cat("Messages", num(by, "conversation")),
        cat("MCP tools", num(by, "mcp")),
        cat("Built-in tools", num(by, "tools")),
        cat("System prompt", num(by, "systemPrompt")),
        cat("Skills", num(by, "skills")),
    ];
    let cached = update
        .pointer("/_meta/usage/prompt_tokens_details/cached_tokens")
        .and_then(Value::as_u64)
        .map(|n| n.min(used));
    Some(ContextBreakdownDto {
        window,
        used,
        categories: with_remainder(categories, used),
        cache_read: cached,
        fresh_input: cached.map(|n| used - n),
        ..Default::default()
    })
}

/// ACP 收到 `usage_update` 时先过一眼：带分类的记下来，点开上下文卡直接用
pub(super) fn remember(ch: &Channel, update: &Value) {
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("usage_update") {
        return;
    }
    if let Ok(mut st) = ch.acp.lock() {
        st.context = parse_codebuddy(update);
    }
}

fn read(ch: &Channel) -> Result<Option<ContextBreakdownDto>, String> {
    let kind = {
        let t = ch.tracker.lock().map_err(|_| "实时通道不可用")?;
        if t.snap.connection != Some("connected") {
            return Ok(None);
        }
        t.snap.kind
    };
    match kind {
        "claude-native" => {
            let r = claude_native::call_control(ch, json!({ "subtype": "get_context_usage", "detail": "summary" }))?;
            Ok(r.pointer("/response/response").and_then(parse_claude))
        }
        "acp" => {
            let (agent, session, known) = {
                let st = ch.acp.lock().map_err(|_| "实时通道不可用")?;
                (st.agent.clone(), st.session.clone(), st.context.clone())
            };
            let Some(session) = session else { return Ok(None) };
            let (method, params, parse): (&str, Value, fn(&Value) -> Option<ContextBreakdownDto>) = match agent.as_str() {
                "qwen" => (
                    "qwen/status/session/context_usage",
                    json!({ "sessionId": session, "detail": true }),
                    parse_qwen,
                ),
                "grok" => ("_x.ai/session/info", json!({ "sessionId": session }), parse_grok),
                _ => return Ok(known),
            };
            let reply = acp::call(ch, method, params, CALL_TIMEOUT)?;
            // 旧版没有这个方法：当这家给不出，界面回到估算
            Ok(reply.get("result").and_then(parse))
        }
        _ => Ok(None),
    }
}

/// Grok 不推用量：接上会话后、每轮结束后补问一次总量，圆环才跟着走。回包由读线程收，所以另起线程问
pub(super) fn poll_total(ch: &Arc<Channel>) {
    if !ch.acp.lock().is_ok_and(|st| st.agent == "grok") {
        return;
    }
    let ch = ch.clone();
    std::thread::spawn(move || {
        if let Ok(Some(dto)) = read(&ch) {
            feed(&ch, vec![ChannelEvent::Usage(ChannelUsageDto { used: dto.used, size: Some(dto.window) })]);
        }
    });
}

/// 这个标签当前对话的上下文分类；None = 这条通道给不出（界面用会话文件估算）
#[tauri::command]
pub async fn chat_channel_context_usage(tab_id: String) -> Result<Option<ContextBreakdownDto>, String> {
    tauri::async_runtime::spawn_blocking(move || match channel_for_tab(&tab_id) {
        Some(ch) => read(&ch),
        None => Ok(None),
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests;
