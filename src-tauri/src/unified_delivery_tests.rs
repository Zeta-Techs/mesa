use super::*;
use serde::Deserialize;
use std::fs;
use std::path::PathBuf;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FixtureRoot {
    unified_channel_cases: Vec<FixtureChannelCase>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FixtureChannelCase {
    id: String,
    desk_active: bool,
    desk_member_tab_ids: Vec<String>,
    desk_member_run_ids: Vec<String>,
    sender_tab_id: Option<String>,
    sender_run_id: Option<String>,
    recipient_tab_id: Option<String>,
    recipient_run_id: Option<String>,
    same_project: bool,
    expected_channel: Option<String>,
}

#[test]
fn unified_channel_selection_matches_shared_fixture() {
    let fixture_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../tests/fixtures/independent-review-cases.json");
    let raw = fs::read_to_string(&fixture_path).expect("读取共读夹具失败");
    let fixture: FixtureRoot = serde_json::from_str(&raw).expect("解析共读夹具失败");

    for c in fixture.unified_channel_cases {
        let actual = select_delivery_channel(&ChannelSelectionInput {
            desk_active: c.desk_active,
            desk_member_tab_ids: c.desk_member_tab_ids,
            desk_member_run_ids: c.desk_member_run_ids,
            sender_tab_id: c.sender_tab_id,
            sender_run_id: c.sender_run_id,
            recipient_tab_id: c.recipient_tab_id,
            recipient_run_id: c.recipient_run_id,
            same_project: c.same_project,
        })
        .map(str::to_string);
        assert_eq!(actual, c.expected_channel, "case={}", c.id);
    }
}

#[test]
fn message_id_dedupe_and_undelivered_no_reroute() {
    let msg_id = format!("umsg-test-{}", uuid::Uuid::new_v4().simple());

    // 跨项目且不在同一协作桌 → 首次调用标为 undelivered（不改道），二次相同 messageId 幂等去重
    let first = send_unified_message_with(
        None,
        UnifiedDeliverySendInputDto {
            message_id: msg_id.clone(),
            project_root: None,
            from_tab_id: Some("t-p1".into()),
            from_run_id: Some("run-p1".into()),
            from_label: Some("项目A主对话".into()),
            to_tab_id: Some("t-p2".into()),
            to_run_id: Some("run-p2".into()),
            to_label: Some("项目B对话".into()),
            text: "这条跨项目消息不应被送达".into(),
            same_project: Some(false),
            is_initial_review_prompt: false,
            desk_active_hint: None,
            desk_id_hint: None,
            desk_member_tab_ids_hint: None,
            desk_member_run_ids_hint: None,
        },
    )
    .unwrap();
    assert!(!first.duplicate_ignored);
    assert_eq!(first.record.status, "undelivered");
    assert!(first.record.failure_reason.is_some());

    let dup = send_unified_message_with(
        None,
        UnifiedDeliverySendInputDto {
            message_id: msg_id.clone(),
            project_root: Some("/tmp/proj".into()),
            from_tab_id: Some("t-p1".into()),
            from_run_id: Some("run-p1".into()),
            from_label: Some("项目A主对话".into()),
            to_tab_id: Some("t-p2".into()),
            to_run_id: Some("run-p2".into()),
            to_label: Some("项目B对话".into()),
            text: "重复同 messageId 事件".into(),
            same_project: Some(true),
            is_initial_review_prompt: false,
            desk_active_hint: None,
            desk_id_hint: None,
            desk_member_tab_ids_hint: None,
            desk_member_run_ids_hint: None,
        },
    )
    .unwrap();
    assert!(dup.duplicate_ignored, "重复 messageId 必须被幂等拦截");
    assert_eq!(dup.record.message_id, msg_id);
    assert!(
        is_message_handled_elsewhere(&msg_id),
        "已处理或终态 messageId 必须阻止 project_mail 再次投递"
    );

    // 显式回写送达失败原因时自动脱敏且保持原选定通道不变
    let msg_fail = format!("umsg-fail-{}", uuid::Uuid::new_v4().simple());
    let leaked_tok = format!("sk-ant-api03-{}", "m".repeat(48));
    let marked = mark_unified_delivery_outcome_at(
        &msg_fail,
        "undelivered",
        Some(&format!("连接断开：{leaked_tok}")),
        Some(UnifiedMessageRecordDto {
            message_id: msg_fail.clone(),
            project_root: Some("/proj/a".into()),
            desk_id: Some("desk-a".into()),
            from_session: "t-main".into(),
            from_tab_id: Some("t-main".into()),
            from_run_id: Some("run-main".into()),
            from_label: "主对话".into(),
            to_session: "t-rev-a".into(),
            to_tab_id: Some("t-rev-a".into()),
            to_run_id: Some("run-rev-a".into()),
            to_label: "评审 A".into(),
            channel: "desk".into(),
            status: "pending_approval".into(),
            failure_reason: None,
            text_preview: "请评估范围".into(),
            created_at: String::new(),
            updated_at: String::new(),
        }),
    )
    .unwrap();
    assert_eq!(marked.channel, "desk", "送达失败不得改走 project_mail");
    assert_eq!(marked.status, "undelivered");
    assert!(
        !marked
            .failure_reason
            .as_deref()
            .unwrap_or("")
            .contains(&leaked_tok),
        "失败原因出站前必须脱敏"
    );
}
