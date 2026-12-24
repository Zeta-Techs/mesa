//! 这段对话里 MCP 服务的真实连接状态与重连（2026-12-24）：直接问正在跑的 CLI，不看配置猜。
//!
//! 本机实测：Claude Code 2.1.357 控制请求 `mcp_status` / `mcp_reconnect`；Qwen Code 0.31.0 `qwen/status/workspace/mcp` /
//! `qwen/control/workspace/mcp/restart`；OpenCode 1.19.6 `GET /mcp` / `POST /mcp/<名>/connect`；
//! Grok Build 1.0.116 `_x.ai/mcp/list` 与 Codex 0.180.0 `mcpServerStatus/list` 只能看，没有单个重连。
//! 登录：Claude `mcp_authenticate` 与 Codex `mcpServer/oauth/login` 给出登录网址、自己收回调；
//! OpenCode `POST /mcp/<名>/auth/authenticate` 自己开浏览器，登录完才回包。
//!
//! 各家也有「在对话里关掉某个服务」的接口，这里不接：Qwen、Grok 会把它写进自己的全局配置
//! （`mcp.excluded` / `disabled_mcp_servers`），别的对话跟着少一个服务。开关统一在 Mesa 的 MCP 页。

use super::*;

const CALL_TIMEOUT: Duration = Duration::from_secs(12);
/// 重连要等服务进程起来（实测 Qwen 约 4.5 秒）
const RECONNECT_TIMEOUT: Duration = Duration::from_secs(45);

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LiveMcpDto {
    pub name: String,
    /// connected | starting | failed | auth | disabled | unknown
    pub status: &'static str,
    /// 工具名；None = 这家不给
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub can_reconnect: bool,
    /// 能在这里登录
    pub can_login: bool,
}

fn status_of(raw: &str) -> &'static str {
    match raw {
        "connected" | "ready" | "ok" => "connected",
        "pending" | "starting" | "connecting" | "initializing" => "starting",
        "failed" | "error" | "disconnected" | "cancelled" => "failed",
        "needs-auth" | "needs_auth" | "needs_client_registration" | "authenticationRequired" | "auth_required" => "auth",
        "disabled" => "disabled",
        _ => "unknown",
    }
}

fn text<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn error_of(v: &Value) -> Option<String> {
    let raw = text(v, "error").or_else(|| text(v, "toolsError"))?;
    Some(crate::sessions::redact_sensitive_text(raw).chars().take(300).collect())
}

fn tool_names(v: &Value) -> Option<Vec<String>> {
    match v.get("tools")? {
        Value::Array(a) => Some(a.iter().filter_map(|t| text(t, "name")).map(String::from).collect()),
        Value::Object(o) => Some(o.keys().cloned().collect()),
        _ => None,
    }
}

fn one(v: &Value, name: &str, status: &str, can_reconnect: bool) -> LiveMcpDto {
    let status = status_of(status);
    LiveMcpDto {
        name: name.to_string(),
        status,
        tools: tool_names(v).filter(|_| status == "connected"),
        error: error_of(v),
        // 关着的要去 MCP 页打开；没登录的重连也没用
        can_reconnect: can_reconnect && !matches!(status, "disabled" | "auth"),
        can_login: false,
    }
}

/// 各家回包 → 统一的列表（纯函数）
fn parse(agent: &str, r: &Value) -> Vec<LiveMcpDto> {
    let list = |key: &str| r.get(key).and_then(Value::as_array).cloned().unwrap_or_default();
    let named = |v: &Value, status: &str, re: bool| text(v, "name").map(|n| one(v, n, status, re));
    let mut out: Vec<LiveMcpDto> = match agent {
        "claude-code" => list("mcpServers").iter().filter_map(|v| named(v, text(v, "status")?, true)).collect(),
        "qwen" => list("servers")
            .iter()
            .filter_map(|v| {
                let off = v.get("disabled").and_then(Value::as_bool) == Some(true);
                named(v, if off { "disabled" } else { text(v, "mcpStatus").unwrap_or("") }, true)
            })
            .collect(),
        "grok" => list("servers")
            .iter()
            .filter_map(|v| {
                let s = v.get("session").unwrap_or(&Value::Null);
                let off = s.get("enabled").and_then(Value::as_bool) == Some(false);
                Some(one(s, text(v, "name")?, if off { "disabled" } else { text(s, "status").unwrap_or("") }, false))
            })
            .collect(),
        "codex" => list("data")
            .iter()
            // 老版本不报 runtimeStatus：列得出工具就是连上了
            .filter_map(|v| {
                let ready = tool_names(v).is_some_and(|t| !t.is_empty());
                named(v, text(v, "runtimeStatus").unwrap_or(if ready { "connected" } else { "" }), false)
            })
            .collect(),
        "opencode" => r
            .as_object()
            .map(|o| o.iter().map(|(n, v)| one(v, n, text(v, "status").unwrap_or(""), true)).collect())
            .unwrap_or_default(),
        _ => Vec::new(),
    };
    if matches!(agent, "claude-code" | "codex" | "opencode") {
        out.iter_mut().for_each(|m| m.can_login = m.status == "auth");
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// OpenCode 1.x 的本机服务
pub(super) fn opencode_base(ch: &Channel) -> Option<(String, String)> {
    match ch.replier.lock().ok()?.as_ref()? {
        Replier::OpenCode { port, password } => Some((format!("http://127.0.0.1:{port}"), password.clone())),
        _ => None,
    }
}

/// 带 `body` 就是 POST
pub(super) fn opencode(base: &str, password: &str, segments: &[&str], body: Option<Value>, timeout: Duration) -> Result<Value, String> {
    let mut url = reqwest::Url::parse(base).map_err(|e| e.to_string())?;
    url.path_segments_mut().map_err(|_| "地址不对")?.extend(segments);
    tauri::async_runtime::block_on(async {
        let client = crate::net::client(crate::net::Route::Loopback, Some(timeout))?;
        let req = match body {
            Some(b) => client.post(url).json(&b),
            None => client.get(url),
        };
        let resp = req.header("Authorization", basic_auth(password)).send().await.map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("OpenCode 没有接受（{}）", resp.status()));
        }
        resp.json().await.map_err(|e| e.to_string())
    })
}

/// None = 这家没有这个接口
fn read(ch: &Channel) -> Result<Option<Vec<LiveMcpDto>>, String> {
    let agent = extras::agent_of(ch);
    let raw = match agent.as_str() {
        "claude-code" if ch.tracker.lock().is_ok_and(|t| t.snap.kind == "claude-native") => {
            let r = claude_native::call_control(ch, json!({ "subtype": "mcp_status" }))?;
            r.pointer("/response/response").cloned().unwrap_or(Value::Null)
        }
        "qwen" => extras::acp_call(ch, "qwen/status/workspace/mcp", json!({ "sessionId": extras::acp_session(ch)? }), CALL_TIMEOUT)?,
        "grok" => extras::acp_call(ch, "_x.ai/mcp/list", json!({ "sessionId": extras::acp_session(ch)? }), CALL_TIMEOUT)?,
        "codex" => codex_request(ch, "mcpServerStatus/list", |t| json!({ "threadId": t, "detail": "toolsAndAuthOnly" }))?,
        "opencode" => match opencode_base(ch) {
            Some((base, password)) => opencode(&base, &password, &["mcp"], None, CALL_TIMEOUT)?,
            None => return Ok(None),
        },
        _ => return Ok(None),
    };
    Ok(Some(parse(&agent, &raw)))
}

fn reconnect(ch: &Channel, name: &str) -> Result<(), String> {
    match extras::agent_of(ch).as_str() {
        "claude-code" => claude_native::call_control(ch, json!({ "subtype": "mcp_reconnect", "serverName": name })).map(|_| ()),
        "qwen" => {
            let params = json!({ "sessionId": extras::acp_session(ch)?, "serverName": name });
            let r = extras::acp_call(ch, "qwen/control/workspace/mcp/restart", params, RECONNECT_TIMEOUT)?;
            let done = r.get("entries").and_then(Value::as_array).is_none_or(|a| a.iter().any(|e| e["restarted"] == json!(true)));
            if done { Ok(()) } else { Err("没连上，稍后再试".into()) }
        }
        "opencode" => {
            let (base, password) = opencode_base(ch).ok_or("实时通道不可用")?;
            opencode(&base, &password, &["mcp", name, "connect"], Some(json!({})), RECONNECT_TIMEOUT).map(|_| ())
        }
        _ => Err("这家不能单独重连一个 MCP 服务".into()),
    }
}

/// 登录要人在浏览器里点，等久一点
const LOGIN_TIMEOUT: Duration = Duration::from_secs(300);

/// 只放行网页地址：这个网址来自 MCP 服务，要交给系统浏览器打开
fn login_url(raw: Option<&str>) -> Result<String, String> {
    let url = raw.and_then(|u| reqwest::Url::parse(u).ok()).filter(|u| matches!(u.scheme(), "https" | "http"));
    url.map(String::from).ok_or_else(|| "没拿到登录网址".into())
}

/// 开始登录：返回要打开的网址；None = CLI 自己开浏览器并等到登录完
fn login(ch: &Channel, name: &str) -> Result<Option<String>, String> {
    match extras::agent_of(ch).as_str() {
        "claude-code" => {
            let r = claude_native::call_control(ch, json!({ "subtype": "mcp_authenticate", "serverName": name }))?;
            let r = r.pointer("/response/response").cloned().unwrap_or(Value::Null);
            // 不用人点就登上的（令牌还能续）没有网址
            if r.get("requiresUserAction").and_then(Value::as_bool) == Some(false) {
                return Ok(None);
            }
            login_url(text(&r, "authUrl")).map(Some)
        }
        "codex" => {
            let r = codex_request(ch, "mcpServer/oauth/login", |t| json!({ "name": name, "threadId": t }))?;
            login_url(text(&r, "authorizationUrl")).map(Some)
        }
        "opencode" => {
            let (base, password) = opencode_base(ch).ok_or("实时通道不可用")?;
            opencode(&base, &password, &["mcp", name, "auth", "authenticate"], Some(json!({})), LOGIN_TIMEOUT).map(|_| None)
        }
        _ => Err("这家要在终端里登录 MCP 服务".into()),
    }
}

/// 登录一个 MCP 服务，回要在浏览器里打开的网址
#[tauri::command]
pub async fn chat_channel_mcp_login(tab_id: String, name: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ch = channel_for_tab(&tab_id).ok_or("实时通道不可用")?;
        login(&ch, &name)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 这段对话里各个 MCP 服务连没连上；None = 这家问不到
#[tauri::command]
pub async fn chat_channel_mcp_status(tab_id: String) -> Result<Option<Vec<LiveMcpDto>>, String> {
    tauri::async_runtime::spawn_blocking(move || match channel_for_tab(&tab_id) {
        Some(ch) => read(&ch),
        None => Ok(None),
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 重连一个 MCP 服务，回重连后的列表
#[tauri::command]
pub async fn chat_channel_mcp_reconnect(tab_id: String, name: String) -> Result<Option<Vec<LiveMcpDto>>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ch = channel_for_tab(&tab_id).ok_or("实时通道不可用")?;
        reconnect(&ch, &name)?;
        read(&ch)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(agent: &str, r: Value) -> Vec<(String, &'static str, Option<usize>, bool)> {
        parse(agent, &r).into_iter().map(|m| (m.name, m.status, m.tools.map(|t| t.len()), m.can_reconnect)).collect()
    }

    /// 五家实录（删减）收成同一种形状；配置里的命令与参数不带出来
    #[test]
    fn five_shapes_read_the_same() {
        let claude = json!({ "mcpServers": [
            { "name": "fake", "status": "connected", "config": { "command": "node", "args": ["--token", "sk-secret"] }, "tools": [{ "name": "alpha" }, { "name": "beta" }] },
            { "name": "bad", "status": "failed", "error": "spawn ENOENT" }, { "name": "login", "status": "needs-auth" }] });
        assert_eq!(row("claude-code", claude.clone()), [("bad".into(), "failed", None, true), ("fake".into(), "connected", Some(2), true), ("login".into(), "auth", None, false)]);
        let dto = parse("claude-code", &claude);
        assert_eq!(dto[0].error.as_deref(), Some("spawn ENOENT"));
        assert!(!serde_json::to_string(&dto).unwrap().contains("sk-secret"));

        let qwen = json!({ "servers": [{ "name": "cfg", "status": "ok", "mcpStatus": "connected", "disabled": false }, { "name": "off", "mcpStatus": "disconnected", "disabled": true }] });
        assert_eq!(row("qwen", qwen), [("cfg".into(), "connected", None, true), ("off".into(), "disabled", None, false)]);
        let grok = json!({ "servers": [{ "name": "fake", "type": "stdio", "session": { "enabled": true, "status": "ready", "tools": [{ "name": "ask" }] } }] });
        assert_eq!(row("grok", grok), [("fake".into(), "connected", Some(1), false)]);
        let codex = json!({ "data": [{ "name": "a", "runtimeStatus": "authenticationRequired", "tools": {} }, { "name": "b", "tools": { "x": {} } }] });
        assert_eq!(row("codex", codex), [("a".into(), "auth", None, false), ("b".into(), "connected", Some(1), false)]);
        let oc = json!({ "z": { "status": "failed", "error": "x" }, "y": { "status": "disabled" } });
        assert_eq!(row("opencode", oc), [("y".into(), "disabled", None, false), ("z".into(), "failed", None, true)]);
    }
}
