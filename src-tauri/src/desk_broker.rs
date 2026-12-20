//! 多栏协作桌本机回环指挥代理与 `mesa_helper desk` 客户端（设计稿 `docs/design-collab-desk.md`）。
//! 绑定 `127.0.0.1:0` 回环端口，落盘 0600 `desk-broker.json`；执行指挥权、暂停、放行/自动档、轮次与预算上限、盲审屏障及出站脱敏。

mod adjudication;
mod auth;
mod cli;
mod http;
mod persistence;
mod questions;
pub mod review;
pub mod auto_collab;
pub(crate) mod mobile_review;
pub(crate) mod review_barrier;
pub mod review_integrity;
pub mod review_launch_guard;
pub mod review_reconcile;
mod support;
pub(crate) use auth::{issue_pane_token, PaneGrantPolicy};
pub(crate) use cli::helper_desk_cli;
pub use persistence::PersistedDeskDeliveryDto;
#[cfg(test)]
use cli::loopback_http_json;
#[cfg(test)]
use support::SendRequestBody;
use http::handle_http_request;
use crate::agent_dispatch::{
    capture_git_baseline, close_dispatch_run_ledger, compute_git_delta,
    evaluate_mechanical_verdict, open_dispatch_run_ledger, GitChangeBaseline, ReadonlyCapability,
};
use support::{
    clip_chars, discovery_path, emit_history_entry, emit_reply_ready, fast_git_branch,
    fast_git_numstat, invalidate_git_numstat, write_discovery_file, DeliveryOutcome,
    DeskPaneGitStat, DeskReplyItem, DiscoveryRecord,
};

use crate::sessions::redact_sensitive_text;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex};
use std::time::Duration;
use tauri::Emitter;

pub const TOOL_ENV: &str = "MESA_DESK_TOOL";

/// 供 `mesa_helper tell` / `peek claim` 子进程读取本机回环发现文件路径以触发秒级唤醒
pub(crate) fn discovery_file_path() -> Option<PathBuf> {
    discovery_path().ok()
}
pub const TOKEN_ENV: &str = "MESA_DESK_TOKEN";
const MAX_MESSAGE_CHARS: usize = 12_000;
const MAX_REPLY_CHARS: usize = 12_000;
const DEFAULT_WAIT_TIMEOUT_SECS: u64 = 600;
const MAX_WAIT_TIMEOUT_SECS: u64 = 1800;

fn default_permission_tier() -> String {
    "ask".into()
}

fn default_true_bool() -> bool {
    true
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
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
    /// `"discuss"` | `"ask"` | `"auto"` | `"full"`
    #[serde(default = "default_permission_tier")]
    pub permission_tier: String,
    /// 当前是否运行在原生聊天层协议通道（决定 ACP/原生沙箱是否具备硬只读能力）
    #[serde(default = "default_true_bool")]
    pub native_mode: bool,
    /// 是否运行在独立 Git 分支工作树
    #[serde(default)]
    pub isolated_worktree: bool,
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    /// 若该栏当前连接或订阅额度已耗尽/鉴权受阻，记录脱敏原因供派活前拦截
    #[serde(default)]
    pub quota_blocked: Option<String>,
    pub running: bool,
    pub busy: bool,
    pub awaiting_confirm: bool,
    #[serde(default)]
    pub last_reply: String,
    /// 该成员栏当前是否在多栏视图可见（列表视图下为 false 但进程与投递保活，R08/R13）
    #[serde(default = "default_true_bool")]
    pub visible: bool,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub run_id: Option<String>,
    #[serde(default)]
    pub generation: u64,
    #[serde(default)]
    pub grant_revision: u64,
    /// 待评审子会话拉进多栏视图时锁为只读卡（R07）
    #[serde(default)]
    pub review_readonly: bool,
    /// 同轮盲审隔离标识（未提交前禁读同轮同伴回复）
    #[serde(default)]
    pub blind_review_round: Option<String>,
    #[serde(default)]
    pub blind_submitted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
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
    /// 单桌累计 API 花费护栏（美元）；`None` 或 `<= 0` 表示不限
    #[serde(default)]
    pub budget_usd: Option<f64>,
    /// 单调递增同步版本号，用于拒绝乱序过期覆盖（R08）
    #[serde(default)]
    pub sync_revision: u64,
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
            budget_usd: None,
            sync_revision: 0,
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
    pub cost_usd: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_summary: Option<crate::usage::cost_accounting::CostAccountingSummaryDto>,
}

#[derive(Debug, Clone)]
struct PendingDelivery {
    id: String,
    run_id: Option<String>,
    desk_id: String,
    from_tab_id: String,
    from_alias: String,
    target_tab_id: String,
    target_alias: String,
    target_agent: String,
    target_cwd: String,
    target_readonly: ReadonlyCapability,
    scope: Vec<String>,
    verify_cmd: Option<String>,
    verify_approved: bool,
    git_baseline: Option<GitChangeBaseline>,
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
    /// 上次应用退出或崩溃遗留、等待用户在协作桌顶条确认是否重派的中断派活单
    interrupted: Vec<PersistedDeskDeliveryDto>,
    /// `<config_root>/desk-deliveries.json` 持久化落盘路径
    persist_path: Option<PathBuf>,
    /// 同伴中途提问待答池（`desk ask` -> `desk answer` 或界面代答）
    questions: HashMap<String, questions::PendingQuestion>,
    /// 每栏在当前被派活任务内的已提问计数（每次收到新 `desk send` 时重置，防死循环）
    question_counts: HashMap<String, usize>,
    /// 按 `(desk_id, from_tab_id, batch)` 暂存同批并行任务已完工回信，齐活后合并一次唤醒指挥栏
    batch_buffers: HashMap<(String, String, String), Vec<DeskReplyItem>>,
    /// 当前协作桌全部关联会话的累计按量 API 计价花费（美元，与统计页同口径）
    current_cost_usd: f64,
    /// 当前协作桌是否存在缺少定价的按量 API 模型（V15B：缺价格不记作免费，开启花费上限时拦截自动继续派活）
    has_unpriced_api_usage: bool,
    unpriced_models: Vec<String>,
    /// 每栏作用域令牌与授权修订号登记表
    auth: auth::BrokerAuthState,
    poll_history: HashMap<(String, String), Vec<std::time::Instant>>,
    emitter: Option<EventEmitter>,
}

struct BrokerRuntime {
    inner: Arc<Mutex<BrokerInner>>,
    #[cfg(test)]
    wake_token: String,
    port: u16,
    stop: Arc<AtomicBool>,
    server: Arc<tiny_http::Server>,
    discovery_path: Option<PathBuf>,
}

static BROKER: LazyLock<Mutex<Option<BrokerRuntime>>> = LazyLock::new(|| Mutex::new(None));

fn start_broker_with(
    emitter: EventEmitter,
    discovery_override: Option<PathBuf>,
    persist_override: Option<PathBuf>,
    use_global_tokens: bool,
) -> Result<BrokerRuntime, String> {
    let server = tiny_http::Server::http("127.0.0.1:0")
        .map_err(|e| format!("启动协作桌本机回环服务失败: {e}"))?;
    let port = match server.server_addr() {
        tiny_http::ListenAddr::IP(SocketAddr::V4(addr)) => addr.port(),
        tiny_http::ListenAddr::IP(SocketAddr::V6(addr)) => addr.port(),
        #[allow(unreachable_patterns)]
        _ => return Err("无法获取协作桌监听端口".into()),
    };
    let wake_token = format!(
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
                wake_token: wake_token.clone(),
            },
        )?;
    }
    let persist_path = match persist_override {
        Some(p) => Some(p),
        None => persistence::default_deliveries_path(),
    };
    let interrupted = persistence::load_interrupted_on_boot(persist_path.as_deref());
    let inner = Arc::new(Mutex::new(BrokerInner {
        state: DeskStateSnapshot::default(),
        deliveries: HashMap::new(),
        interrupted,
        persist_path,
        questions: HashMap::new(),
        question_counts: HashMap::new(),
        batch_buffers: HashMap::new(),
        current_cost_usd: 0.0,
        has_unpriced_api_usage: false,
        unpriced_models: Vec::new(),
        auth: auth::BrokerAuthState::new(use_global_tokens),
        poll_history: HashMap::new(),
        emitter: Some(emitter),
    }));
    let stop = Arc::new(AtomicBool::new(false));
    let server = Arc::new(server);

    let srv_bg = server.clone();
    let stop_bg = stop.clone();
    let inner_bg = inner.clone();
    let wake_bg = wake_token.clone();
    std::thread::Builder::new()
        .name("mesa-desk-broker".into())
        .spawn(move || {
            while !stop_bg.load(Ordering::Acquire) {
                match srv_bg.recv_timeout(Duration::from_millis(200)) {
                    Ok(Some(rq)) => {
                        let i = inner_bg.clone();
                        let w = wake_bg.clone();
                        std::thread::spawn(move || handle_http_request(i, w, rq));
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
        wake_token,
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
    let rt = start_broker_with(emitter, None, None, true)?;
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
    let q_stopped = questions::stop_all_questions(&mut guard.questions, emitter.as_ref(), reason);
    guard.batch_buffers.clear();
    let count = items.len() + q_stopped;
    drop(guard);
    persistence::flush_persisted_deliveries(inner);
    for d in items {
        close_dispatch_run_ledger(d.run_id.as_deref(), "stopped", None, Some(reason));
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
            None,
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
                verdict: None,
                error: Some(reason.to_string()),
                round_count,
                max_rounds,
            },
        );
    }
    count
}

/// 应用退出时清理协作桌本机回环服务与 0600 发现文件，但将在途派活单保留落盘待下次启动恢复
pub(crate) fn shutdown() {
    let mut guard = BROKER.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(rt) = guard.take() {
        persistence::preserve_and_wake_on_shutdown(&rt.inner);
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
    if let Some(ref edited) = edited_message {
        crate::agent_dispatch::ensure_no_embedded_secrets(&[("修改后的跨栏指令", edited)])?;
    }
    // 先在锁外按目标栏目录采集放行瞬间的 Git 基线并建 Run 账本，避免持锁起 git 子进程或写 SQLite
    let pre_meta = {
        let guard = inner.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .deliveries
            .get(delivery_id)
            .filter(|d| !d.approved)
            .map(|d| {
                (
                    d.id.clone(),
                    d.from_alias.clone(),
                    d.target_alias.clone(),
                    d.target_agent.clone(),
                    d.target_cwd.clone(),
                    d.target_readonly,
                    d.wait || d.notify_on_finish,
                )
            })
    };
    let captured_base = pre_meta
        .as_ref()
        .filter(|m| m.6)
        .and_then(|m| capture_git_baseline(&m.4));
    let opened_run = pre_meta.as_ref().and_then(|m| {
        let perm = if m.5 == ReadonlyCapability::Writable {
            "write_tree"
        } else {
            "discuss"
        };
        open_dispatch_run_ledger(&m.0, &m.1, &m.2, &m.3, &m.4, perm)
    });

    let (emitter, payload, fire_and_forget_snap) = {
        let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(d) = guard.deliveries.get_mut(delivery_id) else {
            close_dispatch_run_ledger(opened_run.as_deref(), "stopped", None, Some("指令已过期"));
            return Err("该跨栏指令已过期或已处理".into());
        };
        if d.approved {
            close_dispatch_run_ledger(opened_run.as_deref(), "stopped", None, Some("重复放行"));
            return Ok(());
        }
        if let Some(edited) = edited_message.map(|s| redact_sensitive_text(&clip_chars(&s, MAX_MESSAGE_CHARS))) {
            if !edited.is_empty() {
                d.message = edited;
            }
        }
        d.approved = true;
        if d.verify_cmd.is_some() {
            d.verify_approved = true;
        }
        if captured_base.is_some() {
            d.git_baseline = captured_base;
        }
        if d.run_id.is_none() {
            d.run_id = opened_run;
        }
        let payload = serde_json::json!({
            "deliveryId": d.id,
            "deskId": d.desk_id,
            "fromTabId": d.from_tab_id,
            "fromAlias": d.from_alias,
            "targetTabId": d.target_tab_id,
            "targetAlias": d.target_alias,
            "message": d.message,
            "scope": d.scope,
            "verify": d.verify_cmd,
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
    persistence::flush_persisted_deliveries(inner);
    if let Some(ref emit) = emitter {
        emit("desk:deliver", payload);
        if let Some(d) = fire_and_forget_snap {
            close_dispatch_run_ledger(d.run_id.as_deref(), "completed", Some(0), None);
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
    persistence::flush_persisted_deliveries(inner);
    close_dispatch_run_ledger(pending.run_id.as_deref(), "stopped", None, Some(&err_msg));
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
        None,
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
                verdict: None,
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
            verdict: None,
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
    persistence::flush_persisted_deliveries(inner);
    invalidate_git_numstat(&d.target_cwd);
    let delta = compute_git_delta(&d.target_cwd, d.git_baseline.as_ref());
    let changed_files = delta.summary_text;
    let clean_err = error
        .map(|e| redact_sensitive_text(e.trim()))
        .filter(|e| !e.is_empty());
    let verdict = if clean_err.is_none() {
        Some(evaluate_mechanical_verdict(
            &d.target_cwd,
            &d.scope,
            d.verify_cmd.as_deref(),
            d.target_readonly,
            &delta.touched_paths,
            delta.touched_project_toml,
            d.verify_approved,
            delta.scope_verifiable,
        ))
    } else {
        None
    };
    let raw_reply_clean = redact_sensitive_text(&clip_chars(&reply_text, MAX_REPLY_CHARS));
    // 把 Mesa 程序独立跑出的机械核验结论置顶在回信第一行，不盲信子 Agent 自述
    let clean_reply = if let Some(ref v) = verdict {
        let mut block = v.header.clone();
        if (v.status == "failed" || !v.verify_output.is_empty()) && !v.verify_output.trim().is_empty() {
            block.push_str("\n验收输出：\n");
            block.push_str(v.verify_output.trim());
        }
        if !raw_reply_clean.is_empty() {
            block.push_str("\n\n");
            block.push_str(&raw_reply_clean);
        }
        block
    } else {
        raw_reply_clean
    };
    let ok = clean_err.is_none();
    let status_str = if ok { "completed" } else { "error" };
    let elapsed_ms = d.started_at.elapsed().as_millis() as u64;
    let run_status = if !ok {
        "failed"
    } else if verdict.as_ref().is_some_and(|v| v.status == "failed") {
        "failed"
    } else {
        "completed"
    };
    let run_reason = clean_err
        .as_deref()
        .or_else(|| verdict.as_ref().filter(|v| v.status == "failed").map(|v| v.header.as_str()));
    close_dispatch_run_ledger(
        d.run_id.as_deref(),
        run_status,
        verdict.as_ref().and_then(|v| v.verify_exit_code),
        run_reason,
    );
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
        verdict.as_ref(),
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
                verdict: verdict.clone(),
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
            verdict,
            error: clean_err,
            round_count: d.round_number,
            max_rounds: d.max_rounds,
        },
    );
    Ok(())
}

fn sync_state_in(inner: &Mutex<BrokerInner>, mut state: DeskStateSnapshot) {
    let should_pause_flush = state.paused;
    let (orphaned, same_desk, remaining_tabs, max_rounds, round_count, emitter) = {
        let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
        if adjudication::should_reject_stale_sync(&g.state, &state) {
            return;
        }
        let same_desk = g.state.active && g.state.desk_id == state.desk_id;
        // 保留 Rust 侧权威已用轮次（前端调高上限或重置时取前端）
        let preserved_rounds = if same_desk && state.round_count < g.state.round_count {
            g.state.round_count
        } else {
            state.round_count
        };
        let pane_ids: std::collections::HashSet<String> =
            state.panes.iter().map(|p| p.tab_id.clone()).collect();
        let mut orphaned = Vec::new();
        if !same_desk {
            orphaned.extend(g.deliveries.drain().map(|(_, d)| {
                (d, "协作桌已重新开桌或切换，旧跨栏指令已取消".to_string())
            }));
            g.question_counts.clear();
            g.batch_buffers.clear();
        } else {
            let stale_keys: Vec<String> = g
                .deliveries
                .iter()
                .filter(|(_, d)| !pane_ids.contains(&d.target_tab_id))
                .map(|(k, _)| k.clone())
                .collect();
            for k in stale_keys {
                if let Some(d) = g.deliveries.remove(&k) {
                    let msg = format!("目标栏「{}」已离开协作桌或切换对话，本次跨栏指令已取消", d.target_alias);
                    orphaned.push((d, msg));
                }
            }
            g.batch_buffers
                .retain(|(_, from_tab, _), _| pane_ids.contains(from_tab));
        }
        let emitter_clone = g.emitter.clone();
        questions::sweep_orphaned_questions(&mut g.questions, same_desk, &pane_ids, emitter_clone.as_ref());
        let incoming_desk_id = state.desk_id.clone();
        if same_desk {
            for pane in &mut state.panes {
                if let Some(previous) = g.state.panes.iter().find(|p| p.tab_id == pane.tab_id
                    && p.run_id == pane.run_id && p.generation == pane.generation)
                {
                    if previous.grant_revision > pane.grant_revision {
                        pane.grant_revision = previous.grant_revision;
                        pane.permission_tier.clone_from(&previous.permission_tier);
                        pane.effort.clone_from(&previous.effort);
                    }
                }
                if pane.review_readonly || review_barrier::is_independent_reviewer_readonly_pane(&incoming_desk_id, pane) {
                    pane.permission_tier = "discuss".into();
                }
            }
        } else {
            for pane in &mut state.panes {
                if pane.review_readonly || review_barrier::is_independent_reviewer_readonly_pane(&incoming_desk_id, pane) {
                    pane.permission_tier = "discuss".into();
                }
            }
        }
        g.state = state;
        g.state.round_count = preserved_rounds;
        let g_ref = &mut *g;
        g_ref.auth.sync_state(&g_ref.state);
        (
            orphaned,
            same_desk,
            pane_ids,
            g.state.max_rounds,
            g.state.round_count,
            g.emitter.clone(),
        )
    };
    if !orphaned.is_empty() {
        persistence::flush_persisted_deliveries(inner);
    }
    for (d, reason) in orphaned {
        close_dispatch_run_ledger(d.run_id.as_deref(), "failed", None, Some(&reason));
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
            "error",
            &d.message,
            "",
            "",
            None,
            Some(&reason),
            elapsed_ms,
        );
        if d.notify_on_finish && !d.wait && same_desk && remaining_tabs.contains(&d.from_tab_id) {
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
                    ok: false,
                    status: "error".into(),
                    reply: String::new(),
                    changed_files: String::new(),
                    verdict: None,
                    error: Some(reason.clone()),
                    elapsed_ms,
                },
            );
        }
        wake_delivery(
            &d,
            DeliveryOutcome {
                ok: false,
                status: "error".into(),
                reply: String::new(),
                changed_files: String::new(),
                verdict: None,
                error: Some(reason),
                round_count,
                max_rounds,
            },
        );
    }
    if should_pause_flush {
        let _ = stop_all_in(inner, "用户已暂停协作桌");
    }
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
                let stale = rt
                    .inner
                    .lock()
                    .map(|inner| adjudication::should_reject_stale_sync(&inner.state, &state))
                    .unwrap_or(false);
                if stale {
                    return Ok(DeskBrokerInfoDto {
                        active: true,
                        port: Some(rt.port),
                        tool_path,
                        pane_branches: HashMap::new(),
                        pane_stats: HashMap::new(),
                        cost_usd: None,
                        cost_summary: None,
                    });
                }
                let _ = stop_all_in(&rt.inner, "协作桌已关闭");
                if let Ok(mut inner) = rt.inner.lock() {
                    let inner = &mut *inner;
                    inner.state = DeskStateSnapshot::default();
                    inner.auth.sync_state(&inner.state);
                }
            }
            return Ok(DeskBrokerInfoDto {
                active: false,
                port: None,
                tool_path,
                pane_branches: HashMap::new(),
                pane_stats: HashMap::new(),
                cost_usd: None,
                cost_summary: None,
            });
        }
        let mut pane_branches = HashMap::new();
        let mut pane_stats = HashMap::new();
        let mut session_pairs: Vec<(String, String)> = Vec::new();
        // 同一次同步里共享同一目录的多栏只算一次 git_numstat，避免重复读缓存或起子进程
        let mut cwd_stat_memo: HashMap<String, Option<DeskPaneGitStat>> = HashMap::new();
        let runs = state.panes.iter().any(|pane| pane.run_id.is_some())
            .then(crate::runs::db).transpose()?;
        let incoming_desk_id = state.desk_id.clone();
        for p in &mut state.panes {
            if let (Some(conn), Some(run_id)) = (&runs, &p.run_id) {
                p.review_readonly |= crate::runs::run_has_pending_review(conn, run_id)?;
            }
            if p.review_readonly || review_barrier::is_independent_reviewer_readonly_pane(&incoming_desk_id, p) {
                p.permission_tier = "discuss".into();
            }
            if p.quota_blocked.as_deref().map(str::trim).unwrap_or("").is_empty() {
                p.quota_blocked = crate::subscription_quota::cached_quota_exhaustion_reason(
                    &p.agent_id,
                    p.profile_id.as_deref(),
                );
            }
            if let Some(sid) = p.session_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                let pair = (p.agent_id.clone(), sid.to_string());
                if !session_pairs.contains(&pair) {
                    session_pairs.push(pair);
                }
            }
            if p.branch.as_deref().map(str::trim).unwrap_or("").is_empty() && !p.cwd.is_empty() {
                if let Some(br) = fast_git_branch(&p.cwd) {
                    p.branch = Some(br.clone());
                }
            }
            if let Some(ref br) = p.branch {
                pane_branches.insert(p.tab_id.clone(), br.clone());
                let st_opt = cwd_stat_memo
                    .entry(p.cwd.clone())
                    .or_insert_with(|| fast_git_numstat(&p.cwd))
                    .clone();
                if let Some(st) = st_opt {
                    if st.add > 0 || st.del > 0 {
                        pane_stats.insert(p.tab_id.clone(), st);
                    }
                }
            }
        }
        let summary_opt = crate::usage::cost_accounting::sessions_cost_summary_cached(&session_pairs);
        let cost_opt = summary_opt.as_ref().and_then(|s| s.api_cost_usd).filter(|&v| v > 0.0);
        let (inner, port) = ensure_running(&app)?;
        if let Ok(mut g) = inner.lock() {
            g.current_cost_usd = summary_opt.as_ref().and_then(|s| s.api_cost_usd).unwrap_or(0.0);
            g.has_unpriced_api_usage = summary_opt.as_ref().is_some_and(|s| s.cost_partial);
            g.unpriced_models = summary_opt.as_ref().map(|s| s.unpriced_models.clone()).unwrap_or_default();
        }
        sync_state_in(&inner, state);
        Ok(DeskBrokerInfoDto { active: true, port: Some(port), tool_path, pane_branches, pane_stats, cost_usd: cost_opt, cost_summary: summary_opt })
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

#[tauri::command]
pub async fn desk_answer_question(
    question_id: String,
    answer: String,
    answered_by: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let inner = {
            let guard = BROKER.lock().unwrap_or_else(|e| e.into_inner());
            guard.as_ref().map(|rt| rt.inner.clone())
        };
        let Some(inner) = inner else {
            return Err("当前未开启多栏协作桌".into());
        };
        let who = answered_by
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "用户".into());
        questions::answer_question_in(&inner, Some(question_id.trim()), &answer, &who, None)
            .map(|_| ())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn desk_list_interrupted_deliveries(
    app: tauri::AppHandle,
) -> Result<Vec<PersistedDeskDeliveryDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (inner, _) = ensure_running(&app)?;
        Ok(persistence::list_interrupted_in(&inner))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn desk_clear_interrupted_deliveries(app: tauri::AppHandle, ids: Option<Vec<String>>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (inner, _) = ensure_running(&app)?;
        persistence::clear_interrupted_in(&inner, ids);
        Ok(())
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn desk_requeue_interrupted_delivery(app: tauri::AppHandle, id: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (inner, _) = ensure_running(&app)?;
        persistence::requeue_interrupted_in(&inner, id.trim())
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn desk_save_summary_note(cwd: Option<String>, content: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || persistence::save_summary_note_at(cwd.as_deref(), &content, None))
        .await.map_err(|e| e.to_string())?
}

/// 后端原子改档判定（R07 / R09 / T16a 只读评审锁）
#[tauri::command]
pub async fn desk_adjudicate_tier_change(
    req: adjudication::TierChangeRequestDto,
) -> Result<adjudication::TierChangeVerdictDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let inner = BROKER.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map(|rt| rt.inner.clone())
            .ok_or_else(|| "协作桌尚未启动，无法进行改档原子判定".to_string())?;
        adjudication::adjudicate_tier_change_in(&inner, &req)
    }).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests;
