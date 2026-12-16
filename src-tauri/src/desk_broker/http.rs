//! 多栏协作桌本机 HTTP 路由处理（`/list`、`/read`、`/send`），自 `desk_broker.rs` 拆出。

use super::auth::{authenticate_pane_request, ensure_target_allowed, DeskOp};
use super::cli::url_decode_simple;
use super::support::{
    clip_chars, emit_history_entry, git_changes_summary, header_val, json_resp, resolve_target,
    SendRequestBody,
};
use super::{
    BrokerInner, DeskPaneSnapshot, PendingDelivery, DEFAULT_WAIT_TIMEOUT_SECS, MAX_MESSAGE_CHARS,
    MAX_REPLY_CHARS, MAX_WAIT_TIMEOUT_SECS, UNLIMITED_MAX_ROUNDS,
};
use crate::agent_dispatch::{
    capture_git_baseline, check_delegation_hierarchy_and_escalation, classify_readonly_capability,
    ensure_no_embedded_secrets, ensure_valid_depth, is_verify_in_project_allowlist,
    normalize_scope_rules, open_dispatch_run_ledger, ReadonlyCapability,
};
use crate::sessions::redact_sensitive_text;
use std::io::Read;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

/// 统一生成各栏状态文案（`/list` 与 `/read` 共用，避免重复分叉）
pub(super) fn pane_status_label(p: &DeskPaneSnapshot, verbose_idle: bool) -> &'static str {
    if p.awaiting_confirm {
        "等你批准"
    } else if p.busy {
        "运行中"
    } else if p.running {
        "空闲"
    } else if verbose_idle {
        "未启动（收到消息将自动启动）"
    } else {
        "未启动"
    }
}

pub(super) fn handle_http_request(
    inner: Arc<Mutex<BrokerInner>>,
    wake_token: String,
    rq: tiny_http::Request,
) {
    let Some(bearer) = header_val(&rq, "Authorization")
        .and_then(|v| v.strip_prefix("Bearer ").map(str::trim).map(str::to_string))
        .filter(|t| !t.is_empty())
    else {
        let _ = rq.respond(json_resp(
            401,
            serde_json::json!({ "ok": false, "error": "未授权的协作桌请求" }),
        ));
        return;
    };

    // 服务端彻底忽略客户端自报的 X-Mesa-Tab-Id / X-Mesa-Cwd 请求头，一律按每栏令牌鉴权
    let url = rq.url().to_string();
    let (path, query) = url.split_once('?').unwrap_or((url.as_str(), ""));

    match (rq.method(), path) {
        (tiny_http::Method::Post, "/mail-wake") => {
            if bearer != wake_token {
                let _ = rq.respond(json_resp(
                    401,
                    serde_json::json!({ "ok": false, "error": "未授权的唤醒请求" }),
                ));
                return;
            }
            crate::project_mail::emit_mail_wake();
            let _ = rq.respond(json_resp(200, serde_json::json!({ "ok": true })));
        }
        (tiny_http::Method::Get, "/list") => {
            handle_list(&inner, &bearer, &wake_token, rq);
        }
        (tiny_http::Method::Get, "/read") => {
            handle_read(&inner, &bearer, &wake_token, query, rq);
        }
        (tiny_http::Method::Post, "/send") => {
            handle_send(&inner, &bearer, &wake_token, rq);
        }
        (tiny_http::Method::Post, "/ask") => {
            super::questions::handle_ask(&inner, &bearer, &wake_token, rq);
        }
        (tiny_http::Method::Post, "/answer") => {
            super::questions::handle_answer(&inner, &bearer, &wake_token, rq);
        }
        _ => {
            let _ = rq.respond(json_resp(
                404,
                serde_json::json!({ "ok": false, "error": "未知协作桌接口" }),
            ));
        }
    }
}

fn handle_list(
    inner: &Mutex<BrokerInner>,
    bearer: &str,
    wake_token: &str,
    rq: tiny_http::Request,
) {
    let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
    let caller = match authenticate_pane_request(&guard, bearer, wake_token, DeskOp::List) {
        Ok(c) => c,
        Err((code, msg)) => {
            let _ = rq.respond(json_resp(code, serde_json::json!({ "ok": false, "error": msg })));
            return;
        }
    };
    let me_id = Some(caller.pane.tab_id.clone());
    let panes: Vec<serde_json::Value> = guard
        .state
        .panes
        .iter()
        .map(|p| {
            let ro = classify_readonly_capability(&p.agent_id, &p.permission_tier, p.native_mode);
            let shared_with: Vec<String> = guard
                .state
                .panes
                .iter()
                .filter(|other| {
                    other.tab_id != p.tab_id
                        && !p.cwd.trim().is_empty()
                        && p.cwd.trim() != "~"
                        && !other.cwd.trim().is_empty()
                        && crate::paths::same_path(&p.cwd, &other.cwd)
                })
                .map(|other| other.alias.clone())
                .collect();
            let isolation = if p.isolated_worktree
                || p.branch
                    .as_deref()
                    .is_some_and(|b| b.starts_with("desk/"))
            {
                "worktree"
            } else {
                "shared"
            };
            serde_json::json!({
                "alias": p.alias,
                "isMe": me_id.as_deref() == Some(p.tab_id.as_str()),
                "canCommand": guard.state.allow_all_command || p.can_command,
                "agent": p.agent_id,
                "model": p.model,
                "cwd": p.cwd,
                "branch": p.branch,
                "permission": p.permission_tier,
                "readonlyLevel": ro.as_str(),
                "readonlyLabel": ro.label_zh(),
                "isolation": isolation,
                "sharedWith": shared_with,
                "quotaBlocked": p.quota_blocked,
                "status": pane_status_label(p, true),
            })
        })
        .collect();
    let any_peer_busy = guard
        .state
        .panes
        .iter()
        .any(|p| p.tab_id != caller.pane.tab_id && p.busy);
    let list_poll_warn = super::adjudication::record_poll_and_warn(
        &mut guard.poll_history,
        &caller.pane.tab_id,
        "__list__",
        any_peer_busy,
    );
    let _ = rq.respond(json_resp(
        200,
        serde_json::json!({
            "ok": true,
            "mode": guard.state.mode,
            "allowAllCommand": guard.state.allow_all_command,
            "paused": guard.state.paused,
            "roundCount": guard.state.round_count,
            "maxRounds": guard.state.max_rounds,
            "budgetUsd": guard.state.budget_usd,
            "costUsd": (guard.current_cost_usd > 0.0).then_some(guard.current_cost_usd),
            "costPartial": guard.has_unpriced_api_usage,
            "unpricedModels": guard.unpriced_models,
            "shortPollWarning": list_poll_warn,
            "panes": panes,
        }),
    ));
}

fn handle_read(
    inner: &Mutex<BrokerInner>,
    bearer: &str,
    wake_token: &str,
    query: &str,
    rq: tiny_http::Request,
) {
    let mut target_q = String::new();
    let mut want_diff = false;
    let mut file_q: Option<String> = None;
    for kv in query.split('&') {
        if let Some(v) = kv.strip_prefix("target=") {
            target_q = url_decode_simple(v);
        } else if let Some(v) = kv.strip_prefix("diff=") {
            want_diff = matches!(v, "1" | "true");
        } else if let Some(v) = kv.strip_prefix("file=") {
            let decoded = url_decode_simple(v);
            if !decoded.trim().is_empty() {
                file_q = Some(decoded);
                want_diff = true;
            }
        }
    }
    let (alias, cwd, last_reply, status, root_hint, poll_warn) = {
        let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
        let caller = match authenticate_pane_request(&guard, bearer, wake_token, DeskOp::Read) {
            Ok(c) => c,
            Err((code, msg)) => {
                let _ = rq.respond(json_resp(code, serde_json::json!({ "ok": false, "error": msg })));
                return;
            }
        };
        let main_cwd = guard
            .state
            .panes
            .iter()
            .find(|p| {
                !p.isolated_worktree
                    && !p.branch.as_deref().is_some_and(|b| b.starts_with("desk/"))
                    && !p.cwd.trim().is_empty()
                    && p.cwd.trim() != "~"
            })
            .map(|p| p.cwd.clone());
        match resolve_target(&guard.state, &target_q) {
            Ok(p) => {
                if let Err((code, msg)) = ensure_target_allowed(&caller, &p.tab_id) {
                    let _ = rq.respond(json_resp(code, serde_json::json!({ "ok": false, "error": msg })));
                    return;
                }
                match super::review_barrier::check_independent_review_read_allowed(
                    &guard.state.desk_id,
                    &caller.pane,
                    p,
                ) {
                    Ok(true) => {}
                    Ok(false) => {
                        if let Err(blind_msg) =
                            super::adjudication::check_blind_review_read_allowed(&caller.pane, p)
                        {
                            let _ = rq.respond(json_resp(
                                403,
                                serde_json::json!({ "ok": false, "error": blind_msg }),
                            ));
                            return;
                        }
                    }
                    Err(rev_msg) => {
                        let _ = rq.respond(json_resp(
                            403,
                            serde_json::json!({ "ok": false, "error": rev_msg }),
                        ));
                        return;
                    }
                }
                let alias_c = p.alias.clone();
                let cwd_c = p.cwd.clone();
                let reply_c = redact_sensitive_text(&clip_chars(&p.last_reply, MAX_REPLY_CHARS));
                let status_c = pane_status_label(p, false).to_string();
                let target_tab = p.tab_id.clone();
                let target_busy = p.busy;
                let warn = super::adjudication::record_poll_and_warn(
                    &mut guard.poll_history,
                    &caller.pane.tab_id,
                    &target_tab,
                    target_busy,
                );
                (alias_c, cwd_c, reply_c, status_c, main_cwd, warn)
            }
            Err(e) => {
                let _ = rq.respond(json_resp(400, serde_json::json!({ "ok": false, "error": e })));
                return;
            }
        }
    };
    let diff = git_changes_summary(&cwd);
    let diff_preview = if want_diff {
        let hint_cmd = format!("\"$MESA_DESK_TOOL\" desk read {alias} --diff");
        match crate::peek::render_workspace_diff_preview(
            &cwd,
            root_hint.as_deref(),
            file_q.as_deref(),
            &hint_cmd,
        ) {
            Ok(preview) => Some(preview),
            Err(e) if file_q.is_some() && e.contains("路径无效") => {
                let _ = rq.respond(json_resp(400, serde_json::json!({ "ok": false, "error": e })));
                return;
            }
            Err(e) => Some(redact_sensitive_text(&e)),
        }
    } else {
        None
    };
    let _ = rq.respond(json_resp(
        200,
        serde_json::json!({
            "ok": true,
            "alias": alias,
            "status": status,
            "lastReply": last_reply,
            "changedFiles": diff,
            "diffPreview": diff_preview,
            "shortPollWarning": poll_warn,
        }),
    ));
}

fn handle_send(
    inner: &Mutex<BrokerInner>,
    bearer: &str,
    wake_token: &str,
    mut rq: tiny_http::Request,
) {
    let mut body_str = String::new();
    if rq.as_reader().take(256 * 1024).read_to_string(&mut body_str).is_err() {
        let _ = rq.respond(json_resp(
            400,
            serde_json::json!({ "ok": false, "error": "读取请求体失败" }),
        ));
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
    let raw_trimmed = req_body.message.trim();
    if raw_trimmed.is_empty() {
        let _ = rq.respond(json_resp(
            400,
            serde_json::json!({ "ok": false, "error": "消息内容不能为空" }),
        ));
        return;
    }
    let verify_clean = req_body
        .verify
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(400).collect::<String>());
    // 统一派活单安全红线：消息正文与验收命令命中疑似密钥一律直接拒收（不打码放行）
    if let Err(secret_err) = ensure_no_embedded_secrets(&[
        ("消息正文", raw_trimmed),
        ("验收命令", verify_clean.as_deref().unwrap_or("")),
    ]) {
        let _ = rq.respond(json_resp(
            400,
            serde_json::json!({ "ok": false, "error": secret_err }),
        ));
        return;
    }
    if let Err(depth_err) = ensure_valid_depth(1) {
        let _ = rq.respond(json_resp(
            400,
            serde_json::json!({ "ok": false, "error": depth_err }),
        ));
        return;
    }
    let scope_clean = normalize_scope_rules(&req_body.scope);
    let clean_msg = redact_sensitive_text(&clip_chars(raw_trimmed, MAX_MESSAGE_CHARS));

    let timeout_secs = req_body
        .timeout_secs
        .unwrap_or(DEFAULT_WAIT_TIMEOUT_SECS)
        .clamp(5, MAX_WAIT_TIMEOUT_SECS);

    let delivery_id = format!("desk-{}", uuid::Uuid::new_v4());
    // 自动模式立即可发时，先在锁外预采目标目录的 Git 基线并建 Run 账本（持锁期间绝不跑 git 子进程或写 SQLite）
    let pre_auto_meta = {
        let guard = inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.state.active && !guard.state.paused && guard.state.mode == "auto" {
            authenticate_pane_request(&guard, bearer, wake_token, DeskOp::Send)
                .ok()
                .and_then(|caller| {
                    if !guard.state.allow_all_command && !caller.pane.can_command {
                        return None;
                    }
                    resolve_target(&guard.state, &req_body.target).ok().and_then(|t| {
                        if t.tab_id == caller.pane.tab_id
                            || ensure_target_allowed(&caller, &t.tab_id).is_err()
                        {
                            return None;
                        }
                        let ro = classify_readonly_capability(
                            &t.agent_id,
                            &t.permission_tier,
                            t.native_mode,
                        );
                        Some((
                            caller.pane.alias,
                            t.alias.clone(),
                            t.agent_id.clone(),
                            t.cwd.clone(),
                            ro,
                        ))
                    })
                })
        } else {
            None
        }
    };
    // 持锁外校验项目 `[verify]` 白名单（含只读 git --git-common-dir 解析），绝不在持锁期间跑子进程
    let pre_verify_allowlisted = match (pre_auto_meta.as_ref(), verify_clean.as_deref()) {
        (Some(m), Some(cmd)) => {
            if let Err(reason) = crate::agent_dispatch::check_host_job_verify_gate(&m.3) {
                let _ = rq.respond(json_resp(409, serde_json::json!({ "ok": false, "error": reason })));
                return;
            }
            is_verify_in_project_allowlist(&m.3, cmd)
        },
        _ => false,
    };
    let pre_auto_will_dispatch = pre_auto_meta.is_some()
        && (verify_clean.is_none() || pre_verify_allowlisted);
    let pre_baseline = pre_auto_will_dispatch
        .then(|| pre_auto_meta.as_ref().and_then(|m| capture_git_baseline(&m.3)))
        .flatten();
    let pre_run_id = pre_auto_will_dispatch
        .then(|| {
            pre_auto_meta.as_ref().and_then(|m| {
                let perm = if m.4 == ReadonlyCapability::Writable {
                    "write_tree"
                } else {
                    "discuss"
                };
                open_dispatch_run_ledger(&delivery_id, &m.0, &m.1, &m.2, &m.3, perm)
            })
        })
        .flatten();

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
        let caller = match authenticate_pane_request(&guard, bearer, wake_token, DeskOp::Send) {
            Ok(c) => c,
            Err((code, msg)) => {
                let _ = rq.respond(json_resp(code, serde_json::json!({ "ok": false, "error": msg })));
                return;
            }
        };
        if guard.state.paused {
            let _ = rq.respond(json_resp(
                409,
                serde_json::json!({ "ok": false, "error": "协作桌已暂停，请停下等待用户指示" }),
            ));
            return;
        }
        if let Some(cap) = guard.state.budget_usd.filter(|&b| b > 0.0) {
            if guard.current_cost_usd >= cap {
                let _ = rq.respond(json_resp(
                    429,
                    serde_json::json!({
                        "ok": false,
                        "error": format!(
                            "本桌累计 API 花费已达预算护栏（${:.2} / ${:.2}），已停止继续派活；请先向用户汇报进展，或由用户在顶条调高花费上限",
                            guard.current_cost_usd, cap
                        ),
                    }),
                ));
                return;
            }
            if guard.has_unpriced_api_usage {
                let missing = if guard.unpriced_models.is_empty() {
                    "未知模型".to_string()
                } else {
                    guard.unpriced_models.join("、")
                };
                let _ = rq.respond(json_resp(
                    429,
                    serde_json::json!({
                        "ok": false,
                        "error": format!(
                            "本桌已开启花费护栏（上限 ${cap:.2}），但存在缺少价格配置的按量模型（{missing}）；缺价格不记作免费，已暂停自动派活，请在设置中补齐自定义定价或由用户确认调整上限"
                        ),
                    }),
                ));
                return;
            }
        }
        let target = match resolve_target(&guard.state, &req_body.target) {
            Ok(t) => t.clone(),
            Err(e) => {
                let _ = rq.respond(json_resp(400, serde_json::json!({ "ok": false, "error": e })));
                return;
            }
        };
        if let Err((code, msg)) = ensure_target_allowed(&caller, &target.tab_id) {
            let _ = rq.respond(json_resp(code, serde_json::json!({ "ok": false, "error": msg })));
            return;
        }
        if super::review_barrier::is_independent_reviewer_readonly_pane(&guard.state.desk_id, &target)
            && (verify_clean.is_some() || !scope_clean.is_empty() || target.permission_tier != "discuss")
        {
            let _ = rq.respond(json_resp(
                403,
                serde_json::json!({
                    "ok": false,
                    "error": format!("目标栏「{}」为独立会审只读评审席，拒绝附带写文件范围或执行验证命令", target.alias),
                }),
            ));
            return;
        }
        if target.review_readonly && (verify_clean.is_some() || !scope_clean.is_empty() || target.permission_tier != "discuss") {
            let _ = rq.respond(json_resp(
                403,
                serde_json::json!({
                    "ok": false,
                    "error": format!("目标栏「{}」正处于待评审只读卡状态，绝不自动恢复可写权限；请先在签字台显式退回返工", target.alias),
                }),
            ));
            return;
        }
        if caller.pane.tab_id == target.tab_id {
            let _ = rq.respond(json_resp(
                400,
                serde_json::json!({ "ok": false, "error": "不能给自己所在栏位发跨栏消息" }),
            ));
            return;
        }
        if let Err(barrier_err) = super::review_barrier::check_and_record_review_send_barrier(
            &guard.state.desk_id,
            &caller.pane,
            &target,
            &clean_msg,
            // Agent 自己发的消息一律不算「首轮问题」：首轮问题只由 Mesa 下发
            false,
        ) {
            let _ = rq.respond(json_resp(
                403,
                serde_json::json!({ "ok": false, "error": barrier_err }),
            ));
            return;
        }
        if !guard.state.allow_all_command && !caller.pane.can_command {
            let _ = rq.respond(json_resp(
                403,
                serde_json::json!({
                    "ok": false,
                    "error": format!("当前栏「{}」未开启跨栏指挥权，请直接回复你的结论，或由用户在协作桌顶条为你打开指挥权", caller.pane.alias),
                }),
            ));
            return;
        }
        let caller_has_active_inbound = guard.deliveries.values().any(|d| {
            d.desk_id == guard.state.desk_id
                && d.target_tab_id == caller.pane.tab_id
                && d.from_tab_id != target.tab_id
        });
        let caller_has_top_level_command = caller.pane.can_command
            || (guard.state.allow_all_command && !caller_has_active_inbound);
        if let Err(deleg_err) = check_delegation_hierarchy_and_escalation(
            caller_has_top_level_command,
            caller_has_active_inbound,
            &caller.pane.permission_tier,
            &target.permission_tier,
            &clean_msg,
        ) {
            let _ = rq.respond(json_resp(
                403,
                serde_json::json!({ "ok": false, "error": deleg_err }),
            ));
            return;
        }
        let duplicate_in_flight = guard.deliveries.values().any(|d| {
            d.desk_id == guard.state.desk_id
                && d.from_tab_id == caller.pane.tab_id
                && d.target_tab_id == target.tab_id
                && d.message == clean_msg
        });
        if duplicate_in_flight {
            let _ = rq.respond(json_resp(
                409,
                serde_json::json!({
                    "ok": false,
                    "error": "检测到同一收件人相同内容的重复派发仍在处理中，已拦截重复请求并保留原投递记录",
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
        if let Some(reason) = target
            .quota_blocked
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let _ = rq.respond(json_resp(
                429,
                serde_json::json!({
                    "ok": false,
                    "error": format!(
                        "目标栏「{}」当前额度或连接受阻（{}），本次未投递以避免空跑撞墙；请通知用户为该栏切换连接/模型，或改派同桌其他空闲同伴",
                        target.alias,
                        redact_sensitive_text(reason)
                    ),
                }),
            ));
            return;
        }

        let from_tab_id = caller.pane.tab_id.clone();
        let from_alias = caller.pane.alias.clone();
        let verify_requires_approval = verify_clean.is_some() && !pre_verify_allowlisted;
        let needs_approval = guard.state.mode != "auto" || verify_requires_approval;
        let notify_on_finish = !req_body.wait && req_body.notify_on_finish;
        let batch_clean = req_body
            .batch
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(48).collect::<String>());
        let target_readonly =
            classify_readonly_capability(&target.agent_id, &target.permission_tier, target.native_mode);
        let track_completion = req_body.wait || notify_on_finish;
        guard.state.round_count += 1;
        // 派发新任务时重置目标栏的中途提问计数，允许该轮新任务最多再提 3 次问题
        guard.question_counts.remove(&target.tab_id);
        let round_num = guard.state.round_count;
        let max_rounds = guard.state.max_rounds;
        let desk_id = guard.state.desk_id.clone();

        let waiter = Arc::new((Mutex::new(None), Condvar::new()));
        if track_completion || needs_approval {
            guard.deliveries.insert(
                delivery_id.clone(),
                PendingDelivery {
                    id: delivery_id.clone(),
                    run_id: if !needs_approval { pre_run_id.clone() } else { None },
                    desk_id: desk_id.clone(),
                    from_tab_id: from_tab_id.clone(),
                    from_alias: from_alias.clone(),
                    target_tab_id: target.tab_id.clone(),
                    target_alias: target.alias.clone(),
                    target_agent: target.agent_id.clone(),
                    target_cwd: target.cwd.clone(),
                    target_readonly,
                    scope: scope_clean.clone(),
                    verify_cmd: verify_clean.clone(),
                    verify_approved: false,
                    git_baseline: if !needs_approval { pre_baseline } else { None },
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
        } else if let Some(ref rid) = pre_run_id {
            crate::agent_dispatch::close_dispatch_run_ledger(Some(rid), "completed", Some(0), None);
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
            "scope": scope_clean,
            "verify": verify_clean,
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

    super::persistence::flush_persisted_deliveries(inner);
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

    match outcome {
        Some(res) => {
            if let Ok(mut guard) = inner.lock() {
                guard.deliveries.remove(&delivery_id);
            }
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
                    "verdict": res.verdict,
                    "error": res.error,
                }),
            ));
        }
        None => {
            // 超时不删待处理指令：转为「完工后自动异步回信」，避免对方稍后跑完的结果被直接丢弃
            let (converted_snap, emitter) = match inner.lock() {
                Ok(mut guard) => {
                    let snap = guard.deliveries.get_mut(&delivery_id).map(|d| {
                        d.wait = false;
                        d.notify_on_finish = true;
                        d.clone()
                    });
                    (snap, guard.emitter.clone())
                }
                Err(_) => (None, None),
            };
            let err_msg = format!(
                "等待「{target_alias}」回复超过 {timeout_secs} 秒；对方仍在运行，已自动转为完工后回信（稍后会自动送回本栏，也可先用 mesa_helper desk read {target_alias} 查看进展）"
            );
            if let Some(d) = converted_snap {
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
                    None,
                    Some(&err_msg),
                    d.started_at.elapsed().as_millis() as u64,
                );
            }
            let _ = rq.respond(json_resp(
                504,
                serde_json::json!({
                    "ok": false,
                    "status": "timeout",
                    "autoNotifyFallback": true,
                    "targetAlias": target_alias,
                    "error": err_msg,
                }),
            ));
        }
    }
}
