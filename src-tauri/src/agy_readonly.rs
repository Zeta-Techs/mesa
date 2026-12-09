//! Antigravity CLI（`agy`）官方账号物理只读核查通道（ACP 协议）。
//!
//! 2026-12-09 在 `agy 1.5.27` 实机验证：
//! - `agy -p` 非交互模式无法通过参数限制写文件或命令执行，因此 `ai::inspect_readonly_args("agy")` 维持 `None`；
//! - `agy acp` 在 `default` 模式（不传 `--dangerously-skip-permissions`、不切 `plan` 免在 `brain/` 落 `implementation_plan.md`）下：
//!   读取/搜索/列目录工具直接执行，而任何写文件（`edit`）或执行命令（`execute`）都会向宿主发出 `session/request_permission`；
//! - 宿主挂接空 `mcpServers: []` 并对**所有** `session/request_permission` 强硬回绝（fail-closed：选 `reject_once`/`deny`，无拒绝项回 `cancelled`），
//!   实测文件与命令零写入且官方 Google 登录凭证原封不动。

use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
use std::io::{BufReader, Read, Write};
use std::path::Path;
use std::process::Stdio;
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use crate::agents::LaunchPlan;
use crate::profiles::Profile;

const MAX_IMAGE_COUNT: usize = 4;
const MAX_IMAGE_BYTES: u64 = 10 * 1024 * 1024;

/// 构造 `agy acp` 只读核查命令行参数：
/// - 始终以 `acp` 起步，**严禁**透传 `--dangerously-skip-permissions` / `-y` / `--yolo` / `--mode`；
/// - 保留多官方账号隔离所需的 `--gemini_dir` / `--app_data_dir` 与 `--sandbox`；
/// - 将 `extra_dirs`（附图目录、活跃分支工作树等）去重并入 `--add-dir`。
pub(crate) fn build_agy_readonly_cli_args(plan_args: &[String], extra_dirs: &[String]) -> Vec<String> {
    let mut out = vec!["acp".to_string()];
    if plan_args.iter().any(|a| a == "--sandbox") {
        out.push("--sandbox".into());
    }
    let mut push_pair = |flag: &str, val: Option<String>| {
        if let Some(v) = val.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
            out.push(flag.to_string());
            out.push(v);
        }
    };
    push_pair("--gemini_dir", flag_value(plan_args, &["--gemini_dir", "--gemini-dir"]));
    push_pair("--app_data_dir", flag_value(plan_args, &["--app_data_dir", "--app-data-dir"]));

    let mut seen_dirs: Vec<String> = Vec::new();
    let mut add_dir = |raw: &str| {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return;
        }
        if seen_dirs.iter().any(|d| d == trimmed) {
            return;
        }
        seen_dirs.push(trimmed.to_string());
        out.push("--add-dir".into());
        out.push(trimmed.to_string());
    };
    for (i, a) in plan_args.iter().enumerate() {
        if a == "--add-dir" {
            if let Some(v) = plan_args.get(i + 1) {
                add_dir(v);
            }
        } else if let Some(v) = a.strip_prefix("--add-dir=") {
            add_dir(v);
        }
    }
    for d in extra_dirs {
        add_dir(d);
    }
    out
}

fn flag_value(args: &[String], names: &[&str]) -> Option<String> {
    for (i, a) in args.iter().enumerate() {
        for name in names {
            if a == name {
                return args.get(i + 1).cloned();
            }
            if let Some(rest) = a.strip_prefix(name).and_then(|s| s.strip_prefix('=')) {
                return Some(rest.to_string());
            }
        }
    }
    None
}

/// 物理只读硬拦截：对 `agy acp` 发来的任何 `session/request_permission` 一律拒绝，绝不返回 allow。
pub(crate) fn agy_readonly_permission_reply(params: &Value) -> Value {
    let options = params.get("options").and_then(Value::as_array);
    if let Some(arr) = options {
        for want_kind in ["reject_once", "reject_always"] {
            if let Some(id) = arr.iter().find_map(|o| {
                (o.get("kind").and_then(Value::as_str) == Some(want_kind))
                    .then(|| o.get("optionId").and_then(Value::as_str))
                    .flatten()
            }) {
                return json!({ "outcome": { "outcome": "selected", "optionId": id } });
            }
        }
        if let Some(id) = arr.iter().find_map(|o| {
            let id = o.get("optionId").and_then(Value::as_str)?;
            let low = id.to_ascii_lowercase();
            (low == "deny" || low == "reject" || low == "cancel" || low.starts_with("reject_"))
                .then_some(id)
        }) {
            return json!({ "outcome": { "outcome": "selected", "optionId": id } });
        }
    }
    json!({ "outcome": { "outcome": "cancelled" } })
}

fn acp_rpc_error(msg: &Value) -> Option<String> {
    let err = msg.get("error")?;
    if err.is_null() {
        return None;
    }
    if let Some(s) = err.as_str() {
        return Some(s.to_string());
    }
    let message = err
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("Antigravity ACP 调用失败");
    let data = err.get("data").and_then(|d| {
        d.as_str()
            .map(str::to_string)
            .or_else(|| d.get("details").and_then(Value::as_str).map(str::to_string))
    });
    Some(match data {
        Some(d) if !d.is_empty() && d != message => format!("{message}（{d}）"),
        _ => message.to_string(),
    })
}

fn config_params(protocol: u64, sid: &str, config_id: &str, value: &str) -> Value {
    let mut p = json!({ "sessionId": sid, "configId": config_id, "value": value });
    if protocol >= 2 {
        p["type"] = json!("id");
    }
    p
}

/// 展平 configOptions[].options（兼容扁平数组与分组 options 嵌套）
fn flatten_option_values(opt: &Value) -> Vec<String> {
    let mut out = Vec::new();
    let Some(arr) = opt.get("options").and_then(Value::as_array) else {
        return out;
    };
    for item in arr {
        if let Some(v) = item.get("value").and_then(Value::as_str) {
            out.push(v.to_string());
        } else if let Some(sub) = item.get("options").and_then(Value::as_array) {
            for s in sub {
                if let Some(v) = s.get("value").and_then(Value::as_str) {
                    out.push(v.to_string());
                }
            }
        }
    }
    out
}

fn agy_tool_name_and_input(update: &Value) -> (String, Value) {
    let raw = update
        .pointer("/_meta/toolName")
        .or_else(|| update.get("name"))
        .or_else(|| update.get("title"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let kind = update.get("kind").and_then(Value::as_str).unwrap_or("").trim();
    let low = raw.to_ascii_lowercase();
    let name = if low.contains("read") || low.contains("view_file") || kind == "read" {
        "read"
    } else if low.contains("grep") || low.contains("search") || kind == "search" {
        "grep"
    } else if low.contains("glob") || low.contains("find_by_name") || low.contains("list_dir") {
        "glob"
    } else {
        raw
    };
    let mut input = update
        .get("rawInput")
        .filter(|v| !v.is_null())
        .cloned()
        .unwrap_or(Value::Null);
    if input.is_null() && !raw.is_empty() {
        if let Some(rest) = raw
            .strip_prefix("Read ")
            .or_else(|| raw.strip_prefix("File "))
            .or_else(|| raw.strip_prefix("Search "))
        {
            let trimmed = rest.trim();
            if !trimmed.is_empty() {
                input = json!({ "path": trimmed, "pattern": trimmed });
            }
        }
    }
    (name.to_string(), input)
}

pub(crate) fn encode_images(images: &[String]) -> Vec<(&'static str, String)> {
    use base64::Engine;
    let mut out = Vec::new();
    for path in images.iter().take(MAX_IMAGE_COUNT) {
        let p = Path::new(path);
        let mime = match p
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .as_deref()
        {
            Some("png") => "image/png",
            Some("jpg" | "jpeg") => "image/jpeg",
            Some("gif") => "image/gif",
            Some("webp") => "image/webp",
            _ => continue,
        };
        let Ok(meta) = fs::metadata(p) else { continue };
        if meta.len() == 0 || meta.len() > MAX_IMAGE_BYTES {
            continue;
        }
        let Ok(bytes) = fs::read(p) else { continue };
        out.push((mime, base64::engine::general_purpose::STANDARD.encode(&bytes)));
    }
    out
}

struct AgyReadonlyProtocolReq<'a> {
    project_root: &'a Path,
    extra_dirs: &'a [String],
    prompt: &'a str,
    selected_model: Option<&'a str>,
    effort: Option<&'a str>,
    images: &'a [String],
    total_cap: Duration,
    idle_cap: Duration,
}

fn send_req(
    next_id: &mut i64,
    write_msg: &mut dyn FnMut(&Value) -> Result<(), String>,
    method: &str,
    params: Value,
) -> Result<i64, String> {
    *next_id += 1;
    let id = *next_id;
    write_msg(&json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params
    }))?;
    Ok(id)
}

#[allow(clippy::too_many_arguments)]
fn wait_reply(
    rx: &mpsc::Receiver<Option<Value>>,
    write_msg: &mut dyn FnMut(&Value) -> Result<(), String>,
    is_cancelled: &dyn Fn() -> bool,
    idle_ms: &dyn Fn() -> u64,
    started: Instant,
    total_cap: Duration,
    idle_cap: Duration,
    target_id: i64,
    cancel_sid: Option<&str>,
    collect_stream: bool,
    stream: &mut crate::project_assistant::StreamState,
    seen_tool_calls: &mut HashSet<String>,
    on_line: &mut Option<&mut dyn FnMut(&str)>,
) -> Result<Value, String> {
    loop {
        if is_cancelled() {
            if let Some(sid) = cancel_sid {
                let _ = write_msg(&json!({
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
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Ok(None) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                return if is_cancelled() {
                    Err("已取消".into())
                } else {
                    Err("Antigravity ACP 进程意外退出".into())
                };
            }
            Ok(Some(msg)) => {
                if msg.get("method").and_then(Value::as_str).is_some() && msg.get("id").is_some() {
                    let id = msg.get("id").cloned().unwrap_or(Value::Null);
                    let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
                    if method == "session/request_permission" {
                        let reply =
                            agy_readonly_permission_reply(msg.get("params").unwrap_or(&Value::Null));
                        let _ = write_msg(&json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": reply
                        }));
                    } else {
                        let _ = write_msg(&json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "error": { "code": -32601, "message": format!("unsupported method: {method}") }
                        }));
                    }
                    continue;
                }
                if collect_stream && msg.get("method").and_then(Value::as_str) == Some("session/update") {
                    if let Some(update) = msg.pointer("/params/update") {
                        match update.get("sessionUpdate").and_then(Value::as_str) {
                            Some("agent_message_chunk") => {
                                let delta = update
                                    .pointer("/content/text")
                                    .or_else(|| update.get("text"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("");
                                if let Some(u) = stream.push_acp_text(delta) {
                                    if let Some(cb) = on_line.as_deref_mut() {
                                        cb(&crate::direct_agent::stream_update_compat_line(&u));
                                    }
                                }
                            }
                            Some("tool_call") => {
                                let call_id =
                                    update.get("toolCallId").and_then(Value::as_str).unwrap_or("");
                                if !call_id.is_empty() {
                                    seen_tool_calls.insert(call_id.to_string());
                                }
                                let (name, input) = agy_tool_name_and_input(update);
                                if let Some(u) = stream.push_acp_tool(&name, &input) {
                                    if let Some(cb) = on_line.as_deref_mut() {
                                        cb(&crate::direct_agent::stream_update_compat_line(&u));
                                    }
                                }
                            }
                            Some("tool_call_update") => {
                                let call_id =
                                    update.get("toolCallId").and_then(Value::as_str).unwrap_or("");
                                if call_id.is_empty() || !seen_tool_calls.contains(call_id) {
                                    let (name, input) = agy_tool_name_and_input(update);
                                    if !name.is_empty() {
                                        if !call_id.is_empty() {
                                            seen_tool_calls.insert(call_id.to_string());
                                        }
                                        if let Some(u) = stream.push_acp_tool(&name, &input) {
                                            if let Some(cb) = on_line.as_deref_mut() {
                                                cb(&crate::direct_agent::stream_update_compat_line(&u));
                                            }
                                        }
                                    }
                                }
                            }
                            _ => {}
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

#[allow(clippy::too_many_arguments)]
fn run_agy_readonly_protocol(
    req: &AgyReadonlyProtocolReq<'_>,
    rx: &mpsc::Receiver<Option<Value>>,
    write_msg: &mut dyn FnMut(&Value) -> Result<(), String>,
    is_cancelled: &dyn Fn() -> bool,
    idle_ms: &dyn Fn() -> u64,
    on_session_opened: &mut dyn FnMut(&str),
    mut on_line: Option<&mut dyn FnMut(&str)>,
) -> Result<String, String> {
    let started = Instant::now();
    let clean_cwd = crate::paths::strip_verbatim(req.project_root.to_path_buf())
        .to_string_lossy()
        .into_owned();
    let mut stream = crate::project_assistant::StreamState::new(clean_cwd.clone());
    let mut seen_tool_calls = HashSet::new();
    let mut next_id: i64 = 0;

    // 1. initialize
    let init_id = send_req(
        &mut next_id,
        write_msg,
        "initialize",
        json!({
            "protocolVersion": 1,
            "clientCapabilities": {
                "fs": { "readTextFile": false, "writeTextFile": false },
                "terminal": false
            },
            "clientInfo": {
                "name": "mesa-readonly",
                "version": env!("CARGO_PKG_VERSION")
            }
        }),
    )?;
    let init_reply = wait_reply(
        rx,
        write_msg,
        is_cancelled,
        idle_ms,
        started,
        req.total_cap,
        req.idle_cap,
        init_id,
        None,
        false,
        &mut stream,
        &mut seen_tool_calls,
        &mut on_line,
    )?;
    if let Some(err) = acp_rpc_error(&init_reply) {
        return Err(format!("Antigravity ACP 初始化失败：{err}"));
    }
    let protocol = init_reply
        .pointer("/result/protocolVersion")
        .and_then(Value::as_u64)
        .unwrap_or(1);
    let supports_image = init_reply
        .pointer("/result/agentCapabilities/promptCapabilities/image")
        .or_else(|| init_reply.pointer("/result/capabilities/prompt/image"))
        .and_then(Value::as_bool)
        == Some(true);

    // 2. session/new（零 MCP，保持 default 交互审批模式由宿主硬拒一切写操作）
    let new_id = send_req(
        &mut next_id,
        write_msg,
        "session/new",
        json!({
            "cwd": clean_cwd,
            "mcpServers": []
        }),
    )?;
    let opened = wait_reply(
        rx,
        write_msg,
        is_cancelled,
        idle_ms,
        started,
        req.total_cap,
        req.idle_cap,
        new_id,
        None,
        false,
        &mut stream,
        &mut seen_tool_calls,
        &mut on_line,
    )?;
    if let Some(err) = acp_rpc_error(&opened) {
        return Err(format!("Antigravity ACP 创建会话失败：{err}"));
    }
    let sid = opened
        .pointer("/result/sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or("Antigravity ACP 未返回 sessionId")?
        .to_string();
    on_session_opened(&sid);

    // 3. 模型核对：若会话可选列表含 Mesa 选定模型且当前不同则就地切换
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
            let offered = flatten_option_values(opt);
            if let Some(exact) = offered.iter().find(|v| v.eq_ignore_ascii_case(want)) {
                if !cur.eq_ignore_ascii_case(exact) {
                    let cid = opt
                        .get("configId")
                        .or_else(|| opt.get("id"))
                        .and_then(Value::as_str)
                        .unwrap_or("model");
                    let mid = send_req(
                        &mut next_id,
                        write_msg,
                        "session/set_config_option",
                        config_params(protocol, &sid, cid, exact),
                    )?;
                    let _ = wait_reply(
                        rx,
                        write_msg,
                        is_cancelled,
                        idle_ms,
                        started,
                        req.total_cap,
                        req.idle_cap,
                        mid,
                        None,
                        false,
                        &mut stream,
                        &mut seen_tool_calls,
                        &mut on_line,
                    );
                }
            }
        } else if let Some(models) = opened.pointer("/result/models") {
            let cur = models.get("currentModelId").and_then(Value::as_str).unwrap_or("");
            let offered = models
                .get("availableModels")
                .and_then(Value::as_array)
                .is_some_and(|a| a.iter().any(|m| m.get("modelId").and_then(Value::as_str) == Some(want)));
            if cur != want && offered {
                let mid = send_req(
                    &mut next_id,
                    write_msg,
                    "session/set_model",
                    json!({ "sessionId": sid, "modelId": want }),
                )?;
                let _ = wait_reply(
                    rx,
                    write_msg,
                    is_cancelled,
                    idle_ms,
                    started,
                    req.total_cap,
                    req.idle_cap,
                    mid,
                    None,
                    false,
                    &mut stream,
                    &mut seen_tool_calls,
                    &mut on_line,
                );
            }
        }
    }

    // 4. 思考档核对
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
            let offered = flatten_option_values(opt);
            if let Some(mapped) = crate::chat_channel::resolve_acp_effort_value(cid, &offered, want_eff) {
                if !cur.eq_ignore_ascii_case(&mapped) {
                    let eid = send_req(
                        &mut next_id,
                        write_msg,
                        "session/set_config_option",
                        config_params(protocol, &sid, cid, &mapped),
                    )?;
                    let _ = wait_reply(
                        rx,
                        write_msg,
                        is_cancelled,
                        idle_ms,
                        started,
                        req.total_cap,
                        req.idle_cap,
                        eid,
                        None,
                        false,
                        &mut stream,
                        &mut seen_tool_calls,
                        &mut on_line,
                    );
                }
            }
        }
    }

    // 5. 拼装 prompt（支持多模态图片直传 + 额外只读目录提示）
    let encoded_images = if supports_image && !req.images.is_empty() {
        encode_images(req.images)
    } else {
        Vec::new()
    };
    let extra_note = if req.extra_dirs.is_empty() {
        String::new()
    } else {
        format!("[额外只读参考目录]\n{}\n\n", req.extra_dirs.join("\n"))
    };
    let full_prompt = format!("{extra_note}{}", req.prompt);
    let mut blocks: Vec<Value> = encoded_images
        .into_iter()
        .map(|(mime, data)| json!({ "type": "image", "mimeType": mime, "data": data }))
        .collect();
    blocks.push(json!({ "type": "text", "text": full_prompt }));

    let prompt_id = send_req(
        &mut next_id,
        write_msg,
        "session/prompt",
        json!({ "sessionId": sid, "prompt": blocks }),
    )?;
    let prompt_reply = wait_reply(
        rx,
        write_msg,
        is_cancelled,
        idle_ms,
        started,
        req.total_cap,
        req.idle_cap,
        prompt_id,
        Some(&sid),
        true,
        &mut stream,
        &mut seen_tool_calls,
        &mut on_line,
    )?;
    if let Some(err) = acp_rpc_error(&prompt_reply) {
        return Err(format!("Antigravity ACP 执行失败：{err}"));
    }
    if is_cancelled()
        || prompt_reply.pointer("/result/stopReason").and_then(Value::as_str) == Some("cancelled")
    {
        return Err("已取消".into());
    }
    let text = crate::sessions::redact_sensitive_text(stream.final_text().trim());
    if text.is_empty() {
        return Err("Antigravity ACP 未返回回答正文".into());
    }
    Ok(text)
}

/// 供 `ai::ai_inspect_readonly` 调度官方账号 `agy`：完成凭据校验、模型/思考档解析与启动计划生成后运行物理只读 ACP。
#[allow(clippy::too_many_arguments)]
pub(crate) fn inspect_readonly_with_profile(
    mut profile: Profile,
    requested_model: Option<&str>,
    preferred_model: Option<&str>,
    effort: Option<&str>,
    project_root: &Path,
    extra_dirs: &[String],
    prompt: &str,
    images: &[String],
    total_cap: Duration,
    idle_cap: Duration,
    on_line: Option<&mut dyn FnMut(&str)>,
    on_run_started: impl FnOnce(&str),
) -> Result<String, String> {
    let binary_path = crate::agents::resolve_profile_binary(&profile)?;
    let key = crate::profiles::get_key_for_profile(&profile)?;
    crate::agents::ensure_launch_credentials(&profile, key.as_deref())?;
    let want = requested_model.or(preferred_model);
    let selected = crate::ai::pick_listed_model(&profile.models, want).or_else(|| {
        want.map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    });
    if let Some(level) = effort.map(str::trim).filter(|s| !s.is_empty()) {
        profile.request_policy.reasoning_effort = Some(level.to_string());
    }
    crate::combo::apply_to_profile(&mut profile, selected.as_deref());
    crate::agents::validate_launch_compatibility(&profile, selected.as_deref())?;
    let plan = crate::agents::launch_plan(&profile, key, selected.as_deref())?;
    run_agy_acp_readonly_inspect(
        &profile,
        selected.as_deref(),
        &binary_path,
        &plan,
        project_root,
        extra_dirs,
        prompt,
        images,
        total_cap,
        idle_cap,
        on_line,
        on_run_started,
    )
}

/// 进程级物理只读执行入口（供 `ai::ai_inspect_readonly` 调度官方账号 `agy`）。
#[allow(clippy::too_many_arguments)]
fn run_agy_acp_readonly_inspect(
    profile: &Profile,
    selected: Option<&str>,
    binary_path: &Path,
    plan: &LaunchPlan,
    project_root: &Path,
    extra_dirs: &[String],
    prompt: &str,
    images: &[String],
    total_cap: Duration,
    idle_cap: Duration,
    on_line: Option<&mut dyn FnMut(&str)>,
    on_run_started: impl FnOnce(&str),
) -> Result<String, String> {
    #[cfg(windows)]
    type SpawnedChild = crate::process::TrackedChild;
    #[cfg(not(windows))]
    type SpawnedChild = std::process::Child;

    struct AgyChildGuard {
        pid: u32,
        child: SpawnedChild,
        reaped: bool,
    }
    impl Drop for AgyChildGuard {
        fn drop(&mut self) {
            if self.reaped {
                return;
            }
            crate::pty::kill_process_tree(self.pid);
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    let root_text = project_root.to_string_lossy().into_owned();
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
    let handle = match crate::process::register_capture_handle(&run.id) {
        Ok(h) => h,
        Err(error) => {
            let _ = crate::runs::close_run_with_result(&run.id, None, "failed", None, Some("无头 Run 取消句柄登记失败"));
            return Err(error);
        }
    };
    on_run_started(&run.id);

    let mut cmd = crate::process::background_command(binary_path);
    for a in build_agy_readonly_cli_args(&plan.args, extra_dirs) {
        cmd.arg(a);
    }
    for (k, v) in &plan.env {
        cmd.env(k, v);
    }
    for k in &plan.env_remove {
        cmd.env_remove(k);
    }
    cmd.env_remove("NO_COLOR");
    for (k, v) in crate::mcp::spawn_env_secrets() {
        cmd.env(k, v);
    }
    for (k, v) in crate::session_secrets::env_pairs_for_cwd(&root_text) {
        cmd.env(k, v);
    }
    cmd.current_dir(project_root);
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
            let reason = crate::runs::format_close_reason("启动 Antigravity ACP 失败", &e.to_string());
            let _ = crate::runs::close_run_with_result(&run.id, None, "failed", None, Some(&reason));
            return Err(format!("启动 Antigravity ACP 失败：{e}"));
        }
    };
    let pid = child.id();
    let mut stdin = child.stdin.take().ok_or_else(|| {
        crate::pty::kill_process_tree(pid);
        let _ = child.kill();
        let _ = child.wait();
        let _ = crate::runs::close_run_with_result(&run.id, None, "failed", None, Some("Antigravity ACP 管道不可用"));
        "Antigravity ACP stdin 不可用".to_string()
    })?;
    let stdout = child.stdout.take().ok_or_else(|| {
        crate::pty::kill_process_tree(pid);
        let _ = child.kill();
        let _ = child.wait();
        let _ = crate::runs::close_run_with_result(&run.id, None, "failed", None, Some("Antigravity ACP 管道不可用"));
        "Antigravity ACP stdout 不可用".to_string()
    })?;
    let stderr = child.stderr.take();
    let mut child_guard = AgyChildGuard { pid, child, reaped: false };

    let (tx, rx) = mpsc::channel::<Option<Value>>();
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
            if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
                if tx.send(Some(v)).is_err() {
                    break;
                }
            }
        }
        let _ = tx.send(None);
    });

    let stderr_tail = Arc::new(Mutex::new(String::new()));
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

    let proto_req = AgyReadonlyProtocolReq {
        project_root,
        extra_dirs,
        prompt,
        selected_model: selected,
        effort: profile.request_policy.reasoning_effort.as_deref(),
        images,
        total_cap,
        idle_cap,
    };
    let mut write_msg = |msg: &Value| -> Result<(), String> {
        let mut line = serde_json::to_string(msg).map_err(|e| e.to_string())?;
        line.push('\n');
        stdin
            .write_all(line.as_bytes())
            .and_then(|_| stdin.flush())
            .map_err(|e| format!("写入 Antigravity ACP 失败：{e}"))
    };
    let is_cancelled = || handle.is_cancelled();
    let idle_ms = || handle.idle_ms();
    let profile_id = profile.id.clone();
    let selected_owned = selected.map(str::to_string);
    let mut on_session_opened = |sid: &str| {
        handle.touch();
        let _ = crate::sessions::mark_session_internal("agy", sid);
        let _ = crate::sessions::set_session_profile(
            "agy",
            sid,
            &profile_id,
            selected_owned.as_deref().map(|m| (m, "")),
        );
    };

    let result = run_agy_readonly_protocol(
        &proto_req,
        &rx,
        &mut write_msg,
        &is_cancelled,
        &idle_ms,
        &mut on_session_opened,
        on_line,
    );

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
        if e == "已取消" {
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
        .map(|e| crate::runs::format_close_reason("项目助手只读查看失败", e));
    let _ = crate::runs::close_run_with_result(
        &run.id,
        None,
        status,
        None,
        close_reason.as_deref(),
    );
    enriched
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_args_strip_bypass_flags_and_preserve_account_isolation_and_dirs() {
        let plan_args: Vec<String> = [
            "--dangerously-skip-permissions",
            "--mode",
            "plan",
            "--gemini_dir=/tmp/gem",
            "--app_data_dir",
            "antigravity-work",
            "--sandbox",
            "--add-dir",
            "/tmp/extra-a",
            "--model",
            "gemini-3-pro",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        let extra = vec!["/tmp/extra-a".to_string(), "/tmp/extra-b".to_string()];
        let args = build_agy_readonly_cli_args(&plan_args, &extra);
        assert_eq!(args[0], "acp");
        assert!(!args.iter().any(|a| a.contains("dangerously-skip-permissions")));
        assert!(!args.iter().any(|a| a == "--mode" || a == "plan"));
        assert_eq!(
            args,
            vec![
                "acp",
                "--sandbox",
                "--gemini_dir",
                "/tmp/gem",
                "--app_data_dir",
                "antigravity-work",
                "--add-dir",
                "/tmp/extra-a",
                "--add-dir",
                "/tmp/extra-b",
            ]
        );
    }

    #[test]
    fn permission_reply_always_denies_or_cancels_never_allows() {
        let agy_opts = json!({
            "options": [
                { "optionId": "allow", "kind": "allow_once" },
                { "optionId": "deny", "kind": "reject_once" }
            ]
        });
        assert_eq!(
            agy_readonly_permission_reply(&agy_opts),
            json!({ "outcome": { "outcome": "selected", "optionId": "deny" } })
        );

        let only_allow = json!({
            "options": [{ "optionId": "allow", "kind": "allow_once" }]
        });
        assert_eq!(
            agy_readonly_permission_reply(&only_allow),
            json!({ "outcome": { "outcome": "cancelled" } })
        );
    }

    #[test]
    fn protocol_denies_write_and_exec_permissions_aligns_model_and_streams_clean_text() {
        let (tx, rx) = mpsc::channel::<Option<Value>>();
        let mut sent: Vec<Value> = Vec::new();
        let mut opened_sid: Option<String> = None;
        let mut lines: Vec<String> = Vec::new();

        let tx_clone = tx.clone();
        let mut write_msg = |msg: &Value| -> Result<(), String> {
            sent.push(msg.clone());
            let id = msg.get("id").and_then(Value::as_i64);
            let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
            match method {
                "initialize" => {
                    tx_clone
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
                    tx_clone
                        .send(Some(json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "sessionId": "agy-ro-1",
                                "configOptions": [
                                    {
                                        "id": "model",
                                        "category": "model",
                                        "currentValue": "gemini-default",
                                        "options": [
                                            { "group": "g1", "options": [{ "value": "gemini-default" }, { "value": "gemini-3-pro" }] }
                                        ]
                                    },
                                    {
                                        "id": "thought_level",
                                        "category": "thought_level",
                                        "currentValue": "low",
                                        "options": [{ "value": "low" }, { "value": "high" }]
                                    }
                                ]
                            }
                        })))
                        .unwrap();
                }
                "session/set_config_option" => {
                    tx_clone
                        .send(Some(json!({ "jsonrpc": "2.0", "id": id, "result": {} })))
                        .unwrap();
                }
                "session/prompt" => {
                    // 先模拟一次只读 tool_call、一次思考碎片、两次企图写盘/执行命令的审批请求
                    tx_clone
                        .send(Some(json!({
                            "jsonrpc": "2.0",
                            "method": "session/update",
                            "params": {
                                "update": {
                                    "sessionUpdate": "tool_call",
                                    "toolCallId": "tc-1",
                                    "kind": "read",
                                    "title": "Read README.md",
                                    "rawInput": { "path": "README.md" }
                                }
                            }
                        })))
                        .unwrap();
                    tx_clone
                        .send(Some(json!({
                            "jsonrpc": "2.0",
                            "method": "session/update",
                            "params": {
                                "update": {
                                    "sessionUpdate": "agent_thought_chunk",
                                    "content": { "type": "text", "text": "内部思考不应进入正文" }
                                }
                            }
                        })))
                        .unwrap();
                    tx_clone
                        .send(Some(json!({
                            "jsonrpc": "2.0",
                            "id": 9001,
                            "method": "session/request_permission",
                            "params": {
                                "toolCall": { "kind": "edit", "title": "File bad.txt" },
                                "options": [
                                    { "optionId": "allow", "kind": "allow_once" },
                                    { "optionId": "deny", "kind": "reject_once" }
                                ]
                            }
                        })))
                        .unwrap();
                    tx_clone
                        .send(Some(json!({
                            "jsonrpc": "2.0",
                            "method": "session/update",
                            "params": {
                                "update": {
                                    "sessionUpdate": "agent_message_chunk",
                                    "content": { "type": "text", "text": "核查结论：" }
                                }
                            }
                        })))
                        .unwrap();
                    tx_clone
                        .send(Some(json!({
                            "jsonrpc": "2.0",
                            "method": "session/update",
                            "params": {
                                "update": {
                                    "sessionUpdate": "agent_message_chunk",
                                    "content": { "type": "text", "text": "一切正常" }
                                }
                            }
                        })))
                        .unwrap();
                    tx_clone
                        .send(Some(json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": { "stopReason": "end_turn" }
                        })))
                        .unwrap();
                }
                _ => {}
            }
            Ok(())
        };

        let req = AgyReadonlyProtocolReq {
            project_root: Path::new("/tmp/proj"),
            extra_dirs: &[],
            prompt: "检查 README",
            selected_model: Some("gemini-3-pro"),
            effort: Some("high"),
            images: &[],
            total_cap: Duration::from_secs(10),
            idle_cap: Duration::from_secs(10),
        };
        let mut on_open = |sid: &str| opened_sid = Some(sid.to_string());
        let mut on_line = |line: &str| lines.push(line.to_string());
        let text = run_agy_readonly_protocol(
            &req,
            &rx,
            &mut write_msg,
            &|| false,
            &|| 0,
            &mut on_open,
            Some(&mut on_line),
        )
        .unwrap();

        assert_eq!(opened_sid.as_deref(), Some("agy-ro-1"));
        assert_eq!(text, "核查结论：一切正常");
        assert!(!text.contains("内部思考"));
        assert!(lines.iter().any(|l| l.contains("mesa_direct_update")));
        // 核实 9001 写盘审批被硬拒
        let perm_reply = sent
            .iter()
            .find(|m| m.get("id").and_then(Value::as_i64) == Some(9001))
            .expect("必须回应审批请求");
        assert_eq!(
            perm_reply.pointer("/result/outcome/optionId").and_then(Value::as_str),
            Some("deny")
        );
        // 核实模型和思考档均完成对齐
        assert!(sent.iter().any(|m| {
            m.get("method").and_then(Value::as_str) == Some("session/set_config_option")
                && m.pointer("/params/configId").and_then(Value::as_str) == Some("model")
                && m.pointer("/params/value").and_then(Value::as_str) == Some("gemini-3-pro")
        }));
        assert!(sent.iter().any(|m| {
            m.get("method").and_then(Value::as_str) == Some("session/set_config_option")
                && m.pointer("/params/configId").and_then(Value::as_str) == Some("thought_level")
                && m.pointer("/params/value").and_then(Value::as_str) == Some("high")
        }));
    }

    #[test]
    fn config_params_adds_type_id_only_on_v2() {
        let v1 = config_params(1, "s1", "model", "m1");
        assert!(v1.get("type").is_none());
        let v2 = config_params(2, "s1", "model", "m1");
        assert_eq!(v2.get("type").and_then(Value::as_str), Some("id"));
    }
}
