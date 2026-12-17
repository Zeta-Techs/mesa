//! 协作桌成员状态兼容表、改档原子判定（R07 / R09）、三级破缓存标注、盲审隔离屏障与短轮询提示（M2b，2026-12-14）。

use super::{BrokerInner, DeskPaneSnapshot, DeskStateSnapshot};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// 成员生命周期状态兼容表结论（R07）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaneMembershipPolicy {
    pub can_write: bool,
    pub read_only_card_only: bool,
    pub requires_explicit_rework: bool,
}

/// R07 状态兼容表：待评审/已冻结候选/待签字子会话拉进多栏视图时只能作为只读卡片，
/// 绝不自动恢复可写权限，必须显式进入返工流程。
pub fn evaluate_pane_membership(lifecycle_state: &str) -> PaneMembershipPolicy {
    match lifecycle_state.trim().to_ascii_lowercase().as_str() {
        "pending_review" | "frozen_candidate" | "awaiting_signoff" | "reviewed" => PaneMembershipPolicy {
            can_write: false,
            read_only_card_only: true,
            requires_explicit_rework: true,
        },
        "active_writable" | "rework" | "running_writable" => PaneMembershipPolicy {
            can_write: true,
            read_only_card_only: false,
            requires_explicit_rework: false,
        },
        _ => PaneMembershipPolicy {
            can_write: false,
            read_only_card_only: false,
            requires_explicit_rework: false,
        },
    }
}

/// 三级破缓存标注（基于 M0 真机微测：修改 Claude `--effort` 会导致服务端缓存 100% 重建）
pub fn classify_cache_impact(
    from_effort: Option<&str>,
    to_effort: Option<&str>,
    model_changed: bool,
    permission_changed: bool,
) -> (String, String) {
    let norm = |s: Option<&str>| s.map(str::trim).filter(|x| !x.is_empty()).map(str::to_ascii_lowercase);
    if model_changed {
        return (
            "full_rebuild".into(),
            "全量破缓存：更换模型将触发服务端提示词缓存全量重建".into(),
        );
    }
    if norm(from_effort) != norm(to_effort) {
        return (
            "full_rebuild".into(),
            "全量破缓存：调整思考档（effort）会触发服务端缓存全量失效并重算（真机实测确认）".into(),
        );
    }
    if permission_changed {
        return (
            "partial".into(),
            "部分重算：调整权限档可能触发工具定义与系统提示片段重算".into(),
        );
    }
    ("none".into(), "无破缓存：复用当前会话缓存，无额外重算开销".into())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TierChangeRequestDto {
    pub tab_id: String,
    #[serde(default)]
    pub expected_run_id: Option<String>,
    pub expected_generation: u64,
    pub expected_grant_revision: u64,
    pub requested_tier: String,
    #[serde(default)]
    pub requested_effort: Option<String>,
    #[serde(default)]
    pub model_changed: bool,
    #[serde(default)]
    pub acceptance_locked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TierChangeVerdictDto {
    pub accepted: bool,
    pub requested: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approved: Option<String>,
    pub effective: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rejection_reason: Option<String>,
    /// `"none" | "partial" | "full_rebuild"`
    pub cache_impact: String,
    pub cache_note: String,
    pub new_grant_revision: u64,
}

fn norm_opt(s: Option<&str>) -> Option<&str> {
    s.map(str::trim).filter(|x| !x.is_empty())
}

/// R09 / R07 后端原子改档判定：
/// 1. 锁内核对 `{run_id, generation, grant_revision}`，任一漂移立即拒绝旧确认横幅（R09）；
/// 2. 已进入验收签字锁（`acceptance_locked`）立即撤回批准；
/// 3. 处于 `review_readonly` 的待评审子会话拒绝恢复可写权限（R07）；
/// 4. 通过后原子递增 `grant_revision` 并返回 `requested / approved / effective` 与三级破缓存标注。
pub(super) fn adjudicate_tier_change_in(
    inner: &Mutex<BrokerInner>,
    req: &TierChangeRequestDto,
) -> Result<TierChangeVerdictDto, String> {
    let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
    let desk_id = g.state.desk_id.clone();
    let Some(pane) = g.state.panes.iter_mut().find(|p| p.tab_id == req.tab_id) else {
        return Err(format!("找不到协作桌成员栏：{}", req.tab_id));
    };
    let req_tier = req.requested_tier.trim().to_ascii_lowercase();
    let cur_tier = pane.permission_tier.clone();
    let (cache_impact, cache_note) = classify_cache_impact(
        pane.effort.as_deref(),
        req.requested_effort.as_deref(),
        req.model_changed,
        req_tier != cur_tier,
    );

    // R09：核对 {run_id, generation, grant_revision}，防用户确认横幅期间执行体已重开
    if norm_opt(pane.run_id.as_deref()) != norm_opt(req.expected_run_id.as_deref())
        || pane.generation != req.expected_generation
        || pane.grant_revision != req.expected_grant_revision
    {
        return Ok(TierChangeVerdictDto {
            accepted: false,
            requested: req_tier,
            approved: None,
            effective: cur_tier,
            rejection_reason: Some(
                "确认期间该执行体已重开或授权代次已变更，旧改档确认横幅已失效，请重新确认".into(),
            ),
            cache_impact,
            cache_note,
            new_grant_revision: pane.grant_revision,
        });
    }

    // 验收锁撤批
    if req.acceptance_locked {
        return Ok(TierChangeVerdictDto {
            accepted: false,
            requested: req_tier,
            approved: None,
            effective: cur_tier,
            rejection_reason: Some("当前候选已进入签字验收锁，已撤回本次改档批准".into()),
            cache_impact,
            cache_note,
            new_grant_revision: pane.grant_revision,
        });
    }

    // R4 T16a：独立会审的评审席权限固定为只读（discuss），拒绝任何升级为可写的改档请求
    if super::review_barrier::is_independent_reviewer_readonly_pane(&desk_id, pane)
        && req_tier != "discuss"
    {
        return Ok(TierChangeVerdictDto {
            accepted: false,
            requested: req_tier,
            approved: None,
            effective: "discuss".into(),
            rejection_reason: Some("独立会审的评审席固定为只读权限，禁止改为可写".into()),
            cache_impact,
            cache_note,
            new_grant_revision: pane.grant_revision,
        });
    }

    // R07：按生命周期兼容表判定待评审子会话只读卡，绝不自动恢复可写
    let membership = evaluate_pane_membership(if pane.review_readonly {
        "pending_review"
    } else {
        "active_writable"
    });
    if (!membership.can_write || membership.read_only_card_only || membership.requires_explicit_rework)
        && req_tier != "discuss"
    {
        return Ok(TierChangeVerdictDto {
            accepted: false,
            requested: req_tier,
            approved: None,
            effective: "discuss".into(),
            rejection_reason: Some(
                "该子会话正处于待评审只读卡状态，绝不自动恢复可写权限；请先在签字台显式退回返工".into(),
            ),
            cache_impact,
            cache_note,
            new_grant_revision: pane.grant_revision,
        });
    }

    pane.permission_tier = req_tier.clone();
    if let Some(eff) = norm_opt(req.requested_effort.as_deref()) {
        pane.effort = Some(eff.to_string());
    }
    pane.grant_revision = pane.grant_revision.saturating_add(1);
    let new_rev = pane.grant_revision;
    let effective = pane.permission_tier.clone();

    Ok(TierChangeVerdictDto {
        accepted: true,
        requested: req_tier.clone(),
        approved: Some(req_tier),
        effective,
        rejection_reason: None,
        cache_impact,
        cache_note,
        new_grant_revision: new_rev,
    })
}

/// R08：拒绝过期 `sync_revision` 覆盖较新协作状态（防止列表↔三栏切换竞态误清空成员或派活）
pub(super) fn should_reject_stale_sync(current: &DeskStateSnapshot, incoming: &DeskStateSnapshot) -> bool {
    if current.sync_revision == 0 || incoming.sync_revision == 0 {
        return false;
    }
    if incoming.sync_revision < current.sync_revision {
        if !incoming.active {
            return true;
        }
        if current.active && current.desk_id == incoming.desk_id {
            return true;
        }
    }
    false
}

/// 盲审隔离屏障：同轮盲审中，评审员提交自己结论（`blind_submitted == true`）前，绝不可读取同伴回复
pub(super) fn check_blind_review_read_allowed(
    caller: &DeskPaneSnapshot,
    target: &DeskPaneSnapshot,
) -> Result<(), String> {
    if caller.tab_id == target.tab_id {
        return Ok(());
    }
    let Some(c_round) = norm_opt(caller.blind_review_round.as_deref()) else {
        return Ok(());
    };
    let Some(t_round) = norm_opt(target.blind_review_round.as_deref()) else {
        return Ok(());
    };
    if c_round == t_round && !caller.blind_submitted {
        return Err(
            "盲审隔离屏障：你在本轮盲审提交独立评审意见前，不得查看其他评审员的结论".into(),
        );
    }
    Ok(())
}

/// Broker 短轮询空等防烧额度检测：15 秒内对忙碌栏位连续查询 ≥ 3 次时输出提醒
pub(super) fn record_poll_and_warn(
    history: &mut HashMap<(String, String), Vec<Instant>>,
    caller_tab: &str,
    target_key: &str,
    target_busy: bool,
) -> Option<String> {
    let key = (caller_tab.to_string(), target_key.to_string());
    if !target_busy {
        history.remove(&key);
        return None;
    }
    let now = Instant::now();
    let window = Duration::from_secs(15);
    let list = history.entry(key).or_default();
    list.retain(|t| now.duration_since(*t) <= window);
    list.push(now);
    if list.len() >= 3 {
        Some(
            "检测到高频短轮询：目标栏仍在运行或深度思考，请使用单次阻塞等待或等完工自动回调，禁止反复短间隔唤醒模型浪费额度"
                .into(),
        )
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::{sync_state_in, BrokerInner, DeskPaneSnapshot, DeskStateSnapshot};
    use std::sync::Mutex;

    fn make_inner(panes: Vec<DeskPaneSnapshot>, rev: u64) -> Mutex<BrokerInner> {
        let mut inner = BrokerInner {
            state: DeskStateSnapshot {
                active: true,
                desk_id: "desk-m2b".into(),
                mode: "auto".into(),
                allow_all_command: false,
                paused: false,
                round_count: 0,
                max_rounds: 20,
                budget_usd: None,
                sync_revision: rev,
                panes,
            },
            deliveries: HashMap::new(),
            interrupted: Vec::new(),
            persist_path: None,
            questions: HashMap::new(),
            question_counts: HashMap::new(),
            batch_buffers: HashMap::new(),
            current_cost_usd: 0.0,
            has_unpriced_api_usage: false,
            unpriced_models: Vec::new(),
            auth: super::super::auth::BrokerAuthState::new(false),
            poll_history: HashMap::new(),
            emitter: None,
        };
        inner.auth.sync_state(&inner.state);
        Mutex::new(inner)
    }

    fn pane(tab_id: &str, alias: &str, can_command: bool) -> DeskPaneSnapshot {
        DeskPaneSnapshot {
            tab_id: tab_id.into(),
            alias: alias.into(),
            can_command,
            agent_id: "claude-code".into(),
            model: "claude-opus-5-5".into(),
            cwd: "/proj".into(),
            permission_tier: "discuss".into(),
            native_mode: true,
            running: true,
            visible: true,
            run_id: Some(format!("run-{tab_id}")),
            generation: 1,
            grant_revision: 1,
            ..Default::default()
        }
    }

    #[test]
    fn r07_pending_review_child_session_stays_readonly_and_rejects_write_upgrade() {
        let policy = evaluate_pane_membership("pending_review");
        assert!(!policy.can_write && policy.read_only_card_only && policy.requires_explicit_rework);

        let mut p = pane("t-sub", "子会话", false);
        p.review_readonly = true;
        let inner = make_inner(vec![p], 1);

        let verdict = adjudicate_tier_change_in(
            &inner,
            &TierChangeRequestDto {
                tab_id: "t-sub".into(),
                expected_run_id: Some("run-t-sub".into()),
                expected_generation: 1,
                expected_grant_revision: 1,
                requested_tier: "auto".into(),
                requested_effort: None,
                model_changed: false,
                acceptance_locked: false,
            },
        )
        .unwrap();
        assert!(!verdict.accepted, "待评审只读卡绝不可自动恢复可写");
        assert_eq!(verdict.effective, "discuss");
        assert!(verdict.rejection_reason.unwrap().contains("待评审只读卡"));
    }

    #[test]
    fn r09_atomic_tier_change_rejects_stale_run_generation_and_acceptance_lock_and_tags_cache() {
        let mut p = pane("t-exec", "执行栏", false);
        p.effort = Some("low".into());
        p.generation = 2; // 执行体已在用户确认横幅期间重开到代次 2
        let inner = make_inner(vec![p], 1);

        // 1. 旧确认横幅仍带着 generation=1 → 必须拒绝（R09）
        let stale = adjudicate_tier_change_in(
            &inner,
            &TierChangeRequestDto {
                tab_id: "t-exec".into(),
                expected_run_id: Some("run-t-exec".into()),
                expected_generation: 1,
                expected_grant_revision: 1,
                requested_tier: "ask".into(),
                requested_effort: Some("high".into()),
                model_changed: false,
                acceptance_locked: false,
            },
        )
        .unwrap();
        assert!(!stale.accepted);
        assert!(stale.rejection_reason.unwrap().contains("重开"));
        assert_eq!(stale.cache_impact, "full_rebuild", "改 effort 必须标全量破缓存");

        // 2. 带正确代次但命中验收锁 → 撤批
        let locked = adjudicate_tier_change_in(
            &inner,
            &TierChangeRequestDto {
                tab_id: "t-exec".into(),
                expected_run_id: Some("run-t-exec".into()),
                expected_generation: 2,
                expected_grant_revision: 1,
                requested_tier: "ask".into(),
                requested_effort: Some("low".into()),
                model_changed: false,
                acceptance_locked: true,
            },
        )
        .unwrap();
        assert!(!locked.accepted);
        assert!(locked.rejection_reason.unwrap().contains("验收锁"));

        // 3. 正确代次且无验收锁 → 原子生效并递增 grant_revision
        let ok = adjudicate_tier_change_in(
            &inner,
            &TierChangeRequestDto {
                tab_id: "t-exec".into(),
                expected_run_id: Some("run-t-exec".into()),
                expected_generation: 2,
                expected_grant_revision: 1,
                requested_tier: "ask".into(),
                requested_effort: Some("high".into()),
                model_changed: false,
                acceptance_locked: false,
            },
        )
        .unwrap();
        assert!(ok.accepted);
        assert_eq!(ok.approved.as_deref(), Some("ask"));
        assert_eq!(ok.effective, "ask");
        assert_eq!(ok.new_grant_revision, 2);
        assert_eq!(ok.cache_impact, "full_rebuild");
    }

    #[test]
    fn r08_and_r13_rejects_stale_sync_and_keeps_hidden_member_alive() {
        let p1 = pane("t-main", "主控", true);
        let mut p2 = pane("t-hidden", "文献员", false);
        p2.visible = false; // 切回列表视图后该成员处于隐藏态
        let inner = make_inner(vec![p1.clone(), p2.clone()], 5);

        // 过期同步（sync_revision=3 < 5 且误报 active=false）必须被拒绝（R08）
        let stale_drop = DeskStateSnapshot {
            active: false,
            desk_id: "desk-m2b".into(),
            sync_revision: 3,
            panes: Vec::new(),
            ..Default::default()
        };
        assert!(should_reject_stale_sync(&inner.lock().unwrap().state, &stale_drop));
        sync_state_in(&inner, stale_drop);
        let g = inner.lock().unwrap();
        assert!(g.state.active, "过期同步不得关掉协作桌");
        assert_eq!(g.state.panes.len(), 2, "隐藏成员仍留在协作名单里（R13）");
        assert!(!g.state.panes[1].visible);
        assert!(g.state.panes[1].running);
    }

    #[test]
    fn blind_review_barrier_and_short_poll_warning() {
        let mut r1 = pane("t-r1", "审稿A", false);
        r1.blind_review_round = Some("round-1".into());
        r1.blind_submitted = false;
        let mut r2 = pane("t-r2", "审稿B", false);
        r2.blind_review_round = Some("round-1".into());
        r2.blind_submitted = true;

        assert!(check_blind_review_read_allowed(&r1, &r2).is_err(), "未提交前不得偷看同伴盲审结论");
        r1.blind_submitted = true;
        assert!(check_blind_review_read_allowed(&r1, &r2).is_ok(), "提交后允许互相核对");

        let mut hist = HashMap::new();
        assert!(record_poll_and_warn(&mut hist, "t-main", "t-exec", true).is_none());
        assert!(record_poll_and_warn(&mut hist, "t-main", "t-exec", true).is_none());
        let warn = record_poll_and_warn(&mut hist, "t-main", "t-exec", true);
        assert!(warn.unwrap().contains("高频短轮询"));
    }
}
