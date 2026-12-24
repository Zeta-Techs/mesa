//! 原生模式的 Claude Code 驱动（docs/design-chat-native-mode.md 第 3 期）：`claude -p` 双向 stream-json，Mesa 当宿主。
//!
//! 只对 API 密钥 / 中转网关连接开放——Anthropic 不允许第三方产品提供 claude.ai 订阅登录（设计稿 §1），官方账号的
//! Claude 对话只走终端模式（pty.rs 起进程前就挡掉）。PTY 里起 `mesa_helper stdio-bridge -- claude -p …`，桥连回这里。
//!
//! 2026-11-26 Claude Code 2.1.326 实测（scripts/native-probe/claude_probe.py）：
//! - 审批交宿主要带 `--permission-prompts host --permission-prompt-tool stdio`（后者 --help 不单列），不带则一律拒；
//!   请求是 `control_request` `can_use_tool`（tool_name / input / permission_suggestions / tool_use_id），回 `control_response`
//!   `{behavior: allow, updatedInput}` 或 `{behavior: deny, message}`。
//! - 提问表单（AskUserQuestion）走同一个 `can_use_tool`：`updatedInput.answers = {题目: 选项}`，不用按键。
//! - 计划模式 ExitPlanMode 也走它（带方案全文与方案文件路径）。
//! - 边写边显示要 `--include-partial-messages`（stream_event 的 text_delta）；一轮以 `result` 收尾；停是 `control_request` interrupt。
//! - 「本会话都允许」：把 permission_suggestions 的落点一律改成 session 再回（updatedPermissions），不让 Claude 写设置文件（CLI 配置只读）。

use super::acp::{
    accept, extract_prompt_images, write_line, writer_of, AcpPrep, PromptImage,
};
use super::{
    ask, extras, feed, session_options, Channel, ChannelCommandDto, ChannelEvent, NativeConfigDto, Prepared, Replier,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::BufReader;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{mpsc, Arc};
use std::time::Duration;

/// 实测过的起点版本（2.1.326 起 `--permission-prompts host` 在 --help 里）
const CLAUDE_NATIVE_MIN: (u32, u32, u32) = (2, 1, 326);
const CONTROL_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Default)]
pub(crate) struct ClaudeState {
    session: Option<String>,
    /// 本会话的工作目录（用于校验白名单内的多模态图片附件）
    cwd: String,
    /// 当前会话正在用的模型（来自 system:init 或会话内 set_model 成功回包）
    model: Option<String>,
    /// `initialize` 回包：可选的输出风格、模型目录（各模型的思考档、支不支持快速模式）
    info: Value,
    /// 会话内换过的思考档 / 输出风格 / 快速模式
    effort: Option<String>,
    pub(super) style: Option<String>,
    pub(super) fast: bool,
    next_id: i64,
    /// 发出去等回包的控制请求（set_permission_mode / set_model 等）：request_id → 回包通道
    waiters: HashMap<String, mpsc::Sender<Value>>,
    /// 未答的 can_use_tool：request_id → (原始 input, permission_suggestions)
    pending: HashMap<String, (Value, Value)>,
    /// 会话文件找到了没有（第一轮之后才落盘）
    transcript: Option<String>,
    /// 这一轮有没有在跑（stdin 里排着的话 Claude 会在这一轮里接着处理，result 只来一次）
    busy: bool,
}

pub(crate) fn supported(agent: &str) -> bool {
    agent == "claude-code" && super::version_at_least(agent, CLAUDE_NATIVE_MIN)
}

/// 启动参数里定下的会话 id（`--session-id` 新开 / 分叉的新会话优先，`--resume` / `-r` 接回）
fn session_from_args(args: &[String]) -> Option<String> {
    let pick = |flags: &[&str]| {
        args.iter()
            .position(|a| flags.iter().any(|f| a == f))
            .and_then(|i| args.get(i + 1))
            .filter(|v| !v.starts_with('-'))
            .cloned()
    };
    pick(&["--session-id"]).or_else(|| pick(&["--resume", "-r"]))
}

/// pty_spawn 在起进程前调用：`allowed` = 这条连接能用原生模式（官方订阅账号为 false）。不成返回 None，照旧终端模式
pub(crate) fn prepare(
    agent: &str,
    tab_id: Option<&str>,
    cwd: &str,
    binary: &Path,
    args: &[String],
    allowed: bool,
    system_append: Option<&str>,
) -> Option<(PathBuf, Vec<String>, Vec<(String, String)>, Prepared)> {
    if !allowed || !supported(agent) {
        return None;
    }
    let tab = tab_id.map(super::sanitize_tab).filter(|t| !t.is_empty())?;
    let helper = crate::image_gen::find_bundled_helper("stdio-bridge")?;
    let listener = TcpListener::bind(("127.0.0.1", 0)).ok()?;
    let addr = listener.local_addr().ok()?;
    let token = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
    let mut bridge_args: Vec<String> = [
        "stdio-bridge",
        "--",
        &binary.to_string_lossy(),
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-prompts",
        "host",
        "--permission-prompt-tool",
        "stdio",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    if let Some(sys) = system_append.map(str::trim).filter(|s| !s.is_empty()) {
        bridge_args.push("--append-system-prompt".into());
        bridge_args.push(sys.to_string());
    }
    bridge_args.extend(args.iter().cloned());
    let env = vec![
        ("CCODE_TAB_ID".to_string(), tab.clone()),
        (crate::stdio_bridge::ADDR_ENV.to_string(), addr.to_string()),
        (crate::stdio_bridge::TOKEN_ENV.to_string(), token.clone()),
    ];
    let prepared = Prepared {
        agent: agent.to_string(),
        tab_id: tab,
        kind: "claude-native",
        dir: None,
        hooks_log: None,
        qwen_events: None,
        replier: None,
        codex: None,
        opencode: None,
        sidecar: None,
        acp: Some(AcpPrep::bridge_only(listener, token, cwd, session_from_args(args))),
        session: None,
    };
    Some((helper, bridge_args, env, prepared))
}

fn init_response_error(msg: &Value, init_rid: &str) -> Option<String> {
    if msg.get("type").and_then(Value::as_str) != Some("control_response") {
        return None;
    }
    if msg.pointer("/response/request_id").and_then(Value::as_str) != Some(init_rid) {
        return None;
    }
    if msg.pointer("/response/subtype").and_then(Value::as_str) != Some("error") {
        return None;
    }
    let raw = msg
        .pointer("/response/error")
        .and_then(Value::as_str)
        .unwrap_or("初始化失败");
    Some(crate::sessions::redact_sensitive_text(raw))
}

pub(crate) fn run(ch: Arc<Channel>, prep: AcpPrep) {
    let Some(stream) = accept(&ch, &prep.listener, &prep.token) else {
        if !ch.stop.load(Ordering::Acquire) {
            let reason = "Claude 原生协议启动超时，已自动改用兼容模式继续".to_string();
            feed(
                &ch,
                vec![
                    ChannelEvent::NativeFallback { kind: "compat", reason: reason.clone() },
                    ChannelEvent::Notice(reason),
                ],
            );
            std::thread::sleep(Duration::from_millis(250));
        }
        super::disconnect(&ch);
        return;
    };
    let Ok(read_half) = stream.try_clone() else {
        super::disconnect(&ch);
        return;
    };
    let writer = Arc::new(std::sync::Mutex::new(stream));
    if let Ok(mut r) = ch.replier.lock() {
        *r = Some(Replier::Acp { stream: writer.clone() });
    }
    let sid = prep.resume.clone();
    if let Ok(mut st) = ch.claude.lock() {
        st.session = sid.clone();
        st.cwd = prep.cwd.clone();
    }
    let mut events = vec![
        ChannelEvent::Connected,
        ChannelEvent::NativeConfig(native_config_dto(None, &Value::Null, None)),
    ];
    if let Some(id) = sid {
        let path = find_transcript(&id);
        if let Ok(mut st) = ch.claude.lock() {
            st.transcript = path.clone();
        }
        events.push(ChannelEvent::Session { id, path, source: None });
    }
    feed(&ch, events);
    // SDK 宿主开头先发 initialize（控制协议握手；回包里有命令清单，这里不用）
    let (init_rid, init) = next_request(&ch, json!({ "subtype": "initialize" }));
    let _ = write_line(&writer, &init);
    let mut initialized = false;
    let mut init_failed = false;
    // 按字节切行：一行非 UTF-8 杂音只跳过这一行，不断开整个会话（BufRead::lines 遇到就报错、循环退出）
    let mut reader = BufReader::new(read_half);
    let mut buf = Vec::new();
    while let Some(line) = crate::stdio_bridge::read_line_lossy(&mut reader, &mut buf) {
        if ch.stop.load(Ordering::Acquire) {
            break;
        }
        let Ok(msg) = serde_json::from_str::<Value>(line.trim()) else { continue };
        if std::env::var("MESA_CHANNEL_DEBUG").is_ok() {
            eprintln!("claude← {}", msg.to_string().chars().take(300).collect::<String>());
        }
        if let Some(err) = init_response_error(&msg, &init_rid) {
            init_failed = true;
            let reason = format!("Claude 原生协议握手失败（{err}），已自动改用兼容模式继续");
            feed(
                &ch,
                vec![
                    ChannelEvent::NativeFallback { kind: "compat", reason: reason.clone() },
                    ChannelEvent::Notice(reason),
                ],
            );
            std::thread::sleep(Duration::from_millis(250));
            if let Ok(s) = writer.lock() {
                let _ = s.shutdown(std::net::Shutdown::Both);
            }
            break;
        }
        if matches!(
            msg.get("type").and_then(Value::as_str),
            Some("control_response" | "system" | "assistant" | "result" | "stream_event")
        ) {
            initialized = true;
        }
        // 开头那次握手的回包：可选的输出风格、模型目录
        if msg.pointer("/response/request_id").and_then(Value::as_str) == Some(init_rid.as_str()) {
            if let Ok(mut st) = ch.claude.lock() {
                st.info = msg.pointer("/response/response").cloned().unwrap_or(Value::Null);
            }
            report_config(&ch);
        }
        handle(&ch, &msg);
    }
    if !initialized && !init_failed && !ch.stop.load(Ordering::Acquire) {
        let reason = "Claude 原生协议未能启动，已自动改用兼容模式继续".to_string();
        feed(
            &ch,
            vec![
                ChannelEvent::NativeFallback { kind: "compat", reason: reason.clone() },
                ChannelEvent::Notice(reason),
            ],
        );
        std::thread::sleep(Duration::from_millis(250));
    }
    super::disconnect(&ch);
}

fn next_request(ch: &Channel, request: Value) -> (String, Value) {
    let id = ch
        .claude
        .lock()
        .map(|mut st| {
            st.next_id += 1;
            st.next_id
        })
        .unwrap_or(0);
    let rid = format!("mesa-{id}");
    let msg = json!({ "type": "control_request", "request_id": rid, "request": request });
    (rid, msg)
}

enum ControlError {
    Transport(String),
    Rejected(String),
}

impl ControlError {
    fn into_message(self) -> String {
        match self {
            Self::Transport(m) | Self::Rejected(m) => m,
        }
    }
}

/// 发控制请求并等回包（区分传输/超时失败与 Claude 明确拒答，供前向回落判断）
fn call_control_inner(ch: &Channel, request: Value) -> Result<Value, ControlError> {
    let writer = writer_of(ch).map_err(ControlError::Transport)?;
    let (tx, rx) = mpsc::channel();
    let (rid, msg) = next_request(ch, request);
    {
        let mut st = ch
            .claude
            .lock()
            .map_err(|_| ControlError::Transport("实时通道已关闭".into()))?;
        st.waiters.insert(rid.clone(), tx);
    }
    let got = write_line(&writer, &msg)
        .and_then(|_| rx.recv_timeout(CONTROL_TIMEOUT).map_err(|_| "Claude 没有回应切换请求".to_string()))
        .map_err(ControlError::Transport);
    if let Ok(mut st) = ch.claude.lock() {
        st.waiters.remove(&rid);
    }
    let reply = got?;
    if reply.pointer("/response/subtype").and_then(Value::as_str) == Some("error") {
        let err = reply
            .pointer("/response/error")
            .and_then(Value::as_str)
            .unwrap_or("Claude 拒绝了这次请求");
        return Err(ControlError::Rejected(crate::sessions::redact_sensitive_text(err)));
    }
    Ok(reply)
}

/// 发控制请求并等回包（set_permission_mode / set_model 等）
pub(super) fn call_control(ch: &Channel, request: Value) -> Result<Value, String> {
    call_control_inner(ch, request).map_err(ControlError::into_message)
}

/// Mesa 权限档 → Claude 原生热切模式（2026-11-26 2.1.326 假网关实测：default / auto / plan 可热切；
/// bypassPermissions 未带 --dangerously-skip-permissions 启动时会报 bypass_not_launched，必须走重开）
pub(crate) fn mode_for_tier(tier: &str) -> Option<&'static str> {
    match tier {
        "ask" => Some("default"),
        "auto" => Some("auto"),
        "discuss" => Some("plan"),
        _ => None,
    }
}

/// 兼容 2.1.335+ 交互默认权限档别名 `manual` 的前向兜底：仅在主模式被 Claude 明确拒答时重试
pub(crate) fn fallback_mode_for_tier(tier: &str) -> Option<&'static str> {
    match tier {
        "ask" => Some("manual"),
        _ => None,
    }
}

/// 原生模式会话内热切权限（ask / auto / discuss，不重启进程）
pub(crate) fn set_permission(ch: &Channel, tier: &str) -> Result<(), String> {
    let mode = mode_for_tier(tier).ok_or("切到完全访问需要重新启动进程")?;
    match call_control_inner(ch, json!({ "subtype": "set_permission_mode", "mode": mode })) {
        Ok(_) => Ok(()),
        Err(ControlError::Rejected(primary_err)) => {
            if let Some(alt) = fallback_mode_for_tier(tier) {
                if call_control_inner(ch, json!({ "subtype": "set_permission_mode", "mode": alt })).is_ok() {
                    return Ok(());
                }
            }
            Err(primary_err)
        }
        Err(ControlError::Transport(err)) => Err(err),
    }
}

/// 构造 Claude 原生通道的 NativeConfigDto（纯函数，单测复用）
pub(crate) fn native_config_dto(model: Option<String>, info: &Value, effort: Option<String>) -> NativeConfigDto {
    let model = model.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let levels = model_info(info, model.as_deref()).and_then(|m| m.get("supportedEffortLevels")).and_then(Value::as_array);
    let mut effort_options: Vec<String> = levels.into_iter().flatten().filter_map(Value::as_str).map(String::from).collect();
    let can_set_effort = !effort_options.is_empty();
    if can_set_effort {
        effort_options.insert(0, "default".into());
    }
    NativeConfigDto { model, models: Vec::new(), can_set_model: true, effort, effort_options, can_set_effort }
}

/// 模型目录里的这一个；不在目录里（中转网关自己的模型名）就没有
fn model_info<'a>(info: &'a Value, model: Option<&str>) -> Option<&'a Value> {
    let bare = |s: &str| s.trim_end_matches("[1m]").to_string();
    let want = bare(model?);
    let is = |m: &Value, k: &str| m.get(k).and_then(Value::as_str).is_some_and(|v| bare(v) == want);
    info.get("models")?.as_array()?.iter().find(|m| is(m, "resolvedModel") || is(m, "value"))
}

/// 模型、思考档与会话选项（快速模式跟着模型走）一起报
fn report_config(ch: &Channel) {
    let Some(events) = ch.claude.lock().ok().map(|st| {
        let fast = model_info(&st.info, st.model.as_deref()).is_some_and(|m| m["supportsFastMode"] == true);
        let options = session_options::from_claude(&st.info, st.style.as_deref(), fast.then_some(st.fast));
        vec![ChannelEvent::NativeConfig(native_config_dto(st.model.clone(), &st.info, st.effort.clone())), options]
    }) else {
        return;
    };
    feed(ch, events);
}

/// 原生模式当场换思考档：下一句起生效，只管这个进程（2.1.357 实测请求里的 effort 跟着变）
pub(crate) fn set_effort(ch: &Channel, effort: &str) -> Result<String, String> {
    let want = effort.trim().to_lowercase();
    let level = (!want.is_empty() && want != "default").then_some(want);
    call_control(ch, json!({ "subtype": "apply_flag_settings", "settings": { "effortLevel": level } }))?;
    if let Ok(mut st) = ch.claude.lock() {
        st.effort = level.clone();
    }
    report_config(ch);
    Ok(level.unwrap_or_else(|| "default".into()))
}

/// 原生模式会话内热切模型（不重启进程、不打断后台任务）：走控制通道 `set_model`
pub(crate) fn set_model(ch: &Channel, model: &str) -> Result<String, String> {
    let target = model.trim();
    if target.is_empty() {
        return Err("模型名不能为空".into());
    }
    call_control(ch, json!({ "subtype": "set_model", "model": target }))?;
    if let Ok(mut st) = ch.claude.lock() {
        st.model = Some(target.to_string());
    }
    report_config(ch);
    Ok(target.to_string())
}

/// Claude 的会话本体：`<根>/projects/<目录编码>/<会话 id>.jsonl`（不自己编码目录，按 id 找，免得 /tmp → /private/tmp 一类对不上）
fn find_transcript(sid: &str) -> Option<String> {
    if sid.is_empty() || sid.contains(['/', '\\']) {
        return None;
    }
    let projects = crate::sessions::SessionRoots::current()?.claude_projects();
    for e in std::fs::read_dir(&projects).ok()?.flatten() {
        let p = e.path().join(format!("{sid}.jsonl"));
        if p.is_file() {
            return Some(p.to_string_lossy().into_owned());
        }
    }
    None
}

/// 从 Claude `system:init`（slash_commands）或 `initialize` 控制回包（commands）解析斜杠命令清单（纯函数）
pub(crate) fn extract_commands(list: &Value) -> Vec<ChannelCommandDto> {
    let Some(arr) = list.as_array() else { return Vec::new() };
    let mut out = Vec::new();
    for item in arr.iter().take(120) {
        let (raw_name, desc, hint) = if let Some(s) = item.as_str() {
            (s, None, None)
        } else if let Some(obj) = item.as_object() {
            let Some(n) = obj.get("name").and_then(Value::as_str) else { continue };
            let d = obj
                .get("description")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| crate::sessions::redact_sensitive_text(s));
            let h = obj
                .get("argumentHint")
                .or_else(|| obj.get("inputHint"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| crate::sessions::redact_sensitive_text(s));
            (n, d, h)
        } else {
            continue;
        };
        let name = raw_name.trim().trim_start_matches('/').to_string();
        // 双下划线开头（如 __remote-workflow）是 CLI 内部调度命令，不暴露到用户斜杠面板
        if name.is_empty()
            || name.starts_with("__")
            || out.iter().any(|c: &ChannelCommandDto| c.name.eq_ignore_ascii_case(&name))
        {
            continue;
        }
        out.push(ChannelCommandDto {
            name,
            description: desc.map(|s| s.chars().take(180).collect()),
            input_hint: hint.map(|s| s.chars().take(80).collect()),
        });
    }
    out
}

fn extract_init_mcp_events(raw: &Value) -> Vec<ChannelEvent> {
    let Some(mcps) = raw.as_array() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in mcps {
        let Some(name) = item
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|n| !n.is_empty() && n.len() <= 128)
        else {
            continue;
        };
        let status = match item
            .get("status")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .as_deref()
        {
            Some("connected" | "ready") => "ready",
            Some("pending" | "connecting" | "starting") => "starting",
            Some("failed" | "needs-auth" | "error") => "failed",
            Some("cancelled" | "disabled") => "cancelled",
            _ => continue,
        };
        out.push(ChannelEvent::McpStartup {
            name: crate::sessions::redact_sensitive_text(name),
            status,
        });
    }
    out
}

fn unsupported_request(rid: &str, subtype: &str) -> Value {
    json!({ "type": "control_response", "response": {
        "subtype": "error", "request_id": rid, "error": format!("Mesa 不支持这个请求: {subtype}") } })
}

fn handle(ch: &Arc<Channel>, msg: &Value) {
    match msg.get("type").and_then(Value::as_str) {
        Some("system") if msg.get("subtype").and_then(Value::as_str) == Some("init") => {
            let Some(id) = msg.get("session_id").and_then(Value::as_str).map(String::from) else { return };
            let init_model = msg
                .get("model")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let mut events = Vec::new();
            let known = ch.claude.lock().ok().and_then(|s| s.session.clone());
            if known.as_deref() != Some(id.as_str()) {
                if let Ok(mut st) = ch.claude.lock() {
                    st.session = Some(id.clone());
                    st.transcript = None;
                }
                events.push(ChannelEvent::Session { id: id.clone(), path: find_transcript(&id), source: None });
            }
            if let Ok(mut st) = ch.claude.lock() {
                if init_model.is_some() {
                    st.model = init_model.clone();
                }
            }
            report_config(ch);
            if let Some(sc) = msg.get("slash_commands") {
                let cmds = extract_commands(sc);
                if !cmds.is_empty() {
                    events.push(ChannelEvent::Commands(cmds));
                }
            }
            if let Some(mcps) = msg.get("mcp_servers") {
                events.extend(extract_init_mcp_events(mcps));
            }
            if !events.is_empty() {
                feed(ch, events);
            }
        }
        Some("control_request") => {
            let req = msg.get("request").cloned().unwrap_or(Value::Null);
            let Some(rid) = msg.get("request_id").and_then(Value::as_str).map(String::from) else { return };
            match req.get("subtype").and_then(Value::as_str) {
                Some("can_use_tool") => {}
                // MCP 服务要用户填点东西：不回话那个工具会一直挂着
                Some("elicitation") => {
                    let ask = ask::from_mcp(json!(rid), ask::Shape::Claude, &req);
                    return ask::open(ch, rid, None, "elicitation", ask);
                }
                // 认不出的请求照协议回「不支持」，别让 CLI 干等
                other => {
                    if let Ok(writer) = writer_of(ch) {
                        let _ = write_line(&writer, &unsupported_request(&rid, other.unwrap_or("")));
                    }
                    return;
                }
            }
            let input = req.get("input").cloned().unwrap_or(Value::Null);
            let suggestions = req.get("permission_suggestions").cloned().unwrap_or(Value::Null);
            let has_always = suggestions.as_array().is_some_and(|a| !a.is_empty());
            let name = req.get("tool_name").and_then(Value::as_str).unwrap_or("").to_string();
            if let Ok(mut st) = ch.claude.lock() {
                st.pending.insert(rid.clone(), (input.clone(), suggestions));
            }
            if let Ok(mut t) = ch.tracker.lock() {
                if has_always {
                    t.always_labels.insert(rid.clone(), "本会话都允许".into());
                }
                if name == "AskUserQuestion" {
                    if let Some(q) = input.get("questions").filter(|q| q.is_array()) {
                        t.native_questions.insert(rid.clone(), q.clone());
                    }
                }
            }
            let detail = req
                .get("description")
                .or_else(|| req.get("decision_reason"))
                .and_then(Value::as_str)
                .map(String::from);
            feed(
                ch,
                vec![ChannelEvent::ApprovalAsked {
                    request_id: Some(rid),
                    call_id: req.get("tool_use_id").and_then(Value::as_str).map(String::from),
                    name: Some(name),
                    input,
                    replyable: true,
                    detail,
                }],
            );
        }
        Some("control_response") => {
            if let Some(cmds) = msg.pointer("/response/response/commands") {
                let parsed = extract_commands(cmds);
                if !parsed.is_empty() {
                    feed(ch, vec![ChannelEvent::Commands(parsed)]);
                }
            }
            if let Some(rid) = msg.pointer("/response/request_id").and_then(Value::as_str) {
                let waiter = ch.claude.lock().ok().and_then(|mut st| st.waiters.remove(rid));
                if let Some(tx) = waiter {
                    let _ = tx.send(msg.clone());
                }
            }
        }
        Some("control_cancel_request") => {
            if let Some(rid) = msg.get("request_id").and_then(Value::as_str) {
                if let Ok(mut st) = ch.claude.lock() {
                    st.pending.remove(rid);
                }
                ask::withdraw(ch, rid);
                feed(ch, vec![ChannelEvent::ApprovalResolved { request_id: Some(rid.to_string()) }]);
            }
        }
        Some("result") => {
            if let Ok(mut st) = ch.claude.lock() {
                st.busy = false;
            }
            let mut events = result_events(msg);
            events.extend(extras::claude_cost(msg));
            if let Some(ev) = refresh_transcript(ch) {
                events.push(ev);
            }
            feed(ch, events);
        }
        _ => {
            let mut events = map_message(msg);
            events.extend(map_live_tool_patches(msg));
            if msg.get("type").and_then(Value::as_str) == Some("system") {
                events.extend(extras::claude_system(msg));
            }
            events.extend(extras::quota(crate::official_quota::claude_pushed_windows(msg)));
            if matches!(msg.get("type").and_then(Value::as_str), Some("assistant" | "user")) {
                if let Some(ev) = refresh_transcript(ch) {
                    events.push(ev);
                }
            }
            feed(ch, events);
        }
    }
}

fn refresh_transcript(ch: &Channel) -> Option<ChannelEvent> {
    let (sid, known) = {
        let st = ch.claude.lock().ok()?;
        (st.session.clone()?, st.transcript.is_some())
    };
    if known {
        return None;
    }
    let path = find_transcript(&sid)?;
    if let Ok(mut st) = ch.claude.lock() {
        st.transcript = Some(path.clone());
    }
    Some(ChannelEvent::Session { id: sid, path: Some(path), source: None })
}

/// 一轮的收尾：result 的 subtype / is_error → 回合结束原因（纯函数）
pub(crate) fn result_events(msg: &Value) -> Vec<ChannelEvent> {
    let subtype = msg.get("subtype").and_then(Value::as_str).unwrap_or("success");
    let is_error = msg.get("is_error").and_then(Value::as_bool) == Some(true);
    if subtype == "success" && !is_error {
        return vec![ChannelEvent::TurnEnd { reason: Some("end_turn".into()) }];
    }
    // 停下（interrupt）报 error_during_execution；其余（超轮数、出错）带原话
    let interrupted = subtype == "error_during_execution"
        && msg.get("result").and_then(Value::as_str).map_or(true, |r| r.is_empty() || r.to_lowercase().contains("interrupt"));
    if interrupted {
        return vec![ChannelEvent::TurnEnd { reason: Some("cancelled".into()) }];
    }
    let text = msg
        .get("result")
        .and_then(Value::as_str)
        .filter(|t| !t.is_empty())
        .map(crate::sessions::redact_sensitive_text)
        .unwrap_or_else(|| format!("这一轮没有完成（{subtype}）"));
    vec![ChannelEvent::TurnEnd { reason: Some("failed".into()) }, ChannelEvent::ErrorDetail(text)]
}

/// stream_event / assistant / user → 旁路事件（纯函数）
pub(crate) fn map_message(msg: &Value) -> Vec<ChannelEvent> {
    // 子 Agent 的消息（parent_tool_use_id 非空）一律不进主对话，含 stream_event 的增量正文与思考
    if msg.get("parent_tool_use_id").is_some_and(|v| !v.is_null()) {
        return Vec::new();
    }
    match msg.get("type").and_then(Value::as_str) {
        Some("stream_event") => {
            let ev = msg.get("event").unwrap_or(&Value::Null);
            match ev.get("type").and_then(Value::as_str) {
                Some("message_start") => vec![ChannelEvent::TextBreak],
                Some("content_block_start") => match ev.pointer("/content_block/type").and_then(Value::as_str) {
                    Some("thinking") => vec![ChannelEvent::ThinkingBreak],
                    Some("text") => vec![ChannelEvent::TextBreak],
                    _ => Vec::new(),
                },
                Some("content_block_delta") => {
                    let delta = ev.get("delta").unwrap_or(&Value::Null);
                    match delta.get("type").and_then(Value::as_str) {
                        Some("text_delta") => delta
                            .get("text")
                            .and_then(Value::as_str)
                            .map(|t| vec![ChannelEvent::TextDelta(t.to_string())])
                            .unwrap_or_default(),
                        Some("thinking_delta") => delta
                            .get("thinking")
                            .and_then(Value::as_str)
                            .map(|t| vec![ChannelEvent::ThinkingDelta(t.to_string())])
                            .unwrap_or_default(),
                        _ => Vec::new(),
                    }
                }
                _ => Vec::new(),
            }
        }
        Some("assistant") => msg
            .pointer("/message/content")
            .and_then(Value::as_array)
            .map(|blocks| {
                blocks
                    .iter()
                    .filter(|b| b.get("type").and_then(Value::as_str) == Some("tool_use"))
                    .map(|b| ChannelEvent::ToolStart {
                        call_id: b.get("id").and_then(Value::as_str).map(String::from),
                        name: b.get("name").and_then(Value::as_str).unwrap_or("tool").to_string(),
                        input: b.get("input").cloned().unwrap_or(Value::Null),
                    })
                    .collect()
            })
            .unwrap_or_default(),
        Some("user") => msg
            .pointer("/message/content")
            .and_then(Value::as_array)
            .map(|blocks| {
                blocks
                    .iter()
                    .filter(|b| b.get("type").and_then(Value::as_str) == Some("tool_result"))
                    .map(|b| ChannelEvent::ToolEnd {
                        call_id: b.get("tool_use_id").and_then(Value::as_str).map(String::from),
                    })
                    .collect()
            })
            .unwrap_or_default(),
        _ => Vec::new(),
    }
}

fn extract_claude_tool_result_text(block: &Value) -> Option<String> {
    let content = block.get("content")?;
    if let Some(s) = content.as_str() {
        return (!s.trim().is_empty()).then(|| s.to_string());
    }
    if let Some(arr) = content.as_array() {
        let mut parts = Vec::new();
        for item in arr {
            if let Some(t) = item.get("text").and_then(Value::as_str) {
                if !t.trim().is_empty() {
                    parts.push(t);
                }
            }
        }
        if !parts.is_empty() {
            return Some(parts.join("\n"));
        }
    }
    None
}

/// 从 Claude 原生消息提取活跃回合实时工具补丁（主会话工具结果输出/失败状态 + 子 Agent 工具进展，不污染主回复正文）
pub(crate) fn map_live_tool_patches(msg: &Value) -> Vec<ChannelEvent> {
    let parent_id = msg
        .get("parent_tool_use_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    match msg.get("type").and_then(Value::as_str) {
        Some("assistant") if parent_id.is_some() => msg
            .pointer("/message/content")
            .and_then(Value::as_array)
            .map(|blocks| {
                blocks
                    .iter()
                    .filter(|b| b.get("type").and_then(Value::as_str) == Some("tool_use"))
                    .filter_map(|b| {
                        let call_id = b.get("id").and_then(Value::as_str)?.to_string();
                        Some(ChannelEvent::LiveToolPatch {
                            call_id,
                            parent_id: parent_id.clone(),
                            name: b.get("name").and_then(Value::as_str).map(String::from),
                            input: Some(b.get("input").cloned().unwrap_or(Value::Null)),
                            status: Some("running"),
                            output_delta: None,
                            diff: None,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default(),
        Some("user") => msg
            .pointer("/message/content")
            .and_then(Value::as_array)
            .map(|blocks| {
                blocks
                    .iter()
                    .filter(|b| b.get("type").and_then(Value::as_str) == Some("tool_result"))
                    .filter_map(|b| {
                        let call_id = b.get("tool_use_id").and_then(Value::as_str)?.to_string();
                        let is_err = b.get("is_error").and_then(Value::as_bool) == Some(true);
                        let output_delta = extract_claude_tool_result_text(b);
                        if parent_id.is_none() && !is_err && output_delta.is_none() {
                            return None;
                        }
                        Some(ChannelEvent::LiveToolPatch {
                            call_id,
                            parent_id: parent_id.clone(),
                            name: None,
                            input: None,
                            status: Some(if is_err { "failed" } else { "completed" }),
                            output_delta,
                            diff: None,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default(),
        _ => Vec::new(),
    }
}

/// 「本会话都允许」：建议规则的落点一律改成 session，只在这段会话里生效、不写任何设置文件（纯函数）
pub(crate) fn session_only(suggestions: &Value) -> Value {
    let Some(list) = suggestions.as_array() else { return json!([]) };
    Value::Array(
        list.iter()
            .map(|s| {
                let mut s = s.clone();
                if let Some(o) = s.as_object_mut() {
                    o.insert("destination".into(), json!("session"));
                }
                s
            })
            .collect(),
    )
}

/// 回 can_use_tool 的那一条（纯函数）：answers 是提问表单的答案（题目 → 选项），合进 updatedInput；
/// message 是拒绝时交给模型的话（计划卡「接着改方案」写的意见）
pub(crate) fn permission_reply(
    request_id: &str,
    decision: &str,
    input: &Value,
    suggestions: &Value,
    answers: Option<&Value>,
    message: Option<&str>,
) -> Value {
    let response = if decision == "deny" {
        let text = message.map(str::trim).filter(|m| !m.is_empty()).unwrap_or("用户在 Mesa 里拒绝了这一步");
        json!({ "behavior": "deny", "message": text })
    } else {
        let mut updated = input.clone();
        if let (Some(a), Some(o)) = (answers.filter(|a| a.is_object()), updated.as_object_mut()) {
            o.insert("answers".into(), a.clone());
        }
        let mut r = json!({ "behavior": "allow", "updatedInput": updated });
        if decision == "allow_always" {
            r["updatedPermissions"] = session_only(suggestions);
        }
        r
    };
    json!({ "type": "control_response", "response": { "subtype": "success", "request_id": request_id, "response": response } })
}

pub(crate) fn reply(
    ch: &Channel,
    request_id: &str,
    decision: &str,
    answers: Option<&Value>,
    message: Option<&str>,
) -> Result<(), String> {
    let writer = writer_of(ch)?;
    let (input, suggestions) = ch
        .claude
        .lock()
        .map_err(|_| "实时通道已关闭")?
        .pending
        .remove(request_id)
        .ok_or("这条请求已经处理过了")?;
    write_line(&writer, &permission_reply(request_id, decision, &input, &suggestions, answers, message))?;
    feed(ch, vec![ChannelEvent::ApprovalResolved { request_id: Some(request_id.to_string()) }]);
    Ok(())
}

/// 构造 Claude 原生 `user` 消息的 content：无有效图片时保持纯字符串，有图片时组装 Anthropic image + text 块数组
pub(crate) fn build_claude_user_content(text: &str, images: &[PromptImage]) -> Value {
    if images.is_empty() {
        return Value::String(text.to_string());
    }
    let mut blocks: Vec<Value> = images
        .iter()
        .map(|img| {
            json!({
                "type": "image",
                "source": {
                    "type": "base64",
                    "media_type": img.mime,
                    "data": img.data_b64,
                }
            })
        })
        .collect();
    blocks.push(json!({ "type": "text", "text": text }));
    Value::Array(blocks)
}

/// 发一句：这一轮还在跑也能发（Claude 在这一轮里接着处理排着的话，result 只来一次）
pub(crate) fn send(ch: &Channel, text: &str) -> Result<(), String> {
    let writer = writer_of(ch)?;
    let (sid, cwd) = {
        let st = ch.claude.lock().map_err(|_| "实时通道已关闭")?;
        (st.session.clone().unwrap_or_default(), st.cwd.clone())
    };
    let images = extract_prompt_images(text, (!cwd.is_empty()).then_some(cwd.as_str()));
    let content = build_claude_user_content(text, &images);
    let msg = json!({
        "type": "user",
        "message": { "role": "user", "content": content },
        "parent_tool_use_id": null,
        "session_id": sid,
    });
    write_line(&writer, &msg)?;
    let was_busy = ch.claude.lock().map(|mut st| std::mem::replace(&mut st.busy, true)).unwrap_or(false);
    if !was_busy {
        feed(ch, vec![ChannelEvent::TurnStart]);
    }
    Ok(())
}

pub(crate) fn cancel(ch: &Channel) -> Result<(), String> {
    let writer = writer_of(ch)?;
    let (_, msg) = next_request(ch, json!({ "subtype": "interrupt" }));
    write_line(&writer, &msg)?;
    // 挂着的 can_use_tool 也要回包（拒绝）：只在本地清掉的话，CLI 那头的审批请求一直没有下文
    let stale: Vec<(String, Value)> = ch
        .claude
        .lock()
        .map(|mut s| s.pending.drain().map(|(k, (input, _))| (k, input)).collect())
        .unwrap_or_default();
    for (rid, input) in &stale {
        let deny = permission_reply(rid, "deny", input, &Value::Null, None, Some("用户在 Mesa 里停下了这一轮"));
        let _ = write_line(&writer, &deny);
    }
    feed(ch, stale.into_iter().map(|(k, _)| ChannelEvent::ApprovalResolved { request_id: Some(k) }).collect());
    ask::cancel_all(ch);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_id_comes_from_launch_args() {
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(session_from_args(&a(&["--settings", "x", "--session-id", "s1"])).as_deref(), Some("s1"));
        assert_eq!(session_from_args(&a(&["--resume", "s2", "--model", "m"])).as_deref(), Some("s2"));
        // 原生分叉同时带 -r <原会话> --fork-session --session-id <新会话>：必须认新会话 id，不能锁回原对话
        assert_eq!(
            session_from_args(&a(&["-r", "orig-1", "--fork-session", "--session-id", "fork-2"])).as_deref(),
            Some("fork-2"),
        );
        assert_eq!(session_from_args(&a(&["--model", "m"])), None);
    }

    #[test]
    fn stream_json_messages_map_to_channel_events() {
        let ev = map_message(&json!({"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"第一行"}}}));
        assert!(matches!(&ev[..], [ChannelEvent::TextDelta(t)] if t == "第一行"));
        let ev = map_message(&json!({"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"想"}}}));
        assert!(matches!(&ev[..], [ChannelEvent::ThinkingDelta(t)] if t == "想"));
        let ev = map_message(&json!({"type":"assistant","parent_tool_use_id":null,"message":{"content":[
            {"type":"text","text":"先跑一下"},{"type":"tool_use","id":"toolu_1","name":"Bash","input":{"command":"ls"}}]}}));
        assert!(matches!(&ev[..], [ChannelEvent::ToolStart { call_id, name, input }]
            if call_id.as_deref() == Some("toolu_1") && name == "Bash" && input["command"] == "ls"));
        let ev = map_message(&json!({"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"toolu_1","content":"ok"}]}}));
        assert!(matches!(&ev[..], [ChannelEvent::ToolEnd { call_id }] if call_id.as_deref() == Some("toolu_1")));
        // 子 Agent 的消息与流式增量一律不进主对话
        assert!(map_message(&json!({"type":"assistant","parent_tool_use_id":"toolu_9","message":{"content":[{"type":"tool_use","id":"x","name":"Read","input":{}}]}})).is_empty());
        assert!(map_message(&json!({"type":"stream_event","parent_tool_use_id":"toolu_9","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"子代理正文"}}})).is_empty());
        assert!(map_message(&json!({"type":"stream_event","parent_tool_use_id":"toolu_9","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"子代理思考"}}})).is_empty());
        // message_start 与 content_block_start 正确分段 / 切新思考
        assert_eq!(map_message(&json!({"type":"stream_event","event":{"type":"message_start"}})), vec![ChannelEvent::TextBreak]);
        assert_eq!(
            map_message(&json!({"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"thinking"}}})),
            vec![ChannelEvent::ThinkingBreak],
        );
        assert_eq!(
            map_message(&json!({"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"text"}}})),
            vec![ChannelEvent::TextBreak],
        );
    }

    #[test]
    fn result_ends_turn_as_done_cancelled_or_failed() {
        assert!(matches!(&result_events(&json!({"type":"result","subtype":"success","is_error":false,"result":"done"}))[..],
            [ChannelEvent::TurnEnd { reason }] if reason.as_deref() == Some("end_turn")));
        assert!(matches!(&result_events(&json!({"type":"result","subtype":"error_during_execution","is_error":true}))[..],
            [ChannelEvent::TurnEnd { reason }] if reason.as_deref() == Some("cancelled")));
        let ev = result_events(&json!({"type":"result","subtype":"success","is_error":true,"result":"API Error: 401 sk-live-secret-987654321"}));
        assert!(matches!(&ev[0], ChannelEvent::TurnEnd { reason } if reason.as_deref() == Some("failed")));
        assert!(matches!(&ev[1], ChannelEvent::ErrorDetail(m) if !m.contains("987654321")));
    }

    #[test]
    fn permission_reply_shapes_allow_deny_always_and_answers() {
        let input = json!({"command":"echo mesa > a.txt"});
        let sugg = json!([{"type":"addRules","rules":[{"toolName":"Bash","ruleContent":"echo mesa *"}],"behavior":"allow","destination":"localSettings"}]);
        let r = permission_reply("r1", "allow", &input, &sugg, None, None);
        assert_eq!(r["response"]["request_id"], "r1");
        assert_eq!(r["response"]["response"]["behavior"], "allow");
        assert_eq!(r["response"]["response"]["updatedInput"], input);
        assert!(r["response"]["response"].get("updatedPermissions").is_none());
        // 本会话都允许：不写 localSettings
        let r = permission_reply("r1", "allow_always", &input, &sugg, None, None);
        assert_eq!(r["response"]["response"]["updatedPermissions"][0]["destination"], "session");
        let r = permission_reply("r1", "deny", &input, &sugg, None, None);
        assert_eq!(r["response"]["response"]["behavior"], "deny");
        // 计划卡「接着改方案」：意见原样交给模型
        let r = permission_reply("r1", "deny", &input, &sugg, None, Some("第二步改成先备份"));
        assert_eq!(r["response"]["response"]["message"], "第二步改成先备份");
        // 提问表单：答案合进 updatedInput
        let ask = json!({"questions":[{"question":"颜色？","options":[{"label":"红"},{"label":"绿"}]}]});
        let r = permission_reply("r2", "allow", &ask, &Value::Null, Some(&json!({"颜色？":"绿"})), None);
        assert_eq!(r["response"]["response"]["updatedInput"]["answers"]["颜色？"], "绿");
        assert_eq!(r["response"]["response"]["updatedInput"]["questions"], ask["questions"]);
    }

    #[test]
    fn hot_permission_modes_match_verified_claude_behavior() {
        assert_eq!(mode_for_tier("ask"), Some("default"));
        assert_eq!(mode_for_tier("auto"), Some("auto"));
        assert_eq!(mode_for_tier("discuss"), Some("plan"));
        // bypassPermissions 未带 --dangerously-skip-permissions 启动会被拒，不走热切
        assert_eq!(mode_for_tier("full"), None);
        // 2.1.335+ 仅在 default 被明确拒答时回落 manual
        assert_eq!(fallback_mode_for_tier("ask"), Some("manual"));
        assert_eq!(fallback_mode_for_tier("auto"), None);
        assert_eq!(fallback_mode_for_tier("discuss"), None);
        assert_eq!(fallback_mode_for_tier("full"), None);
    }

    #[test]
    fn init_response_error_extracts_and_redacts_failure() {
        let ok = json!({"type":"control_response","response":{"subtype":"success","request_id":"mesa-1"}});
        assert_eq!(init_response_error(&ok, "mesa-1"), None);
        let other_id = json!({"type":"control_response","response":{"subtype":"error","request_id":"mesa-2","error":"boom"}});
        assert_eq!(init_response_error(&other_id, "mesa-1"), None);
        let err = json!({"type":"control_response","response":{"subtype":"error","request_id":"mesa-1","error":"bad key sk-live-secret-987654321"}});
        let msg = init_response_error(&err, "mesa-1").expect("应识别 initialize 失败");
        assert!(!msg.contains("987654321"));
    }

    #[test]
    fn native_config_dto_reports_inline_model_switch_and_trims_model() {
        let info = json!({ "models": [{ "value": "opus", "resolvedModel": "claude-opus-5-6", "supportedEffortLevels": ["low", "max"] }] });
        let known = native_config_dto(Some("claude-opus-5-6[1m]".into()), &info, None);
        assert_eq!((known.can_set_effort, known.effort_options), (true, vec!["default".to_string(), "low".into(), "max".into()]));
        let dto = native_config_dto(Some(" claude-sonnet-4-5 ".into()), &info, None);
        assert_eq!(dto.model.as_deref(), Some("claude-sonnet-4-5"));
        assert!(dto.can_set_model);
        assert!(dto.models.is_empty());
        assert!(!dto.can_set_effort);
        let empty = native_config_dto(Some("   ".into()), &info, None);
        assert_eq!(empty.model, None);
        assert!(empty.can_set_model);
    }

    #[test]
    fn extract_commands_parses_init_strings_and_initialize_objects() {
        let from_init = extract_commands(&json!(["compact", "/review", "COMPACT", "__remote-workflow", ""]));
        assert_eq!(from_init.len(), 2);
        assert_eq!(from_init[0].name, "compact");
        assert_eq!(from_init[1].name, "review");

        let from_ctrl = extract_commands(&json!([
            { "name": "cost", "description": "Show cost sk-live-secret-123456789", "argumentHint": "[detail]" },
            { "name": "/init", "description": "Initialize CLAUDE.md" }
        ]));
        assert_eq!(from_ctrl.len(), 2);
        assert_eq!(from_ctrl[0].name, "cost");
        assert!(!from_ctrl[0].description.as_deref().unwrap_or("").contains("123456789"));
        assert_eq!(from_ctrl[0].input_hint.as_deref(), Some("[detail]"));
        assert_eq!(from_ctrl[1].name, "init");
    }

    #[test]
    fn map_live_tool_patches_captures_main_tool_output_and_subagent_steps() {
        let main_res = map_live_tool_patches(&json!({
            "type": "user",
            "parent_tool_use_id": null,
            "message": { "content": [{ "type": "tool_result", "tool_use_id": "t1", "is_error": true, "content": "exit code 1" }] }
        }));
        assert!(matches!(
            &main_res[..],
            [ChannelEvent::LiveToolPatch { call_id, parent_id: None, status: Some("failed"), output_delta, .. }]
                if call_id == "t1" && output_delta.as_deref() == Some("exit code 1")
        ));

        let sub_use = map_live_tool_patches(&json!({
            "type": "assistant",
            "parent_tool_use_id": "task_1",
            "message": { "content": [{ "type": "tool_use", "id": "sub_1", "name": "Read", "input": { "file_path": "a.rs" } }] }
        }));
        assert!(matches!(
            &sub_use[..],
            [ChannelEvent::LiveToolPatch { call_id, parent_id, name, status: Some("running"), .. }]
                if call_id == "sub_1" && parent_id.as_deref() == Some("task_1") && name.as_deref() == Some("Read")
        ));

        let sub_res = map_live_tool_patches(&json!({
            "type": "user",
            "parent_tool_use_id": "task_1",
            "message": { "content": [{ "type": "tool_result", "tool_use_id": "sub_1", "content": [{ "type": "text", "text": "file body" }] }] }
        }));
        assert!(matches!(
            &sub_res[..],
            [ChannelEvent::LiveToolPatch { call_id, parent_id, status: Some("completed"), output_delta, .. }]
                if call_id == "sub_1" && parent_id.as_deref() == Some("task_1") && output_delta.as_deref() == Some("file body")
        ));
    }

    #[test]
    fn build_claude_user_content_keeps_plain_string_or_wraps_image_blocks() {
        assert_eq!(build_claude_user_content("你好", &[]), json!("你好"));
        let imgs = vec![PromptImage { mime: "image/png", data_b64: "AAAA".into() }];
        let v = build_claude_user_content("/tmp/a.png\n看这张图", &imgs);
        assert_eq!(v[0]["type"], "image");
        assert_eq!(v[0]["source"]["type"], "base64");
        assert_eq!(v[0]["source"]["media_type"], "image/png");
        assert_eq!(v[0]["source"]["data"], "AAAA");
        assert_eq!(v[1], json!({ "type": "text", "text": "/tmp/a.png\n看这张图" }));
    }

    #[test]
    fn extract_init_mcp_events_maps_claude_mcp_statuses() {
        let evs = extract_init_mcp_events(&json!([
            { "name": "zotero", "status": "connected" },
            { "name": "broken", "status": "needs-auth" },
            { "name": "booting", "status": "connecting" },
            { "name": "off", "status": "disabled" }
        ]));
        assert_eq!(evs.len(), 4);
        assert!(matches!(&evs[0], ChannelEvent::McpStartup { name, status: "ready" } if name == "zotero"));
        assert!(matches!(&evs[1], ChannelEvent::McpStartup { name, status: "failed" } if name == "broken"));
        assert!(matches!(&evs[2], ChannelEvent::McpStartup { name, status: "starting" } if name == "booting"));
        assert!(matches!(&evs[3], ChannelEvent::McpStartup { name, status: "cancelled" } if name == "off"));
    }
}
