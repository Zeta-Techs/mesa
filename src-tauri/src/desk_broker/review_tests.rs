use super::*;
use crate::desk_broker::adjudication::{adjudicate_tier_change_in, TierChangeRequestDto};
use crate::desk_broker::auth::PaneGrantPolicy;
use crate::desk_broker::review_barrier::{
    check_and_record_review_send_barrier, check_independent_review_read_allowed,
};
use crate::desk_broker::{
    loopback_http_json, start_broker_with, sync_state_in, DeskPaneSnapshot, DeskStateSnapshot,
    SendRequestBody,
};
use serde::Deserialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

fn temp_project_dir(tag: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!("mesa-t16a-{tag}-{}", uuid::Uuid::new_v4().simple()));
    fs::create_dir_all(p.join(".ccode")).unwrap();
    p
}

fn sample_members(tab_host: &str, tab_a: &str, tab_b: &str) -> Vec<ReviewMemberInputDto> {
    vec![
        ReviewMemberInputDto {
            slot_id: "host".into(),
            role: "host".into(),
            alias: "主对话".into(),
            tab_id: tab_host.into(),
            run_id: Some(format!("run-{tab_host}")),
            agent_id: "agy".into(),
            profile_id: Some("p-agy".into()),
            model: "gemini-3.1-pro".into(),
            permission: "ask".into(),
        },
        ReviewMemberInputDto {
            slot_id: "reviewer_a".into(),
            role: "reviewer".into(),
            alias: "评审 A".into(),
            tab_id: tab_a.into(),
            run_id: Some(format!("run-{tab_a}")),
            agent_id: "claude-code".into(),
            profile_id: Some("p-cl".into()),
            model: "claude-opus-4-6".into(),
            permission: "discuss".into(),
        },
        ReviewMemberInputDto {
            slot_id: "reviewer_b".into(),
            role: "reviewer".into(),
            alias: "评审 B".into(),
            tab_id: tab_b.into(),
            run_id: Some(format!("run-{tab_b}")),
            agent_id: "codex".into(),
            profile_id: Some("p-cx".into()),
            model: "gpt-5.4".into(),
            permission: "discuss".into(),
        },
    ]
}

fn make_pane(
    tab_id: &str,
    alias: &str,
    can_command: bool,
    cwd: &str,
    review_id: Option<&str>,
) -> DeskPaneSnapshot {
    DeskPaneSnapshot {
        tab_id: tab_id.into(),
        alias: alias.into(),
        can_command,
        agent_id: if can_command { "agy" } else { "claude-code" }.into(),
        model: "m1".into(),
        cwd: cwd.into(),
        permission_tier: "discuss".into(),
        native_mode: true,
        running: true,
        visible: true,
        run_id: Some(format!("run-{tab_id}")),
        generation: 1,
        grant_revision: 1,
        blind_review_round: review_id.map(str::to_string),
        ..Default::default()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FixtureRoot {
    max_review_rounds: usize,
    opinion_ledger_cases: Vec<FixtureLedgerCase>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FixtureSlot {
    slot_id: String,
    alias: String,
    model: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FixtureEvent {
    stage: String,
    slot_id: String,
    kind: String,
    text: String,
    #[serde(default)]
    reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FixtureExpected {
    submitted_count: usize,
    is_limited_opinion: bool,
    can_claim_consensus: bool,
    status_label: String,
    absent_aliases: Vec<String>,
    slot_statuses: HashMap<String, String>,
    #[serde(default)]
    retained_opinion_substring: HashMap<String, String>,
    duplicate_counts: HashMap<String, usize>,
    summary_must_not_contain_consensus: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FixtureLedgerCase {
    id: String,
    reviewer_slots: Vec<FixtureSlot>,
    events: Vec<FixtureEvent>,
    advance_to: String,
    raw_summary_draft: String,
    expected: FixtureExpected,
}

#[test]
fn opinion_ledger_matches_shared_fixture_for_dedupe_late_absent_and_limited_opinion() {
    let fixture_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../tests/fixtures/independent-review-cases.json");
    let raw = fs::read_to_string(&fixture_path).expect("读取共读夹具失败");
    let fixture: FixtureRoot = serde_json::from_str(&raw).expect("解析共读夹具失败");
    assert_eq!(fixture.max_review_rounds, MAX_REVIEW_ROUNDS);

    for case in fixture.opinion_ledger_cases {
        let proj = temp_project_dir(&case.id);
        let proj_str = proj.to_string_lossy().into_owned();
        let mut members = vec![ReviewMemberInputDto {
            slot_id: "host".into(),
            role: "host".into(),
            alias: "主对话".into(),
            tab_id: "t-host".into(),
            run_id: Some("run-host".into()),
            agent_id: "agy".into(),
            profile_id: None,
            model: "gemini-3.1-pro".into(),
            permission: "ask".into(),
        }];
        for (idx, s) in case.reviewer_slots.iter().enumerate() {
            members.push(ReviewMemberInputDto {
                slot_id: s.slot_id.clone(),
                role: "reviewer".into(),
                alias: s.alias.clone(),
                tab_id: format!("t-rev-{idx}"),
                run_id: Some(format!("run-rev-{idx}")),
                agent_id: if idx % 2 == 0 { "claude-code" } else { "codex" }.into(),
                profile_id: None,
                model: s.model.clone(),
                permission: "discuss".into(),
            });
        }

        let created = create_independent_review_at(IndependentReviewCreateInputDto {
            project_root: proj_str.clone(),
            desk_id: Some(format!("desk-{}", case.id)),
            question: "评估综述纳入范围与稳定性测试时长门槛".into(),
            shared_files: vec!["TASK.md".into(), "papers/screening.md".into()],
            max_rounds: Some(6),
            budget_usd: Some(5.0),
            target_step: None,
            members,
        })
        .unwrap();

        let mut cur_stage = "round1_blind".to_string();
        for ev in &case.events {
            if ev.stage != cur_stage {
                advance_review_stage_at(&proj_str, &created.review_id, &ev.stage).unwrap();
                cur_stage.clone_from(&ev.stage);
            }
            record_review_submission_at(ReviewSubmissionInputDto {
                project_root: proj_str.clone(),
                review_id: created.review_id.clone(),
                slot_id: Some(ev.slot_id.clone()),
                tab_id: None,
                run_id: None,
                kind: ev.kind.clone(),
                text: ev.text.clone(),
                reason: ev.reason.clone(),
            })
            .unwrap();
        }
        if cur_stage != case.advance_to {
            advance_review_stage_at(&proj_str, &created.review_id, &case.advance_to).unwrap();
        }

        let saved = save_review_outcome_at(
            &proj_str,
            &created.review_id,
            ReviewOutcomeInputDto {
                consensus: vec!["双方达成共识：纳入碱性工业条件".into()],
                divergences: Vec::new(),
                evidences: Vec::new(),
                suggestions: Vec::new(),
                summary_text: case.raw_summary_draft.clone(),
            },
            case.advance_to == "completed",
        )
        .unwrap();

        let submitted_count = saved
            .ledger
            .iter()
            .filter(|e| e.status == "submitted")
            .count();
        assert_eq!(submitted_count, case.expected.submitted_count, "case={}", case.id);
        for (slot, exp_st) in &case.expected.slot_statuses {
            let entry = saved.ledger.iter().find(|e| &e.slot_id == slot).unwrap();
            assert_eq!(&entry.status, exp_st, "case={} slot={}", case.id, slot);
            if exp_st != "submitted" {
                assert!(
                    entry.opinion_text.is_empty(),
                    "迟到或缺席评审绝不可保留正式意见正文: case={} slot={}",
                    case.id,
                    slot
                );
            }
        }
        for (slot, sub) in &case.expected.retained_opinion_substring {
            let entry = saved.ledger.iter().find(|e| &e.slot_id == slot).unwrap();
            assert!(
                entry.opinion_text.contains(sub),
                "重复回信后应保留首次正式提交: case={} text={}",
                case.id,
                entry.opinion_text
            );
        }
        for (slot, exp_dup) in &case.expected.duplicate_counts {
            let entry = saved.ledger.iter().find(|e| &e.slot_id == slot).unwrap();
            assert_eq!(
                entry.duplicate_ignored_count, *exp_dup,
                "case={} slot={}",
                case.id, slot
            );
        }

        let outcome = saved.outcome.as_ref().expect("必须产出结构化 outcome");
        assert_eq!(
            outcome.is_limited_opinion, case.expected.is_limited_opinion,
            "case={}",
            case.id
        );
        assert_eq!(
            outcome.can_claim_consensus, case.expected.can_claim_consensus,
            "case={}",
            case.id
        );
        assert_eq!(
            outcome.status_label, case.expected.status_label,
            "case={}",
            case.id
        );
        let actual_absent: Vec<String> = outcome
            .absent_reviewers
            .iter()
            .map(|a| a.alias.clone())
            .collect();
        assert_eq!(actual_absent, case.expected.absent_aliases, "case={}", case.id);

        if case.expected.summary_must_not_contain_consensus {
            assert!(
                outcome.consensus.is_empty(),
                "有限意见绝不能保留 consensus 列表: case={}",
                case.id
            );
            assert!(
                !outcome.summary_text.contains("达成共识"),
                "有限意见摘要绝不得包含『达成共识』: {}",
                outcome.summary_text
            );
            let disk_json = fs::read_to_string(proj.join(INDEPENDENT_REVIEWS_REL)).unwrap();
            assert!(
                !disk_json.contains("达成共识"),
                "落盘 JSON 记录中亦绝不得出现『达成共识』字样: case={}",
                case.id
            );
        }
        let _ = fs::remove_dir_all(&proj);
    }
}

#[test]
fn reviewer_readonly_is_enforced_on_creation_and_runtime_tier_change() {
    let proj = temp_project_dir("readonly");
    let proj_str = proj.to_string_lossy().into_owned();

    // 1. 创建会审时试图把评审设为可写 → 直接拒绝
    let mut bad_members = sample_members("t-h", "t-a", "t-b");
    bad_members[1].permission = "auto".into();
    let err = create_independent_review_at(IndependentReviewCreateInputDto {
        project_root: proj_str.clone(),
        desk_id: Some("desk-ro".into()),
        question: "审查统计方法".into(),
        shared_files: Vec::new(),
        max_rounds: Some(6),
        budget_usd: None,
        target_step: None,
        members: bad_members,
    })
    .unwrap_err();
    assert!(err.contains("固定为只读"), "期望拒绝可写评审：{err}");

    // 2. 轮数超过 20 轮上限 → 直接拒绝
    let round_err = create_independent_review_at(IndependentReviewCreateInputDto {
        project_root: proj_str.clone(),
        desk_id: Some("desk-ro".into()),
        question: "审查统计方法".into(),
        shared_files: Vec::new(),
        max_rounds: Some(25),
        budget_usd: None,
        target_step: None,
        members: sample_members("t-h", "t-a", "t-b"),
    })
    .unwrap_err();
    assert!(round_err.contains("20"), "期望 20 轮上限拦截：{round_err}");

    // 3. 正常创建后，运行期尝试对评审栏请求改档为 ask / auto → 被后端原子改档拒绝
    let rec = create_independent_review_at(IndependentReviewCreateInputDto {
        project_root: proj_str.clone(),
        desk_id: Some("desk-ro-live".into()),
        question: "审查纳入排除标准".into(),
        shared_files: vec!["TASK.md".into()],
        max_rounds: Some(8),
        budget_usd: Some(2.0),
        target_step: None,
        members: sample_members("t-h", "t-a", "t-b"),
    })
    .unwrap();

    let rt = start_broker_with(Arc::new(|_, _| {}), None, None, false).unwrap();
    sync_state_in(
        &rt.inner,
        DeskStateSnapshot {
            active: true,
            desk_id: "desk-ro-live".into(),
            mode: "auto".into(),
            allow_all_command: false,
            paused: false,
            round_count: 0,
            max_rounds: 8,
            budget_usd: Some(2.0),
            sync_revision: 1,
            panes: vec![
                make_pane("t-h", "主对话", true, &proj_str, None),
                make_pane("t-a", "评审 A", false, &proj_str, Some(&rec.review_id)),
                make_pane("t-b", "评审 B", false, &proj_str, Some(&rec.review_id)),
            ],
        },
    );

    let verdict = adjudicate_tier_change_in(
        &rt.inner,
        &TierChangeRequestDto {
            tab_id: "t-a".into(),
            expected_run_id: Some("run-t-a".into()),
            expected_generation: 1,
            expected_grant_revision: 1,
            requested_tier: "auto".into(),
            requested_effort: None,
            model_changed: false,
            acceptance_locked: false,
        },
    )
    .unwrap();
    assert!(!verdict.accepted, "独立会审评审席改档必须被拒");
    assert_eq!(verdict.effective, "discuss");
    assert!(verdict
        .rejection_reason
        .unwrap_or_default()
        .contains("固定为只读"));

    rt.stop.store(true, std::sync::atomic::Ordering::Release);
    rt.server.unblock();
    let _ = fs::remove_dir_all(&proj);
}

#[test]
fn round1_blind_barrier_blocks_peer_reads_and_host_forwarding_over_http_until_authorized() {
    let proj = temp_project_dir("barrier");
    let proj_str = proj.to_string_lossy().into_owned();

    let rec = create_independent_review_at(IndependentReviewCreateInputDto {
        project_root: proj_str.clone(),
        desk_id: Some("desk-blind-1".into()),
        question: "独立评估长期稳定性评价指标".into(),
        shared_files: vec!["TASK.md".into()],
        max_rounds: Some(6),
        budget_usd: None,
        target_step: None,
        members: sample_members("t-host-b", "t-rev-a1", "t-rev-b1"),
    })
    .unwrap();
    // 建档即登记首轮问题已由 Mesa 下发，不再需要手动标记

    // B 先交了首轮意见
    record_review_submission_at(ReviewSubmissionInputDto {
        project_root: proj_str.clone(),
        review_id: rec.review_id.clone(),
        slot_id: Some("reviewer_b".into()),
        tab_id: None,
        run_id: None,
        kind: "reply".into(),
        text: "评审 B 的机密首轮结论：必须剔除少于 100 小时的短期测试".into(),
        reason: None,
    })
    .unwrap();

    let host_pane = make_pane("t-host-b", "主对话", true, &proj_str, None);
    let mut pane_a = make_pane("t-rev-a1", "评审 A", false, &proj_str, Some(&rec.review_id));
    let mut pane_b = make_pane("t-rev-b1", "评审 B", false, &proj_str, Some(&rec.review_id));
    pane_b.last_reply = "评审 B 的机密首轮结论：必须剔除少于 100 小时的短期测试".into();
    pane_a.last_reply = String::new();

    // 1. 纯函数级校验：评审 A 读 B 被拦，主持把 B 的意见转给 A 也被拦
    let read_err = check_independent_review_read_allowed("desk-blind-1", &pane_a, &pane_b).unwrap_err();
    assert!(read_err.contains("首轮隔离屏障"));
    let fwd_err = check_and_record_review_send_barrier(
        "desk-blind-1",
        &host_pane,
        &pane_a,
        "给你参考：评审 B认为必须剔除短期测试",
        false,
    )
    .unwrap_err();
    assert!(fwd_err.contains("首轮隔离屏障"));

    // 2. 真实 loopback HTTP `/read` 与 `/send` 路由拦截校验
    let rt = start_broker_with(Arc::new(|_, _| {}), None, None, false).unwrap();
    sync_state_in(
        &rt.inner,
        DeskStateSnapshot {
            active: true,
            desk_id: "desk-blind-1".into(),
            mode: "auto".into(),
            allow_all_command: false,
            paused: false,
            round_count: 0,
            max_rounds: 6,
            budget_usd: None,
            sync_revision: 1,
            panes: vec![host_pane.clone(), pane_a.clone(), pane_b.clone()],
        },
    );
    let (tok_host, tok_a) = {
        let mut g = rt.inner.lock().unwrap();
        let (th, _) = g
            .auth
            .local_tokens
            .issue("t-host-b", Some("run-t-host-b"), PaneGrantPolicy::default());
        let (ta, _) = g
            .auth
            .local_tokens
            .issue("t-rev-a1", Some("run-t-rev-a1"), PaneGrantPolicy::default());
        (th, ta)
    };

    // 评审 A 经 HTTP `/read` 偷看评审 B → 403
    let (code_read, val_read) = loopback_http_json(
        rt.port,
        &tok_a,
        "GET",
        "/read?target=%E8%AF%84%E5%AE%A1%20B",
        None,
        None,
        None,
        5,
    )
    .unwrap();
    assert_eq!(code_read, 403, "评审 A 首轮读 B 必须返回 403: {val_read}");
    assert!(val_read["error"].as_str().unwrap_or("").contains("首轮隔离屏障"));

    // 主持在首轮结束前经 HTTP `/send` 把 B 的意见转给 A → 403
    let send_body = serde_json::to_vec(&SendRequestBody {
        target: "评审 A".into(),
        message: "评审 B 的机密首轮结论：必须剔除少于 100 小时的短期测试，你怎么看？".into(),
        wait: false,
        notify_on_finish: false,
        batch: None,
        timeout_secs: None,
        scope: Vec::new(),
        verify: None,
    })
    .unwrap();
    let (code_send, val_send) = loopback_http_json(
        rt.port,
        &tok_host,
        "POST",
        "/send",
        None,
        None,
        Some(&send_body),
        5,
    )
    .unwrap();
    assert_eq!(code_send, 403, "主持首轮转发同伴意见必须返回 403: {val_send}");
    assert!(val_send["error"].as_str().unwrap_or("").contains("首轮隔离屏障"));

    // 主持或评审在首轮结束前经 HTTP `/ask` 跨栏提问透传同伴意见同样必须返回 403（P0-3）
    let ask_body = serde_json::to_vec(&serde_json::json!({
        "target": "评审 A",
        "question": "评审 B 认为要剔除短期测试，你同意吗？",
        "wait": false
    }))
    .unwrap();
    let (code_ask, val_ask) = loopback_http_json(
        rt.port,
        &tok_host,
        "POST",
        "/ask",
        None,
        None,
        Some(&ask_body),
        5,
    )
    .unwrap();
    assert_eq!(code_ask, 403, "主持首轮经 /ask 透传同伴意见必须返回 403: {val_ask}");
    assert!(val_ask["error"].as_str().unwrap_or("").contains("首轮隔离屏障"));

    // 不夹带同伴意见的普通消息同样被拦：首轮问题只由 Mesa 下发，Agent 经 `/send` 不享受首轮放行
    let clean_body = serde_json::to_vec(&SendRequestBody {
        target: "评审 B".into(),
        message: "请补充说明你的评估口径".into(),
        wait: false,
        notify_on_finish: false,
        batch: None,
        timeout_secs: None,
        scope: Vec::new(),
        verify: None,
    })
    .unwrap();
    let (code_clean, val_clean) = loopback_http_json(
        rt.port,
        &tok_host,
        "POST",
        "/send",
        None,
        None,
        Some(&clean_body),
        5,
    )
    .unwrap();
    assert_eq!(code_clean, 403, "首轮授权前主持给评审发任何消息都必须返回 403: {val_clean}");
    assert!(val_clean["error"].as_str().unwrap_or("").contains("首轮隔离屏障"));

    // 3. 用户点击授权进入 cross_challenge（质疑阶段）后，读取与主持跨栏派发均解锁
    advance_review_stage_at(&proj_str, &rec.review_id, "cross_challenge").unwrap();
    let (code_after, val_after) = loopback_http_json(
        rt.port,
        &tok_a,
        "GET",
        "/read?target=%E8%AF%84%E5%AE%A1%20B",
        None,
        None,
        None,
        5,
    )
    .unwrap();
    assert_eq!(code_after, 200, "用户授权进入质疑阶段后应允许读取: {val_after}");

    rt.stop.store(true, std::sync::atomic::Ordering::Release);
    rt.server.unblock();
    let _ = fs::remove_dir_all(&proj);
}

#[test]
fn review_persistence_redacts_secrets_and_survives_reload() {
    let proj = temp_project_dir("redact");
    let proj_str = proj.to_string_lossy().into_owned();
    let fake_key = format!("sk-ant-api03-{}", "z".repeat(48));

    let created = create_independent_review_at(IndependentReviewCreateInputDto {
        project_root: proj_str.clone(),
        desk_id: Some("desk-sec".into()),
        question: format!("核查实验参数（勿泄露 {fake_key}）"),
        shared_files: vec!["TASK.md".into()],
        max_rounds: Some(4),
        budget_usd: None,
        target_step: None,
        members: sample_members("t-h2", "t-a2", "t-b2"),
    })
    .unwrap();
    assert!(!created.question.contains(&fake_key), "创建返回前必须脱敏");

    let sub = record_review_submission_at(ReviewSubmissionInputDto {
        project_root: proj_str.clone(),
        review_id: created.review_id.clone(),
        slot_id: Some("reviewer_a".into()),
        tab_id: None,
        run_id: None,
        kind: "reply".into(),
        text: format!("在 TASK.md:10 发现配置片段 {fake_key}，建议移除"),
        reason: None,
    })
    .unwrap();
    assert!(!sub.record.ledger[0].opinion_text.contains(&fake_key));

    let disk_raw = fs::read_to_string(proj.join(INDEPENDENT_REVIEWS_REL)).unwrap();
    assert!(!disk_raw.contains(&fake_key), "磁盘落盘记录严禁留存明文密钥");

    let listed = list_independent_reviews_at(&proj_str).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].review_id, created.review_id);
    assert!(!listed[0].ledger[0].opinion_text.contains(&fake_key));

    let _ = fs::remove_dir_all(&proj);
}
