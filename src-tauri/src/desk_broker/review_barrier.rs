//! 独立会审运行期内存首轮隔离屏障、评审只读锁定判定与协作桌统一投递桥接（自 `review.rs` 拆出，严守单文件 1200 行上限）。

use super::review::{load_review_record_for_barrier, IndependentReviewRecordDto};
use super::{
    persistence, support::clip_chars, DeskPaneSnapshot, DeskStateSnapshot, PendingDelivery, BROKER,
    MAX_MESSAGE_CHARS,
};
use crate::agent_dispatch::{
    classify_readonly_capability, ensure_no_embedded_secrets, open_dispatch_run_ledger,
    ReadonlyCapability,
};
use crate::sessions::redact_sensitive_text;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Condvar, LazyLock, Mutex};

#[derive(Debug, Clone)]
struct ActiveReviewBarrier {
    review_id: String,
    desk_id: String,
    stage: String,
    host_tabs: HashSet<String>,
    host_runs: HashSet<String>,
    reviewer_tabs: HashSet<String>,
    reviewer_runs: HashSet<String>,
    reviewer_aliases: Vec<String>,
    submitted_opinions: Vec<String>,
    initial_dispatched_tabs: HashSet<String>,
}

static ACTIVE_BARRIERS: LazyLock<Mutex<HashMap<String, ActiveReviewBarrier>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(super) fn sync_barrier_from_record(rec: &IndependentReviewRecordDto) {
    let mut host_tabs = HashSet::new();
    let mut host_runs = HashSet::new();
    let mut reviewer_tabs = HashSet::new();
    let mut reviewer_runs = HashSet::new();
    let mut reviewer_aliases = Vec::new();
    for m in &rec.members {
        if m.role == "reviewer" {
            if !m.tab_id.trim().is_empty() {
                reviewer_tabs.insert(m.tab_id.trim().to_string());
            }
            if let Some(r) = m.run_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                reviewer_runs.insert(r.to_string());
            }
            reviewer_aliases.push(m.alias.clone());
        } else {
            if !m.tab_id.trim().is_empty() {
                host_tabs.insert(m.tab_id.trim().to_string());
            }
            if let Some(r) = m.run_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                host_runs.insert(r.to_string());
            }
        }
    }
    let submitted_opinions: Vec<String> = rec
        .ledger
        .iter()
        .filter(|e| e.status == "submitted" && !e.opinion_text.trim().is_empty())
        .map(|e| e.opinion_text.clone())
        .collect();

    let mut map = ACTIVE_BARRIERS.lock().unwrap_or_else(|e| e.into_inner());
    let prev_dispatched = map
        .get(&rec.review_id)
        .map(|b| b.initial_dispatched_tabs.clone())
        .unwrap_or_default();
    map.insert(
        rec.review_id.clone(),
        ActiveReviewBarrier {
            review_id: rec.review_id.clone(),
            desk_id: rec.desk_id.clone(),
            stage: rec.stage.clone(),
            host_tabs,
            host_runs,
            reviewer_tabs,
            reviewer_runs,
            reviewer_aliases,
            submitted_opinions,
            initial_dispatched_tabs: prev_dispatched,
        },
    );
}

fn ensure_barrier_loaded_if_needed(pane: &DeskPaneSnapshot) {
    let Some(rid) = pane
        .blind_review_round
        .as_deref()
        .map(str::trim)
        .filter(|s| s.starts_with("rev-"))
    else {
        return;
    };
    {
        let map = ACTIVE_BARRIERS.lock().unwrap_or_else(|e| e.into_inner());
        if map.contains_key(rid) {
            return;
        }
    }
    let cwd = pane.cwd.trim();
    if cwd.is_empty() || cwd == "~" {
        return;
    }
    if let Some(rec) = load_review_record_for_barrier(cwd, rid) {
        sync_barrier_from_record(&rec);
    }
}

fn find_matching_barrier_for_panes(
    desk_id: &str,
    a: &DeskPaneSnapshot,
    b: Option<&DeskPaneSnapshot>,
) -> Option<ActiveReviewBarrier> {
    ensure_barrier_loaded_if_needed(a);
    if let Some(other) = b {
        ensure_barrier_loaded_if_needed(other);
    }
    let map = ACTIVE_BARRIERS.lock().unwrap_or_else(|e| e.into_inner());
    for p in [Some(a), b].into_iter().flatten() {
        if let Some(rid) = p
            .blind_review_round
            .as_deref()
            .map(str::trim)
            .filter(|s| s.starts_with("rev-"))
        {
            if let Some(bar) = map.get(rid) {
                return Some(bar.clone());
            }
        }
    }
    let pane_matches = |bar: &ActiveReviewBarrier, p: &DeskPaneSnapshot| {
        bar.host_tabs.contains(&p.tab_id)
            || bar.reviewer_tabs.contains(&p.tab_id)
            || p.run_id
                .as_deref()
                .is_some_and(|r| bar.host_runs.contains(r) || bar.reviewer_runs.contains(r))
    };
    map.values()
        .find(|bar| {
            bar.stage != "completed"
                && ((!desk_id.is_empty() && bar.desk_id == desk_id)
                    || (pane_matches(bar, a) && b.map_or(true, |other| pane_matches(bar, other))))
        })
        .cloned()
}

fn is_pane_reviewer(bar: &ActiveReviewBarrier, p: &DeskPaneSnapshot) -> bool {
    bar.reviewer_tabs.contains(&p.tab_id)
        || p.run_id
            .as_deref()
            .is_some_and(|r| bar.reviewer_runs.contains(r))
}

/// 判定指定协作桌栏位是否属于独立会审只读锁定的评审席（R4 T16a：评审改档请求一律拒绝）。
pub(super) fn is_independent_reviewer_readonly_pane(
    desk_id: &str,
    pane: &DeskPaneSnapshot,
) -> bool {
    if pane
        .blind_review_round
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| s.starts_with("rev-"))
        && !pane.can_command
    {
        return true;
    }
    if let Some(bar) = find_matching_barrier_for_panes(desk_id, pane, None) {
        if is_pane_reviewer(&bar, pane) {
            return true;
        }
    }
    false
}

/// 独立会审首轮盲审读取屏障（由 Rust `/read` 调用）：
/// 在用户点击授权推进离开 `round1_blind` 前，任何人不得跨栏读取评审的首轮意见，评审亦不得跨栏读其他成员。
/// 返回 `Ok(true)` 表示已由独立会审权威屏障裁决放行，无需再走旧快照推断型盲审屏障；
/// 返回 `Ok(false)` 表示不属于独立会审，回落给旧预设盲审屏障判定。
pub(super) fn check_independent_review_read_allowed(
    desk_id: &str,
    caller: &DeskPaneSnapshot,
    target: &DeskPaneSnapshot,
) -> Result<bool, String> {
    if caller.tab_id == target.tab_id {
        return Ok(true);
    }
    let Some(bar) = find_matching_barrier_for_panes(desk_id, caller, Some(target)) else {
        return Ok(false);
    };
    if bar.stage == "round1_blind"
        && (is_pane_reviewer(&bar, caller) || is_pane_reviewer(&bar, target))
    {
        return Err(
            "独立会审首轮隔离屏障：用户点击授权进入质疑或汇总阶段前，任何人不得查看其他席位的首轮意见"
                .into(),
        );
    }
    Ok(true)
}

/// 独立会审首轮盲审跨栏发送/转发屏障（由 Rust `/send`、统一送达与前端手动转发共用）。
pub(crate) fn check_and_record_review_send_barrier(
    desk_id: &str,
    caller: &DeskPaneSnapshot,
    target: &DeskPaneSnapshot,
    message: &str,
    allow_initial_question: bool,
) -> Result<(), String> {
    if caller.tab_id == target.tab_id {
        return Ok(());
    }
    let Some(bar) = find_matching_barrier_for_panes(desk_id, caller, Some(target)) else {
        return Ok(());
    };
    if bar.stage != "round1_blind" {
        return Ok(());
    }
    if is_pane_reviewer(&bar, caller) {
        return Err(
            "独立会审首轮隔离屏障：首轮盲审期间评审席只读独立作答，不得向同伴或主持发送跨栏消息"
                .into(),
        );
    }
    if is_pane_reviewer(&bar, target) {
        if !allow_initial_question {
            return Err(
                "独立会审首轮隔离屏障：首轮盲审结束并由用户点击授权前，主持不得把一位评审的意见转发给另一位"
                    .into(),
            );
        }
        for op in &bar.submitted_opinions {
            let probe: String = op.trim().chars().take(24).collect();
            if probe.chars().count() >= 10 && message.contains(&probe) {
                return Err(
                    "独立会审首轮隔离屏障：检测到消息夹带已交卷评审的首轮意见内容，首轮授权前严禁转发同伴意见"
                        .into(),
                );
            }
        }
        for peer_alias in &bar.reviewer_aliases {
            if peer_alias != &target.alias
                && !peer_alias.trim().is_empty()
                && (message.contains(&format!("来自「{peer_alias}」"))
                    || message.contains(&format!("{peer_alias}认为"))
                    || message.contains(&format!("{peer_alias}的意见")))
            {
                return Err(format!(
                    "独立会审首轮隔离屏障：首轮授权前主持不得向「{}」转述同伴「{}」的意见",
                    target.alias, peer_alias
                ));
            }
        }
        let mut map = ACTIVE_BARRIERS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(live) = map.get_mut(&bar.review_id) {
            if live.initial_dispatched_tabs.contains(&target.tab_id) {
                return Err(format!(
                    "独立会审首轮隔离屏障：「{}」已收到首轮盲审问题，用户点击授权进入质疑或汇总前不得再次跨栏投递或转发意见",
                    target.alias
                ));
            }
            live.initial_dispatched_tabs.insert(target.tab_id.clone());
        }
    }
    Ok(())
}

/// 标记指定独立会审的首轮题目已下发给给定评审栏，此后在首轮授权结束前拒绝主持向该评审发送任何跨栏消息。
pub fn mark_initial_question_dispatched(review_id: &str, tab_ids: &[String]) {
    let mut map = ACTIVE_BARRIERS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(live) = map.get_mut(review_id.trim()) {
        for tid in tab_ids {
            let t = tid.trim();
            if !t.is_empty() {
                live.initial_dispatched_tabs.insert(t.to_string());
            }
        }
    }
}

/// 供 `unified_delivery` 查询当前活跃协作桌快照（零阻塞只读）。
pub(crate) fn current_active_desk_snapshot() -> Option<DeskStateSnapshot> {
    let guard = BROKER.lock().unwrap_or_else(|e| e.into_inner());
    let rt = guard.as_ref()?;
    let inner = rt.inner.lock().unwrap_or_else(|e| e.into_inner());
    inner.state.active.then(|| inner.state.clone())
}

/// 供 `unified_delivery` 将选定走 `desk` 通道的消息入队协作桌（支持传入统一 `message_id` 作为 `delivery_id`）。
pub(crate) fn enqueue_unified_desk_delivery(
    app: Option<&tauri::AppHandle>,
    message_id: &str,
    from_tab_or_run: &str,
    to_tab_or_run: &str,
    raw_text: &str,
    is_initial_review_prompt: bool,
) -> Result<String, String> {
    ensure_no_embedded_secrets(&[("跨会话消息正文", raw_text)])?;
    let clean_msg = redact_sensitive_text(&clip_chars(raw_text.trim(), MAX_MESSAGE_CHARS));
    if clean_msg.is_empty() {
        return Err("消息内容不能为空".into());
    }
    let inner = if let Some(h) = app {
        super::ensure_running(h)?.0
    } else {
        let g = BROKER.lock().unwrap_or_else(|e| e.into_inner());
        g.as_ref()
            .map(|rt| rt.inner.clone())
            .ok_or_else(|| "当前未开启协作桌，无法通过桌内通道投递".to_string())?
    };

    let (status_out, emit_pair) = {
        let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
        if !guard.state.active {
            return Err("协作桌未开启".into());
        }
        if guard.state.paused {
            return Err("协作桌已暂停".into());
        }
        if let Some(cap) = guard.state.budget_usd.filter(|&b| b > 0.0) {
            if guard.current_cost_usd >= cap {
                return Err(format!(
                    "已达协作桌花费上限（${:.2} / ${:.2}）",
                    guard.current_cost_usd, cap
                ));
            }
        }
        if guard.state.max_rounds < super::UNLIMITED_MAX_ROUNDS
            && guard.state.round_count >= guard.state.max_rounds
        {
            return Err(format!(
                "已达到协作桌轮次上限（{}/{} 次）",
                guard.state.round_count, guard.state.max_rounds
            ));
        }

        let find_pane = |key: &str| -> Option<DeskPaneSnapshot> {
            let k = key.trim();
            guard
                .state
                .panes
                .iter()
                .find(|p| p.tab_id == k || p.run_id.as_deref() == Some(k) || p.alias == k)
                .cloned()
        };
        let from_pane = find_pane(from_tab_or_run)
            .ok_or_else(|| format!("发送方会话不在当前协作桌成员中：{from_tab_or_run}"))?;
        let target_pane = find_pane(to_tab_or_run)
            .ok_or_else(|| format!("接收方会话不在当前协作桌成员中：{to_tab_or_run}"))?;
        if from_pane.tab_id == target_pane.tab_id {
            return Err("不能向同一会话自身发送跨会话消息".into());
        }
        if !is_initial_review_prompt && !guard.state.allow_all_command && !from_pane.can_command {
            return Err(format!("「{}」未开启跨栏指挥权", from_pane.alias));
        }
        check_and_record_review_send_barrier(
            &guard.state.desk_id,
            &from_pane,
            &target_pane,
            &clean_msg,
            is_initial_review_prompt,
        )?;
        if let Some(reason) = target_pane
            .quota_blocked
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Err(format!(
                "目标栏「{}」连接或额度受阻：{}",
                target_pane.alias,
                redact_sensitive_text(reason)
            ));
        }
        if target_pane.awaiting_confirm {
            return Err(format!("目标栏「{}」正在等待批准工具操作", target_pane.alias));
        }
        if target_pane.busy
            || guard
                .deliveries
                .values()
                .any(|d| d.target_tab_id == target_pane.tab_id)
        {
            return Err(format!("目标栏「{}」正忙或已有待处理指令", target_pane.alias));
        }

        let needs_approval = !is_initial_review_prompt && guard.state.mode != "auto";
        guard.state.round_count += 1;
        let round_num = guard.state.round_count;
        let max_rounds = guard.state.max_rounds;
        let desk_id = guard.state.desk_id.clone();
        let target_ro = classify_readonly_capability(
            &target_pane.agent_id,
            &target_pane.permission_tier,
            target_pane.native_mode,
        );
        let run_id = if !needs_approval {
            let perm = if target_ro == ReadonlyCapability::Writable {
                "write_tree"
            } else {
                "discuss"
            };
            open_dispatch_run_ledger(
                message_id,
                &from_pane.alias,
                &target_pane.alias,
                &target_pane.agent_id,
                &target_pane.cwd,
                perm,
            )
        } else {
            None
        };
        guard.deliveries.insert(
            message_id.to_string(),
            PendingDelivery {
                id: message_id.to_string(),
                run_id,
                desk_id: desk_id.clone(),
                from_tab_id: from_pane.tab_id.clone(),
                from_alias: from_pane.alias.clone(),
                target_tab_id: target_pane.tab_id.clone(),
                target_alias: target_pane.alias.clone(),
                target_agent: target_pane.agent_id.clone(),
                target_cwd: target_pane.cwd.clone(),
                target_readonly: target_ro,
                scope: Vec::new(),
                verify_cmd: None,
                verify_approved: false,
                git_baseline: None,
                message: clean_msg.clone(),
                approved: !needs_approval,
                wait: false,
                notify_on_finish: true,
                batch: None,
                round_number: round_num,
                max_rounds,
                started_at: std::time::Instant::now(),
                waiter: Arc::new((Mutex::new(None), Condvar::new())),
            },
        );
        let ev_name = if needs_approval {
            "desk:delivery-pending"
        } else {
            "desk:deliver"
        };
        let payload = serde_json::json!({
            "deliveryId": message_id,
            "messageId": message_id,
            "deskId": desk_id,
            "fromTabId": from_pane.tab_id,
            "fromAlias": from_pane.alias,
            "targetTabId": target_pane.tab_id,
            "targetAlias": target_pane.alias,
            "message": clean_msg,
            "scope": Vec::<String>::new(),
            "verify": Option::<String>::None,
            "roundNumber": round_num,
            "maxRounds": max_rounds,
            "wait": false,
            "notifyOnFinish": true,
            "batch": Option::<String>::None,
        });
        let status_str = if needs_approval {
            "pending_approval"
        } else {
            "dispatched"
        };
        (
            status_str.to_string(),
            guard.emitter.clone().map(|e| (e, ev_name, payload)),
        )
    };
    persistence::flush_persisted_deliveries(&inner);
    if let Some((emit, ev_name, payload)) = emit_pair {
        emit(ev_name, payload);
    }
    Ok(status_out)
}

/// 供 `unified_delivery` 撤回仍在协作桌待放行队列中的消息。
pub(crate) fn withdraw_pending_desk_delivery(message_id: &str) -> Result<bool, String> {
    let inner = {
        let g = BROKER.lock().unwrap_or_else(|e| e.into_inner());
        g.as_ref().map(|rt| rt.inner.clone())
    };
    let Some(inner) = inner else {
        return Ok(false);
    };
    let is_unapproved = {
        let guard = inner.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .deliveries
            .get(message_id)
            .is_some_and(|d| !d.approved)
    };
    if !is_unapproved {
        return Ok(false);
    }
    super::reject_delivery_in(&inner, message_id, Some("发送方已撤回该跨会话消息".into()))?;
    Ok(true)
}
