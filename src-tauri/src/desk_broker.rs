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

mod cli;
mod support;
pub(crate) use cli::helper_desk_cli;
#[cfg(test)]
use cli::loopback_http_json;
use cli::url_decode_simple;
use support::{
    clip_chars, discovery_path, emit_history_entry, emit_reply_ready, fast_git_branch,
    fast_git_numstat, git_changes_summary, header_val, invalidate_git_numstat, json_resp,
    resolve_caller, resolve_target, write_discovery_file, DeliveryOutcome, DeskPaneGitStat,
    DeskReplyItem, DiscoveryRecord, SendRequestBody,
};

use crate::sessions::redact_sensitive_text;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex};
use std::time::Duration;
use tauri::Emitter;

pub const TOOL_ENV: &str = "MESA_DESK_TOOL";
pub const TAB_ENV: &str = "MESA_DESK_TAB";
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
    20
}

const UNLIMITED_MAX_ROUNDS: usize = 999;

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
    pub pane_branches: HashMap<String, String>,
    pub pane_stats: HashMap<String, DeskPaneGitStat>,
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
    wait: bool,
    notify_on_finish: bool,
    batch: Option<String>,
    round_number: usize,
    max_rounds: usize,
    started_at: std::time::Instant,
    waiter: Arc<(Mutex<Option<DeliveryOutcome>>, Condvar)>,
}

/// 测试与正式共用的事件发射回调抽象，避免单测依赖 Tauri AppHandle
type EventEmitter = Arc<dyn Fn(&str, serde_json::Value) + Send + Sync>;

struct BrokerInner {
    state: DeskStateSnapshot,
    deliveries: HashMap<String, PendingDelivery>,
    /// 按 `(desk_id, from_tab_id, batch)` 暂存同批并行任务已完工回信，齐活后合并一次唤醒指挥栏
    batch_buffers: HashMap<(String, String, String), Vec<DeskReplyItem>>,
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
            let (
                delivery_id,
                waiter,
                emit_event,
                emit_payload,
                target_alias,
                round_num,
                max_rounds,
                needs_approval,
                notify_on_finish,
                batch_clean,
            ) = {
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

                if guard.state.max_rounds < UNLIMITED_MAX_ROUNDS
                    && guard.state.round_count >= guard.state.max_rounds
                {
                    let _ = rq.respond(json_resp(
                        429,
                        serde_json::json!({
                            "ok": false,
                            "error": format!(
                                "已达到本桌 AI 跨栏互发上限（{}/{} 次），请立即停止派发并向用户汇报当前进展，等用户在协作桌顶条调高上限后再继续",
                                guard.state.round_count, guard.state.max_rounds
                            ),
                        }),
                    ));
                    return;
                }

                // 防撞车护栏：目标栏正忙、卡在工具审批或已有未处理跨栏派发时，拒绝叠发防串台
                if target.awaiting_confirm {
                    let _ = rq.respond(json_resp(
                        409,
                        serde_json::json!({
                            "ok": false,
                            "error": format!(
                                "目标栏「{}」正在等待用户批准工具操作，请先向用户说明或稍后再发",
                                target.alias
                            ),
                        }),
                    ));
                    return;
                }
                let already_pending_for_target = guard
                    .deliveries
                    .values()
                    .any(|d| d.target_tab_id == target.tab_id);
                if target.busy || already_pending_for_target {
                    let _ = rq.respond(json_resp(
                        409,
                        serde_json::json!({
                            "ok": false,
                            "error": format!(
                                "目标栏「{}」正在处理上一轮或已有待处理跨栏指令，为避免串台本次未投递；请稍后先用 mesa_helper desk list 确认空闲再发",
                                target.alias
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
                let notify_on_finish = !req_body.wait && req_body.notify_on_finish;
                let batch_clean = req_body
                    .batch
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| s.chars().take(48).collect::<String>());
                let track_completion = req_body.wait || notify_on_finish;
                guard.state.round_count += 1;
                let round_num = guard.state.round_count;
                let max_rounds = guard.state.max_rounds;
                let desk_id = guard.state.desk_id.clone();

                let waiter = Arc::new((Mutex::new(None), Condvar::new()));
                if track_completion || needs_approval {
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
                            wait: req_body.wait,
                            notify_on_finish,
                            batch: batch_clean.clone(),
                            round_number: round_num,
                            max_rounds,
                            started_at: std::time::Instant::now(),
                            waiter: waiter.clone(),
                        },
                    );
                }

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
                    "notifyOnFinish": notify_on_finish,
                    "batch": batch_clean,
                });
                let emitter = guard.emitter.clone();
                if !track_completion && !needs_approval {
                    emit_history_entry(
                        emitter.as_ref(),
                        &delivery_id,
                        &desk_id,
                        round_num,
                        &from_tab_id,
                        &from_alias,
                        &target.tab_id,
                        &target.alias,
                        "dispatched",
                        &clean_msg,
                        "",
                        "",
                        None,
                        0,
                    );
                }
                (
                    delivery_id,
                    waiter,
                    emitter.map(|e| (e, ev_name)),
                    payload,
                    target.alias,
                    round_num,
                    max_rounds,
                    needs_approval,
                    notify_on_finish,
                    batch_clean,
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
                        "notifyOnFinish": notify_on_finish,
                        "batch": batch_clean,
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
            let (removed, emitter) = match inner.lock() {
                Ok(mut guard) => (guard.deliveries.remove(&delivery_id), guard.emitter.clone()),
                Err(_) => (None, None),
            };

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
                    let err_msg = format!(
                        "等待「{target_alias}」回复超过 {timeout_secs} 秒（对方可能仍在运行或等待用户审批，可用 mesa_helper desk read {target_alias} 查看进展）"
                    );
                    if let Some(d) = removed {
                        emit_history_entry(
                            emitter.as_ref(),
                            &d.id,
                            &d.desk_id,
                            d.round_number,
                            &d.from_tab_id,
                            &d.from_alias,
                            &d.target_tab_id,
                            &d.target_alias,
                            "timeout",
                            &d.message,
                            "",
                            "",
                            Some(&err_msg),
                            d.started_at.elapsed().as_millis() as u64,
                        );
                    }
                    let _ = rq.respond(json_resp(
                        504,
                        serde_json::json!({
                            "ok": false,
                            "status": "timeout",
                            "targetAlias": target_alias,
                            "error": err_msg,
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
        batch_buffers: HashMap::new(),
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
    let emitter = guard.emitter.clone();
    let items: Vec<PendingDelivery> = guard.deliveries.drain().map(|(_, v)| v).collect();
    guard.batch_buffers.clear();
    let count = items.len();
    drop(guard);
    for d in items {
        emit_history_entry(
            emitter.as_ref(),
            &d.id,
            &d.desk_id,
            d.round_number,
            &d.from_tab_id,
            &d.from_alias,
            &d.target_tab_id,
            &d.target_alias,
            "paused",
            &d.message,
            "",
            "",
            Some(reason),
            d.started_at.elapsed().as_millis() as u64,
        );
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
    let (emitter, payload, fire_and_forget_snap) = {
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
            "wait": d.wait,
            "notifyOnFinish": d.notify_on_finish,
            "batch": d.batch,
        });
        let faf = if !d.wait && !d.notify_on_finish {
            guard.deliveries.remove(delivery_id)
        } else {
            None
        };
        (guard.emitter.clone(), payload, faf)
    };
    if let Some(ref emit) = emitter {
        emit("desk:deliver", payload);
        if let Some(d) = fire_and_forget_snap {
            emit_history_entry(
                Some(emit),
                &d.id,
                &d.desk_id,
                d.round_number,
                &d.from_tab_id,
                &d.from_alias,
                &d.target_tab_id,
                &d.target_alias,
                "dispatched",
                &d.message,
                "",
                "",
                None,
                d.started_at.elapsed().as_millis() as u64,
            );
        }
    }
    Ok(())
}

fn finish_async_reply(inner: &Mutex<BrokerInner>, item: DeskReplyItem) {
    let flush: Option<(Option<EventEmitter>, String, String, String, Option<String>, Vec<DeskReplyItem>)> = {
        let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.state.paused || !guard.state.active {
            return;
        }
        let emitter = guard.emitter.clone();
        if let Some(ref bid) = item.batch {
            let key = (item.desk_id.clone(), item.from_tab_id.clone(), bid.clone());
            let still_running = guard.deliveries.values().any(|d| {
                d.notify_on_finish
                    && d.desk_id == item.desk_id
                    && d.from_tab_id == item.from_tab_id
                    && d.batch.as_deref() == Some(bid.as_str())
            });
            let buf = guard.batch_buffers.entry(key.clone()).or_default();
            buf.push(item.clone());
            if still_running {
                None
            } else {
                let ready = guard.batch_buffers.remove(&key).unwrap_or_default();
                Some((
                    emitter,
                    item.desk_id,
                    item.from_tab_id,
                    item.from_alias,
                    Some(bid.clone()),
                    ready,
                ))
            }
        } else {
            Some((
                emitter,
                item.desk_id.clone(),
                item.from_tab_id.clone(),
                item.from_alias.clone(),
                None,
                vec![item],
            ))
        }
    };
    if let Some((emitter, desk_id, to_tab, to_alias, batch, items)) = flush {
        emit_reply_ready(emitter.as_ref(), &desk_id, &to_tab, &to_alias, batch.as_deref(), &items);
    }
}

fn reject_delivery_in(
    inner: &Mutex<BrokerInner>,
    delivery_id: &str,
    reason: Option<String>,
) -> Result<(), String> {
    let (pending, round_count, max_rounds, emitter) = {
        let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(d) = guard.deliveries.remove(delivery_id) else {
            return Ok(());
        };
        // 拒绝不消耗协作轮次计数
        if guard.state.round_count > 0 {
            guard.state.round_count -= 1;
        }
        (d, guard.state.round_count, guard.state.max_rounds, guard.emitter.clone())
    };
    let err_msg = reason
        .map(|r| redact_sensitive_text(r.trim()))
        .filter(|r| !r.is_empty())
        .unwrap_or_else(|| "用户拒绝了本次跨栏派发，请先停下向用户确认".into());
    let elapsed_ms = pending.started_at.elapsed().as_millis() as u64;
    emit_history_entry(
        emitter.as_ref(),
        &pending.id,
        &pending.desk_id,
        pending.round_number,
        &pending.from_tab_id,
        &pending.from_alias,
        &pending.target_tab_id,
        &pending.target_alias,
        "rejected",
        &pending.message,
        "",
        "",
        Some(&err_msg),
        elapsed_ms,
    );
    if pending.notify_on_finish && !pending.wait {
        finish_async_reply(
            inner,
            DeskReplyItem {
                delivery_id: pending.id.clone(),
                desk_id: pending.desk_id.clone(),
                from_tab_id: pending.from_tab_id.clone(),
                from_alias: pending.from_alias.clone(),
                target_tab_id: pending.target_tab_id.clone(),
                target_alias: pending.target_alias.clone(),
                round_number: pending.round_number,
                max_rounds: pending.max_rounds,
                batch: pending.batch.clone(),
                ok: false,
                status: "rejected".into(),
                reply: String::new(),
                changed_files: String::new(),
                error: Some(err_msg.clone()),
                elapsed_ms,
            },
        );
    }
    wake_delivery(
        &pending,
        DeliveryOutcome {
            ok: false,
            status: "rejected".into(),
            reply: String::new(),
            changed_files: String::new(),
            error: Some(err_msg),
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
    let (pending, emitter) = {
        let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
        (guard.deliveries.remove(delivery_id), guard.emitter.clone())
    };
    let Some(d) = pending else {
        return Ok(());
    };
    invalidate_git_numstat(&d.target_cwd);
    let changed_files = git_changes_summary(&d.target_cwd);
    let clean_reply = redact_sensitive_text(&clip_chars(&reply_text, MAX_REPLY_CHARS));
    let clean_err = error
        .map(|e| redact_sensitive_text(e.trim()))
        .filter(|e| !e.is_empty());
    let ok = clean_err.is_none();
    let status_str = if ok { "completed" } else { "error" };
    let elapsed_ms = d.started_at.elapsed().as_millis() as u64;
    emit_history_entry(
        emitter.as_ref(),
        &d.id,
        &d.desk_id,
        d.round_number,
        &d.from_tab_id,
        &d.from_alias,
        &d.target_tab_id,
        &d.target_alias,
        status_str,
        &d.message,
        &clean_reply,
        &changed_files,
        clean_err.as_deref(),
        elapsed_ms,
    );
    if d.notify_on_finish && !d.wait {
        finish_async_reply(
            inner,
            DeskReplyItem {
                delivery_id: d.id.clone(),
                desk_id: d.desk_id.clone(),
                from_tab_id: d.from_tab_id.clone(),
                from_alias: d.from_alias.clone(),
                target_tab_id: d.target_tab_id.clone(),
                target_alias: d.target_alias.clone(),
                round_number: d.round_number,
                max_rounds: d.max_rounds,
                batch: d.batch.clone(),
                ok,
                status: status_str.into(),
                reply: clean_reply.clone(),
                changed_files: changed_files.clone(),
                error: clean_err.clone(),
                elapsed_ms,
            },
        );
    }
    wake_delivery(
        &d,
        DeliveryOutcome {
            ok,
            status: status_str.into(),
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
    mut state: DeskStateSnapshot,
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
                pane_branches: HashMap::new(),
                pane_stats: HashMap::new(),
            });
        }
        let mut pane_branches = HashMap::new();
        let mut pane_stats = HashMap::new();
        for p in &mut state.panes {
            if p.branch.as_deref().map(str::trim).unwrap_or("").is_empty() && !p.cwd.is_empty() {
                if let Some(br) = fast_git_branch(&p.cwd) {
                    p.branch = Some(br.clone());
                }
            }
            if let Some(ref br) = p.branch {
                pane_branches.insert(p.tab_id.clone(), br.clone());
                if let Some(st) = fast_git_numstat(&p.cwd) {
                    if st.add > 0 || st.del > 0 {
                        pane_stats.insert(p.tab_id.clone(), st);
                    }
                }
            }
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
            pane_branches,
            pane_stats,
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

// ===== mesa_helper desk 客户端拆至 desk_broker/cli.rs =====

#[cfg(test)]
mod tests;
