//! 多栏协作桌本机回环指挥代理与 `mesa_helper desk` 客户端（设计稿 `docs/design-collab-desk.md`）。
//!
//! 职责与安全边界：
//! - 仅绑定 `127.0.0.1:0` 本机回环端口，每次进程启动生成随机 Bearer 令牌，
//!   以 `0600` 权限落盘 `<config_root>/desk-broker.json`（退出时 `shutdown()` 清除）；
//! - 十家 CLI（含官方 Antigravity / Claude Code / Codex）经 `$MESA_DESK_TOOL desk list|read|send`
//!   调用本机代理，实现真实多栏会话间的同步问答与派活回传闭环；
//! - 五道机械护栏全部在 Rust 硬执行：指挥权校验（支持默认主指挥与顶条自由切换）、禁止自发、
//!   总暂停门控、默认「派活先点放行」/「自动指挥」双档、硬轮次上限（默认 6 轮）；
//! - 所有出站回复与 Git 改动摘要（`GIT_OPTIONAL_LOCKS=0`）一律过 `sessions::redact_sensitive_text`。

#[cfg(test)]
mod tests;

use crate::sessions::redact_sensitive_text;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::{Cursor, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex};
use std::time::Duration;
use tauri::Emitter;

pub const TOOL_ENV: &str = "MESA_DESK_TOOL";
pub const TAB_ENV: &str = "MESA_DESK_TAB";
const DISCOVERY_FILE: &str = "desk-broker.json";
const MAX_MESSAGE_CHARS: usize = 12_000;
const MAX_REPLY_CHARS: usize = 12_000;
const MAX_DIFF_CHARS: usize = 2_400;
const DEFAULT_WAIT_TIMEOUT_SECS: u64 = 600;
const MAX_WAIT_TIMEOUT_SECS: u64 = 1800;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeskPaneSnapshot {
    pub tab_id: String,
    pub alias: String,
    pub can_command: bool,
    pub agent_id: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub branch: Option<String>,
    pub running: bool,
    pub busy: bool,
    pub awaiting_confirm: bool,
    #[serde(default)]
    pub last_reply: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeskStateSnapshot {
    pub active: bool,
    #[serde(default)]
    pub desk_id: String,
    /// `confirm`（派活先点放行）| `auto`（本桌授权自动指挥）
    #[serde(default = "default_mode")]
    pub mode: String,
    #[serde(default)]
    pub allow_all_command: bool,
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub round_count: usize,
    #[serde(default = "default_max_rounds")]
    pub max_rounds: usize,
    #[serde(default)]
    pub panes: Vec<DeskPaneSnapshot>,
}

fn default_mode() -> String {
    "confirm".into()
}

fn default_max_rounds() -> usize {
    6
}

impl Default for DeskStateSnapshot {
    fn default() -> Self {
        Self {
            active: false,
            desk_id: String::new(),
            mode: default_mode(),
            allow_all_command: false,
            paused: false,
            round_count: 0,
            max_rounds: default_max_rounds(),
            panes: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeskBrokerInfoDto {
    pub active: bool,
    pub port: Option<u16>,
    pub tool_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DiscoveryRecord {
    pid: u32,
    port: u16,
    token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SendRequestBody {
    target: String,
    message: String,
    #[serde(default = "default_true")]
    wait: bool,
    #[serde(default)]
    timeout_secs: Option<u64>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeliveryOutcome {
    ok: bool,
    status: String,
    reply: String,
    changed_files: String,
    error: Option<String>,
    round_count: usize,
    max_rounds: usize,
}

#[derive(Debug, Clone)]
struct PendingDelivery {
    id: String,
    desk_id: String,
    from_tab_id: String,
    from_alias: String,
    target_tab_id: String,
    target_alias: String,
    target_cwd: String,
    message: String,
    approved: bool,
    round_number: usize,
    max_rounds: usize,
    waiter: Arc<(Mutex<Option<DeliveryOutcome>>, Condvar)>,
}

/// 测试与正式共用的事件发射回调抽象，避免单测依赖 Tauri AppHandle
type EventEmitter = Arc<dyn Fn(&str, serde_json::Value) + Send + Sync>;

struct BrokerInner {
    state: DeskStateSnapshot,
    deliveries: HashMap<String, PendingDelivery>,
    emitter: Option<EventEmitter>,
}

struct BrokerRuntime {
    inner: Arc<Mutex<BrokerInner>>,
    #[cfg(test)]
    token: String,
    port: u16,
    stop: Arc<AtomicBool>,
    server: Arc<tiny_http::Server>,
    discovery_path: Option<PathBuf>,
}

static BROKER: LazyLock<Mutex<Option<BrokerRuntime>>> = LazyLock::new(|| Mutex::new(None));

fn discovery_path() -> Result<PathBuf, String> {
    Ok(crate::storage::config_root()
        .ok_or("无法确定配置目录")?
        .join(DISCOVERY_FILE))
}

fn write_discovery_file(path: &Path, rec: &DiscoveryRecord) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败: {e}"))?;
    }
    let body = serde_json::to_string(rec).map_err(|e| e.to_string())?;
    let tmp = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4()));
    fs::write(&tmp, body.as_bytes()).map_err(|e| format!("写入协作桌发现文件失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("替换协作桌发现文件失败: {e}")
    })
}

fn clip_chars(s: &str, cap: usize) -> String {
    let trimmed = s.trim();
    if trimmed.chars().count() <= cap {
        return trimmed.to_string();
    }
    let cut: String = trimmed.chars().take(cap).collect();
    format!("{cut}\n…（内容过长已截断）")
}

fn git_changes_summary(cwd: &str) -> String {
    let trimmed = cwd.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let dir = PathBuf::from(crate::sessions::expand_tilde(trimmed));
    if !dir.is_dir() {
        return String::new();
    }
    // 严格遵守安全红线：只读 Git 查询必须带 GIT_OPTIONAL_LOCKS=0
    let Ok(mut status_cmd) = (|| -> Result<std::process::Command, String> {
        let mut c = crate::process::background_command("git");
        c.current_dir(&dir)
            .env("GIT_OPTIONAL_LOCKS", "0")
            .args(["status", "--short"]);
        Ok(c)
    })() else {
        return String::new();
    };
    let status_out = match status_cmd.output() {
        Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout).trim().to_string(),
        _ => return String::new(),
    };
    if status_out.is_empty() {
        return String::new();
    }
    let mut diff_cmd = crate::process::background_command("git");
    diff_cmd
        .current_dir(&dir)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(["diff", "--stat"]);
    let diff_stat = diff_cmd
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();

    let combined = if diff_stat.is_empty() {
        status_out
    } else {
        format!("{status_out}\n\n{diff_stat}")
    };
    redact_sensitive_text(&clip_chars(&combined, MAX_DIFF_CHARS))
}

fn resolve_caller<'a>(
    state: &'a DeskStateSnapshot,
    caller_tab: Option<&str>,
    caller_cwd: Option<&str>,
) -> Option<&'a DeskPaneSnapshot> {
    if let Some(tid) = caller_tab.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(p) = state.panes.iter().find(|p| p.tab_id == tid) {
            return Some(p);
        }
    }
    if let Some(cwd) = caller_cwd.map(str::trim).filter(|s| !s.is_empty()) {
        let hits: Vec<&DeskPaneSnapshot> = state
            .panes
            .iter()
            .filter(|p| !p.cwd.is_empty() && crate::paths::same_path(&p.cwd, cwd))
            .collect();
        if hits.len() == 1 {
            return Some(hits[0]);
        }
    }
    None
}

fn resolve_target<'a>(
    state: &'a DeskStateSnapshot,
    raw_query: &str,
) -> Result<&'a DeskPaneSnapshot, String> {
    let q = raw_query.trim();
    if q.is_empty() {
        return Err("请指定目标栏位昵称（可先运行 mesa_helper desk list 查看）".into());
    }
    let q_low = q.to_lowercase();
    // 1. 精确匹配昵称（忽略大小写）
    if let Some(p) = state.panes.iter().find(|p| p.alias.to_lowercase() == q_low) {
        return Ok(p);
    }
    // 2. 精确匹配 tab_id
    if let Some(p) = state.panes.iter().find(|p| p.tab_id == q) {
        return Ok(p);
    }
    // 3. 唯一匹配 agent_id 或昵称子串
    let fuzzy: Vec<&DeskPaneSnapshot> = state
        .panes
        .iter()
        .filter(|p| {
            p.agent_id.to_lowercase() == q_low || p.alias.to_lowercase().contains(&q_low)
        })
        .collect();
    if fuzzy.len() == 1 {
        return Ok(fuzzy[0]);
    }
    let available: Vec<&str> = state.panes.iter().map(|p| p.alias.as_str()).collect();
    if fuzzy.len() > 1 {
        let names: Vec<&str> = fuzzy.iter().map(|p| p.alias.as_str()).collect();
        return Err(format!(
            "目标「{q}」匹配到多个栏位（{}），请写完整昵称；当前全桌栏位：{}",
            names.join("、"),
            available.join("、")
        ));
    }
    Err(format!(
        "找不到名为「{q}」的栏位；当前全桌栏位：{}",
        if available.is_empty() {
            "无".into()
        } else {
            available.join("、")
        }
    ))
}

fn json_resp(status: u16, value: serde_json::Value) -> tiny_http::Response<Cursor<Vec<u8>>> {
    let body = serde_json::to_vec(&value).unwrap_or_else(|_| b"{}".to_vec());
    let mut r = tiny_http::Response::from_data(body).with_status_code(status);
    if let Ok(h) = tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json; charset=utf-8"[..]) {
        r.add_header(h);
    }
    r
}

fn header_val(rq: &tiny_http::Request, name: &str) -> Option<String> {
    rq.headers()
        .iter()
        .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str().trim().to_string())
        .filter(|s| !s.is_empty())
}

fn handle_http_request(inner: Arc<Mutex<BrokerInner>>, token: String, mut rq: tiny_http::Request) {
    // 严格校验 Bearer 令牌
    let auth_ok = header_val(&rq, "Authorization")
        .and_then(|v| v.strip_prefix("Bearer ").map(str::to_string))
        .is_some_and(|t| t == token);
    if !auth_ok {
        let _ = rq.respond(json_resp(401, serde_json::json!({ "ok": false, "error": "未授权的协作桌请求" })));
        return;
    }

    let caller_tab = header_val(&rq, "X-Mesa-Tab-Id");
    let caller_cwd = header_val(&rq, "X-Mesa-Cwd");
    let url = rq.url().to_string();
    let (path, query) = url.split_once('?').unwrap_or((url.as_str(), ""));

    match (rq.method(), path) {
        (tiny_http::Method::Get, "/list") => {
            let guard = inner.lock().unwrap_or_else(|e| e.into_inner());
            if !guard.state.active {
                let _ = rq.respond(json_resp(
                    200,
                    serde_json::json!({ "ok": false, "error": "当前未开启多栏协作桌" }),
                ));
                return;
            }
            let me_id = resolve_caller(&guard.state, caller_tab.as_deref(), caller_cwd.as_deref())
                .map(|p| p.tab_id.clone());
            let panes: Vec<serde_json::Value> = guard
                .state
                .panes
                .iter()
                .map(|p| {
                    let status = if p.awaiting_confirm {
                        "等你批准"
                    } else if p.busy {
                        "运行中"
                    } else if p.running {
                        "空闲"
                    } else {
                        "未启动（收到消息将自动启动）"
                    };
                    serde_json::json!({
                        "alias": p.alias,
                        "isMe": me_id.as_deref() == Some(p.tab_id.as_str()),
                        "canCommand": guard.state.allow_all_command || p.can_command,
                        "agent": p.agent_id,
                        "model": p.model,
                        "cwd": p.cwd,
                        "branch": p.branch,
                        "status": status,
                    })
                })
                .collect();
            let _ = rq.respond(json_resp(
                200,
                serde_json::json!({
                    "ok": true,
                    "mode": guard.state.mode,
                    "allowAllCommand": guard.state.allow_all_command,
                    "paused": guard.state.paused,
                    "roundCount": guard.state.round_count,
                    "maxRounds": guard.state.max_rounds,
                    "panes": panes,
                }),
            ));
        }

        (tiny_http::Method::Get, "/read") => {
            let target_q = query
                .split('&')
                .find_map(|kv| kv.strip_prefix("target="))
                .map(url_decode_simple)
                .unwrap_or_default();
            let (alias, cwd, last_reply, status) = {
                let guard = inner.lock().unwrap_or_else(|e| e.into_inner());
                if !guard.state.active {
                    let _ = rq.respond(json_resp(
                        200,
                        serde_json::json!({ "ok": false, "error": "当前未开启多栏协作桌" }),
                    ));
                    return;
                }
                match resolve_target(&guard.state, &target_q) {
                    Ok(p) => {
                        let st = if p.awaiting_confirm {
                            "等你批准"
                        } else if p.busy {
                            "运行中"
                        } else if p.running {
                            "空闲"
                        } else {
                            "未启动"
                        };
                        (
                            p.alias.clone(),
                            p.cwd.clone(),
                            redact_sensitive_text(&clip_chars(&p.last_reply, MAX_REPLY_CHARS)),
                            st.to_string(),
                        )
                    }
                    Err(e) => {
                        let _ = rq.respond(json_resp(
                            400,
                            serde_json::json!({ "ok": false, "error": e }),
                        ));
                        return;
                    }
                }
            };
            let diff = git_changes_summary(&cwd);
            let _ = rq.respond(json_resp(
                200,
                serde_json::json!({
                    "ok": true,
                    "alias": alias,
                    "status": status,
                    "lastReply": last_reply,
                    "changedFiles": diff,
                }),
            ));
        }

        (tiny_http::Method::Post, "/send") => {
            let mut body_str = String::new();
            if rq.as_reader().take(256 * 1024).read_to_string(&mut body_str).is_err() {
                let _ = rq.respond(json_resp(400, serde_json::json!({ "ok": false, "error": "读取请求体失败" })));
                return;
            }
            let req_body: SendRequestBody = match serde_json::from_str(&body_str) {
                Ok(v) => v,
                Err(e) => {
                    let _ = rq.respond(json_resp(
                        400,
                        serde_json::json!({ "ok": false, "error": format!("请求格式无效: {e}") }),
                    ));
                    return;
                }
            };
            let clean_msg = redact_sensitive_text(&clip_chars(&req_body.message, MAX_MESSAGE_CHARS));
            if clean_msg.is_empty() {
                let _ = rq.respond(json_resp(400, serde_json::json!({ "ok": false, "error": "消息内容不能为空" })));
                return;
            }

            let timeout_secs = req_body
                .timeout_secs
                .unwrap_or(DEFAULT_WAIT_TIMEOUT_SECS)
                .clamp(5, MAX_WAIT_TIMEOUT_SECS);

            // 机械护栏校验 + 入队
            let (delivery_id, waiter, emit_event, emit_payload, target_alias, round_num, max_rounds, needs_approval) = {
                let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
                if !guard.state.active {
                    let _ = rq.respond(json_resp(
                        409,
                        serde_json::json!({ "ok": false, "error": "当前未开启多栏协作桌" }),
                    ));
                    return;
                }
                if guard.state.paused {
                    let _ = rq.respond(json_resp(
                        409,
                        serde_json::json!({ "ok": false, "error": "协作桌已暂停，请停下等待用户指示" }),
                    ));
                    return;
                }
                let caller = resolve_caller(&guard.state, caller_tab.as_deref(), caller_cwd.as_deref()).cloned();
                let target = match resolve_target(&guard.state, &req_body.target) {
                    Ok(t) => t.clone(),
                    Err(e) => {
                        let _ = rq.respond(json_resp(400, serde_json::json!({ "ok": false, "error": e })));
                        return;
                    }
                };
                if let Some(ref c) = caller {
                    if c.tab_id == target.tab_id {
                        let _ = rq.respond(json_resp(
                            400,
                            serde_json::json!({ "ok": false, "error": "不能给自己所在栏位发跨栏消息" }),
                        ));
                        return;
                    }
                    if !guard.state.allow_all_command && !c.can_command {
                        let _ = rq.respond(json_resp(
                            403,
                            serde_json::json!({
                                "ok": false,
                                "error": format!("当前栏「{}」未开启跨栏指挥权，请直接回复你的结论，或由用户在协作桌顶条为你打开指挥权", c.alias),
                            }),
                        ));
                        return;
                    }
                } else if !guard.state.allow_all_command {
                    let _ = rq.respond(json_resp(
                        403,
                        serde_json::json!({
                            "ok": false,
                            "error": "无法确认发起栏位身份且协作桌未开启全员互发，已拒绝跨栏发送",
                        }),
                    ));
                    return;
                }

                if guard.state.round_count >= guard.state.max_rounds {
                    let _ = rq.respond(json_resp(
                        429,
                        serde_json::json!({
                            "ok": false,
                            "error": format!(
                                "已达到本桌自动协作轮次上限（{}/{}），请立即停止派发并向用户汇报当前进展，等用户点「+6 轮」后再继续",
                                guard.state.round_count, guard.state.max_rounds
                            ),
                        }),
                    ));
                    return;
                }

                let from_tab_id = caller.as_ref().map(|c| c.tab_id.clone()).unwrap_or_default();
                let from_alias = caller
                    .as_ref()
                    .map(|c| c.alias.clone())
                    .unwrap_or_else(|| "同伴".into());
                let delivery_id = format!("desk-{}", uuid::Uuid::new_v4());
                let needs_approval = guard.state.mode != "auto";
                guard.state.round_count += 1;
                let round_num = guard.state.round_count;
                let max_rounds = guard.state.max_rounds;
                let desk_id = guard.state.desk_id.clone();

                let waiter = Arc::new((Mutex::new(None), Condvar::new()));
                guard.deliveries.insert(
                    delivery_id.clone(),
                    PendingDelivery {
                        id: delivery_id.clone(),
                        desk_id: desk_id.clone(),
                        from_tab_id: from_tab_id.clone(),
                        from_alias: from_alias.clone(),
                        target_tab_id: target.tab_id.clone(),
                        target_alias: target.alias.clone(),
                        target_cwd: target.cwd.clone(),
                        message: clean_msg.clone(),
                        approved: !needs_approval,
                        round_number: round_num,
                        max_rounds,
                        waiter: waiter.clone(),
                    },
                );

                let ev_name = if needs_approval {
                    "desk:delivery-pending"
                } else {
                    "desk:deliver"
                };
                let payload = serde_json::json!({
                    "deliveryId": delivery_id,
                    "deskId": desk_id,
                    "fromTabId": from_tab_id,
                    "fromAlias": from_alias,
                    "targetTabId": target.tab_id,
                    "targetAlias": target.alias,
                    "message": clean_msg,
                    "roundNumber": round_num,
                    "maxRounds": max_rounds,
                    "wait": req_body.wait,
                });
                let emitter = guard.emitter.clone();
                (
                    delivery_id,
                    waiter,
                    emitter.map(|e| (e, ev_name)),
                    payload,
                    target.alias,
                    round_num,
                    max_rounds,
                    needs_approval,
                )
            };

            if let Some((emit, ev_name)) = emit_event {
                emit(ev_name, emit_payload);
            }

            if !req_body.wait {
                let _ = rq.respond(json_resp(
                    200,
                    serde_json::json!({
                        "ok": true,
                        "status": if needs_approval { "pending_approval" } else { "dispatched" },
                        "deliveryId": delivery_id,
                        "targetAlias": target_alias,
                        "roundCount": round_num,
                        "maxRounds": max_rounds,
                        "reply": "",
                        "changedFiles": "",
                    }),
                ));
                return;
            }

            // 同步等待目标栏位完成这一轮回复（或用户拒绝 / 暂停 / 超时）
            let (lock, cvar) = &*waiter;
            let mut slot = lock.lock().unwrap_or_else(|e| e.into_inner());
            let deadline = std::time::Instant::now() + Duration::from_secs(timeout_secs);
            while slot.is_none() {
                let Some(rem) = deadline.checked_duration_since(std::time::Instant::now()) else {
                    break;
                };
                let (next_slot, timeout_res) = cvar.wait_timeout(slot, rem).unwrap_or_else(|e| e.into_inner());
                slot = next_slot;
                if timeout_res.timed_out() {
                    break;
                }
            }
            let outcome = slot.take();
            drop(slot);
            if let Ok(mut guard) = inner.lock() {
                guard.deliveries.remove(&delivery_id);
            }

            match outcome {
                Some(res) => {
                    let code = if res.ok { 200 } else { 409 };
                    let _ = rq.respond(json_resp(
                        code,
                        serde_json::json!({
                            "ok": res.ok,
                            "status": res.status,
                            "targetAlias": target_alias,
                            "roundCount": res.round_count,
                            "maxRounds": res.max_rounds,
                            "reply": res.reply,
                            "changedFiles": res.changed_files,
                            "error": res.error,
                        }),
                    ));
                }
                None => {
                    let _ = rq.respond(json_resp(
                        504,
                        serde_json::json!({
                            "ok": false,
                            "status": "timeout",
                            "targetAlias": target_alias,
                            "error": format!("等待「{target_alias}」回复超过 {timeout_secs} 秒（对方可能仍在运行或等待用户审批，可用 mesa_helper desk read {target_alias} 查看进展）"),
                        }),
                    ));
                }
            }
        }

        _ => {
            let _ = rq.respond(json_resp(404, serde_json::json!({ "ok": false, "error": "未知协作桌接口" })));
        }
    }
}

fn start_broker_with(
    emitter: EventEmitter,
    discovery_override: Option<PathBuf>,
) -> Result<BrokerRuntime, String> {
    let server = tiny_http::Server::http("127.0.0.1:0")
        .map_err(|e| format!("启动协作桌本机回环服务失败: {e}"))?;
    let port = match server.server_addr() {
        tiny_http::ListenAddr::IP(SocketAddr::V4(addr)) => addr.port(),
        tiny_http::ListenAddr::IP(SocketAddr::V6(addr)) => addr.port(),
        #[allow(unreachable_patterns)]
        _ => return Err("无法获取协作桌监听端口".into()),
    };
    let token = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let disc_path = match discovery_override {
        Some(p) => Some(p),
        None => discovery_path().ok(),
    };
    if let Some(ref p) = disc_path {
        write_discovery_file(
            p,
            &DiscoveryRecord {
                pid: std::process::id(),
                port,
                token: token.clone(),
            },
        )?;
    }
    let inner = Arc::new(Mutex::new(BrokerInner {
        state: DeskStateSnapshot::default(),
        deliveries: HashMap::new(),
        emitter: Some(emitter),
    }));
    let stop = Arc::new(AtomicBool::new(false));
    let server = Arc::new(server);

    let srv_bg = server.clone();
    let stop_bg = stop.clone();
    let inner_bg = inner.clone();
    let token_bg = token.clone();
    std::thread::Builder::new()
        .name("mesa-desk-broker".into())
        .spawn(move || {
            while !stop_bg.load(Ordering::Acquire) {
                match srv_bg.recv_timeout(Duration::from_millis(200)) {
                    Ok(Some(rq)) => {
                        let i = inner_bg.clone();
                        let t = token_bg.clone();
                        std::thread::spawn(move || handle_http_request(i, t, rq));
                    }
                    Ok(None) => continue,
                    Err(_) => break,
                }
            }
        })
        .map_err(|e| format!("启动协作桌服务线程失败: {e}"))?;

    Ok(BrokerRuntime {
        inner,
        #[cfg(test)]
        token,
        port,
        stop,
        server,
        discovery_path: disc_path,
    })
}

fn ensure_running(app: &tauri::AppHandle) -> Result<(Arc<Mutex<BrokerInner>>, u16), String> {
    let mut guard = BROKER.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(ref rt) = *guard {
        let app_clone = app.clone();
        if let Ok(mut inner) = rt.inner.lock() {
            inner.emitter = Some(Arc::new(move |ev, val| {
                let _ = app_clone.emit(ev, val);
            }));
        }
        return Ok((rt.inner.clone(), rt.port));
    }
    let app_clone = app.clone();
    let emitter: EventEmitter = Arc::new(move |ev, val| {
        let _ = app_clone.emit(ev, val);
    });
    let rt = start_broker_with(emitter, None)?;
    let port = rt.port;
    let inner = rt.inner.clone();
    *guard = Some(rt);
    Ok((inner, port))
}

fn wake_delivery(pending: &PendingDelivery, outcome: DeliveryOutcome) {
    let (lock, cvar) = &*pending.waiter;
    let mut slot = lock.lock().unwrap_or_else(|e| e.into_inner());
    *slot = Some(outcome);
    cvar.notify_all();
}

fn stop_all_in(inner: &Mutex<BrokerInner>, reason: &str) -> usize {
    let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
    guard.state.paused = true;
    let max_rounds = guard.state.max_rounds;
    let round_count = guard.state.round_count;
    let items: Vec<PendingDelivery> = guard.deliveries.drain().map(|(_, v)| v).collect();
    let count = items.len();
    drop(guard);
    for d in items {
        wake_delivery(
            &d,
            DeliveryOutcome {
                ok: false,
                status: "paused".into(),
                reply: String::new(),
                changed_files: String::new(),
                error: Some(reason.to_string()),
                round_count,
                max_rounds,
            },
        );
    }
    count
}

/// 应用退出时清理协作桌本机回环服务与 0600 发现文件
pub(crate) fn shutdown() {
    let mut guard = BROKER.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(rt) = guard.take() {
        let _ = stop_all_in(&rt.inner, "Mesa 正在退出，协作桌已关闭");
        rt.stop.store(true, Ordering::Release);
        rt.server.unblock();
        if let Some(ref p) = rt.discovery_path {
            let _ = fs::remove_file(p);
        }
    }
}

fn approve_delivery_in(
    inner: &Mutex<BrokerInner>,
    delivery_id: &str,
    edited_message: Option<String>,
) -> Result<(), String> {
    let (emitter, payload) = {
        let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(d) = guard.deliveries.get_mut(delivery_id) else {
            return Err("该跨栏指令已过期或已处理".into());
        };
        if d.approved {
            return Ok(());
        }
        if let Some(edited) = edited_message.map(|s| redact_sensitive_text(&clip_chars(&s, MAX_MESSAGE_CHARS))) {
            if !edited.is_empty() {
                d.message = edited;
            }
        }
        d.approved = true;
        let payload = serde_json::json!({
            "deliveryId": d.id,
            "deskId": d.desk_id,
            "fromTabId": d.from_tab_id,
            "fromAlias": d.from_alias,
            "targetTabId": d.target_tab_id,
            "targetAlias": d.target_alias,
            "message": d.message,
            "roundNumber": d.round_number,
            "maxRounds": d.max_rounds,
            "wait": true,
        });
        (guard.emitter.clone(), payload)
    };
    if let Some(emit) = emitter {
        emit("desk:deliver", payload);
    }
    Ok(())
}

fn reject_delivery_in(
    inner: &Mutex<BrokerInner>,
    delivery_id: &str,
    reason: Option<String>,
) -> Result<(), String> {
    let (pending, round_count, max_rounds) = {
        let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(d) = guard.deliveries.remove(delivery_id) else {
            return Ok(());
        };
        // 拒绝不消耗协作轮次计数
        if guard.state.round_count > 0 {
            guard.state.round_count -= 1;
        }
        (d, guard.state.round_count, guard.state.max_rounds)
    };
    wake_delivery(
        &pending,
        DeliveryOutcome {
            ok: false,
            status: "rejected".into(),
            reply: String::new(),
            changed_files: String::new(),
            error: Some(
                reason
                    .map(|r| redact_sensitive_text(r.trim()))
                    .filter(|r| !r.is_empty())
                    .unwrap_or_else(|| "用户拒绝了本次跨栏派发，请先停下向用户确认".into()),
            ),
            round_count,
            max_rounds,
        },
    );
    Ok(())
}

fn complete_delivery_in(
    inner: &Mutex<BrokerInner>,
    delivery_id: &str,
    reply_text: String,
    error: Option<String>,
) -> Result<(), String> {
    let pending = {
        let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.deliveries.remove(delivery_id)
    };
    let Some(d) = pending else {
        return Ok(());
    };
    let changed_files = git_changes_summary(&d.target_cwd);
    let clean_reply = redact_sensitive_text(&clip_chars(&reply_text, MAX_REPLY_CHARS));
    let clean_err = error
        .map(|e| redact_sensitive_text(e.trim()))
        .filter(|e| !e.is_empty());
    let ok = clean_err.is_none();
    wake_delivery(
        &d,
        DeliveryOutcome {
            ok,
            status: if ok { "completed" } else { "error" }.into(),
            reply: clean_reply,
            changed_files,
            error: clean_err,
            round_count: d.round_number,
            max_rounds: d.max_rounds,
        },
    );
    Ok(())
}

#[tauri::command]
pub async fn desk_sync_state(
    app: tauri::AppHandle,
    state: DeskStateSnapshot,
) -> Result<DeskBrokerInfoDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let tool_path = crate::image_gen::helper_exe().map(|p| p.to_string_lossy().into_owned());
        if !state.active {
            let guard = BROKER.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(ref rt) = *guard {
                let _ = stop_all_in(&rt.inner, "协作桌已关闭");
                if let Ok(mut inner) = rt.inner.lock() {
                    inner.state = DeskStateSnapshot::default();
                }
            }
            return Ok(DeskBrokerInfoDto {
                active: false,
                port: None,
                tool_path,
            });
        }
        let (inner, port) = ensure_running(&app)?;
        let should_pause_flush = state.paused;
        {
            let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
            let same_desk = g.state.active && g.state.desk_id == state.desk_id;
            // 保留 Rust 侧权威已用轮次（前端点「+6 轮」提升 maxRounds 或重置时取前端）
            let preserved_rounds = if same_desk && state.round_count < g.state.round_count {
                g.state.round_count
            } else {
                state.round_count
            };
            g.state = state;
            g.state.round_count = preserved_rounds;
        }
        if should_pause_flush {
            let _ = stop_all_in(&inner, "用户已暂停协作桌");
        }
        Ok(DeskBrokerInfoDto {
            active: true,
            port: Some(port),
            tool_path,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn desk_approve_delivery(
    app: tauri::AppHandle,
    delivery_id: String,
    edited_message: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (inner, _) = ensure_running(&app)?;
        approve_delivery_in(&inner, delivery_id.trim(), edited_message)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn desk_reject_delivery(
    delivery_id: String,
    reason: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let inner = {
            let guard = BROKER.lock().unwrap_or_else(|e| e.into_inner());
            guard.as_ref().map(|rt| rt.inner.clone())
        };
        let Some(inner) = inner else {
            return Ok(());
        };
        reject_delivery_in(&inner, delivery_id.trim(), reason)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn desk_complete_delivery(
    delivery_id: String,
    reply_text: String,
    error: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let inner = {
            let guard = BROKER.lock().unwrap_or_else(|e| e.into_inner());
            guard.as_ref().map(|rt| rt.inner.clone())
        };
        let Some(inner) = inner else {
            return Ok(());
        };
        complete_delivery_in(&inner, delivery_id.trim(), reply_text, error)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn desk_stop_all(reason: Option<String>) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let inner = {
            let guard = BROKER.lock().unwrap_or_else(|e| e.into_inner());
            guard.as_ref().map(|rt| rt.inner.clone())
        };
        let Some(inner) = inner else {
            return Ok(0);
        };
        let msg = reason
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "用户已暂停协作桌".into());
        Ok(stop_all_in(&inner, &msg))
    })
    .await
    .map_err(|e| e.to_string())?
}

// ===== mesa_helper desk 子命令客户端（标准库直连 127.0.0.1，不受代理干扰） =====

fn url_encode_simple(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

fn url_decode_simple(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn loopback_http_json(
    port: u16,
    token: &str,
    method: &str,
    path: &str,
    tab_id: Option<&str>,
    cwd: Option<&str>,
    body: Option<&[u8]>,
    read_timeout_secs: u64,
) -> Result<(u16, serde_json::Value), String> {
    let addr: SocketAddr = format!("127.0.0.1:{port}").parse().map_err(|e| format!("{e}"))?;
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(5))
        .map_err(|e| format!("无法连接 Mesa 协作桌本机服务（127.0.0.1:{port}）: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(read_timeout_secs)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));

    let payload = body.unwrap_or(&[]);
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n"
    );
    if let Some(tid) = tab_id.filter(|s| !s.is_empty()) {
        req.push_str(&format!("X-Mesa-Tab-Id: {tid}\r\n"));
    }
    if let Some(c) = cwd.filter(|s| !s.is_empty()) {
        req.push_str(&format!("X-Mesa-Cwd: {c}\r\n"));
    }
    if !payload.is_empty() {
        req.push_str("Content-Type: application/json; charset=utf-8\r\n");
        req.push_str(&format!("Content-Length: {}\r\n", payload.len()));
    }
    req.push_str("\r\n");
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("发送请求头失败: {e}"))?;
    if !payload.is_empty() {
        stream
            .write_all(payload)
            .map_err(|e| format!("发送请求体失败: {e}"))?;
    }
    let _ = stream.flush();

    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .map_err(|e| format!("读取协作桌响应失败: {e}"))?;
    let sep = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "协作桌响应格式异常".to_string())?;
    let head = String::from_utf8_lossy(&raw[..sep]);
    let status: u16 = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse().ok())
        .unwrap_or(500);
    let body_bytes = &raw[sep + 4..];
    // tiny_http 默认短响应用 Content-Length，若遇 chunked 也能稳健解开
    let decoded = if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
        decode_chunked(body_bytes)
    } else {
        body_bytes.to_vec()
    };
    let json = serde_json::from_slice(&decoded)
        .unwrap_or_else(|_| serde_json::json!({ "ok": false, "error": String::from_utf8_lossy(&decoded).to_string() }));
    Ok((status, json))
}

fn decode_chunked(mut input: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    loop {
        let Some(pos) = input.windows(2).position(|w| w == b"\r\n") else {
            break;
        };
        let size_str = String::from_utf8_lossy(&input[..pos]);
        let size = usize::from_str_radix(size_str.trim().split(';').next().unwrap_or("0"), 16).unwrap_or(0);
        input = &input[pos + 2..];
        if size == 0 || input.len() < size {
            break;
        }
        out.extend_from_slice(&input[..size]);
        input = if input.len() >= size + 2 {
            &input[size + 2..]
        } else {
            &[]
        };
    }
    out
}

fn read_discovery() -> Result<DiscoveryRecord, String> {
    let path = discovery_path()?;
    let raw = fs::read_to_string(&path).map_err(|_| "当前未开启 Mesa 多栏协作桌（请先在 Mesa 顶栏打开多栏协作桌）".to_string())?;
    serde_json::from_str(&raw).map_err(|e| format!("读取协作桌连接信息失败: {e}"))
}

fn caller_identity() -> (Option<String>, Option<String>) {
    let tab = std::env::var(TAB_ENV)
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| std::env::var(crate::image_gen_chat::TAB_ENV).ok().filter(|s| !s.trim().is_empty()))
        .or_else(|| std::env::var("CCODE_TAB_ID").ok().filter(|s| !s.trim().is_empty()));
    let cwd = std::env::current_dir()
        .ok()
        .map(|p| p.to_string_lossy().into_owned());
    (tab, cwd)
}

const DESK_USAGE: &str = "用法（Mesa 多栏协作桌跨栏指挥工具）：
  \"$MESA_DESK_TOOL\" desk list                                    查看同桌全部栏位与状态
  \"$MESA_DESK_TOOL\" desk read <对方昵称>                          只读查看对方最新回复与改动摘要
  \"$MESA_DESK_TOOL\" desk send <对方昵称> \"<消息>\" [--no-wait]     向对方发消息并默认同步等待对方回复与改动摘要
  \"$MESA_DESK_TOOL\" desk send --to <对方昵称> --file <文件路径>    从文件读取长消息发送";

pub(crate) fn helper_desk_cli(args: &[String]) -> i32 {
    if args.first().map(String::as_str) == Some("--probe") {
        println!("ok");
        return 0;
    }
    let Some(sub) = args.first().map(String::as_str) else {
        eprintln!("{DESK_USAGE}");
        return 2;
    };
    let rec = match read_discovery() {
        Ok(r) => r,
        Err(e) => {
            eprintln!("{e}");
            return 1;
        }
    };
    let (tab_id, cwd) = caller_identity();

    match sub {
        "list" => match loopback_http_json(rec.port, &rec.token, "GET", "/list", tab_id.as_deref(), cwd.as_deref(), None, 15) {
            Ok((_, val)) if val.get("ok").and_then(|v| v.as_bool()) == Some(true) => {
                let mode = val.get("mode").and_then(|v| v.as_str()).unwrap_or("confirm");
                let paused = val.get("paused").and_then(|v| v.as_bool()).unwrap_or(false);
                let rc = val.get("roundCount").and_then(|v| v.as_u64()).unwrap_or(0);
                let mr = val.get("maxRounds").and_then(|v| v.as_u64()).unwrap_or(6);
                println!(
                    "Mesa 多栏协作桌（{} · 轮次 {rc}/{mr}{}）：",
                    if mode == "auto" { "自动指挥" } else { "派活先放行" },
                    if paused { " · 已暂停" } else { "" }
                );
                if let Some(arr) = val.get("panes").and_then(|v| v.as_array()) {
                    for p in arr {
                        let alias = p.get("alias").and_then(|v| v.as_str()).unwrap_or("?");
                        let is_me = p.get("isMe").and_then(|v| v.as_bool()).unwrap_or(false);
                        let can_cmd = p.get("canCommand").and_then(|v| v.as_bool()).unwrap_or(false);
                        let agent = p.get("agent").and_then(|v| v.as_str()).unwrap_or("");
                        let model = p.get("model").and_then(|v| v.as_str()).unwrap_or("");
                        let branch = p.get("branch").and_then(|v| v.as_str()).unwrap_or("");
                        let status = p.get("status").and_then(|v| v.as_str()).unwrap_or("");
                        let me_tag = if is_me { "（当前栏）" } else { "" };
                        let role_tag = if can_cmd { "指挥" } else { "成员" };
                        let br_tag = if branch.is_empty() {
                            String::new()
                        } else {
                            format!(" · 分支 {branch}")
                        };
                        println!("- {alias}{me_tag} [{role_tag}] {agent}/{model}{br_tag} · {status}");
                    }
                }
                0
            }
            Ok((_, val)) => {
                eprintln!("{}", val.get("error").and_then(|v| v.as_str()).unwrap_or("查询协作桌失败"));
                1
            }
            Err(e) => {
                eprintln!("{e}");
                1
            }
        },

        "read" => {
            let Some(target) = args.get(1).map(String::as_str).filter(|s| !s.trim().is_empty()) else {
                eprintln!("缺少对方昵称。\n{DESK_USAGE}");
                return 2;
            };
            let path = format!("/read?target={}", url_encode_simple(target));
            match loopback_http_json(rec.port, &rec.token, "GET", &path, tab_id.as_deref(), cwd.as_deref(), None, 20) {
                Ok((_, val)) if val.get("ok").and_then(|v| v.as_bool()) == Some(true) => {
                    let alias = val.get("alias").and_then(|v| v.as_str()).unwrap_or(target);
                    let status = val.get("status").and_then(|v| v.as_str()).unwrap_or("");
                    let reply = val.get("lastReply").and_then(|v| v.as_str()).unwrap_or("");
                    let diff = val.get("changedFiles").and_then(|v| v.as_str()).unwrap_or("");
                    println!("[{alias} · {status}]");
                    if reply.is_empty() {
                        println!("（暂无回复）");
                    } else {
                        println!("{reply}");
                    }
                    if !diff.is_empty() {
                        println!("\n[工作区改动摘要]\n{diff}");
                    }
                    0
                }
                Ok((_, val)) => {
                    eprintln!("{}", val.get("error").and_then(|v| v.as_str()).unwrap_or("读取栏位失败"));
                    1
                }
                Err(e) => {
                    eprintln!("{e}");
                    1
                }
            }
        }

        "send" => {
            let mut target = String::new();
            let mut msg_parts: Vec<String> = Vec::new();
            let mut file_path: Option<String> = None;
            let mut wait = true;
            let mut timeout_secs: Option<u64> = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--to" => {
                        if let Some(v) = args.get(i + 1) {
                            target = v.clone();
                            i += 2;
                        } else {
                            i += 1;
                        }
                    }
                    "--file" => {
                        if let Some(v) = args.get(i + 1) {
                            file_path = Some(v.clone());
                            i += 2;
                        } else {
                            i += 1;
                        }
                    }
                    "--no-wait" => {
                        wait = false;
                        i += 1;
                    }
                    "--wait" => {
                        wait = true;
                        i += 1;
                    }
                    "--timeout" => {
                        if let Some(v) = args.get(i + 1) {
                            timeout_secs = v.parse().ok();
                            i += 2;
                        } else {
                            i += 1;
                        }
                    }
                    other => {
                        if target.is_empty() {
                            target = other.to_string();
                        } else {
                            msg_parts.push(other.to_string());
                        }
                        i += 1;
                    }
                }
            }
            let message = if let Some(fp) = file_path {
                match fs::read_to_string(&fp) {
                    Ok(t) => t,
                    Err(e) => {
                        eprintln!("读取消息文件失败（{fp}）: {e}");
                        return 1;
                    }
                }
            } else {
                msg_parts.join(" ")
            };
            if target.trim().is_empty() || message.trim().is_empty() {
                eprintln!("缺少对方昵称或消息正文。\n{DESK_USAGE}");
                return 2;
            }
            let body = serde_json::to_vec(&SendRequestBody {
                target: target.clone(),
                message,
                wait,
                timeout_secs,
            })
            .unwrap_or_default();
            let read_timeout = timeout_secs.unwrap_or(DEFAULT_WAIT_TIMEOUT_SECS) + 15;
            match loopback_http_json(
                rec.port,
                &rec.token,
                "POST",
                "/send",
                tab_id.as_deref(),
                cwd.as_deref(),
                Some(&body),
                read_timeout,
            ) {
                Ok((_, val)) if val.get("ok").and_then(|v| v.as_bool()) == Some(true) => {
                    let alias = val.get("targetAlias").and_then(|v| v.as_str()).unwrap_or(&target);
                    let rc = val.get("roundCount").and_then(|v| v.as_u64()).unwrap_or(0);
                    let mr = val.get("maxRounds").and_then(|v| v.as_u64()).unwrap_or(6);
                    let status = val.get("status").and_then(|v| v.as_str()).unwrap_or("completed");
                    if !wait {
                        println!("已向「{alias}」发出跨栏指令（状态：{status} · 第 {rc}/{mr} 轮）");
                        return 0;
                    }
                    let reply = val.get("reply").and_then(|v| v.as_str()).unwrap_or("");
                    let diff = val.get("changedFiles").and_then(|v| v.as_str()).unwrap_or("");
                    println!("[来自 {alias} 的回复 · 第 {rc}/{mr} 轮]");
                    println!("{reply}");
                    if !diff.is_empty() {
                        println!("\n[工作区改动摘要]\n{diff}");
                    }
                    0
                }
                Ok((_, val)) => {
                    eprintln!("{}", val.get("error").and_then(|v| v.as_str()).unwrap_or("跨栏发送被拒绝或失败"));
                    1
                }
                Err(e) => {
                    eprintln!("{e}");
                    1
                }
            }
        }

        _ => {
            eprintln!("未知子命令：{sub}\n{DESK_USAGE}");
            2
        }
    }
}
