use super::*;
use crate::desk_broker::review_launch_guard::{
    blocked_outcome, claim_and_prepare_review_launch_at, ReviewBudgetBoundaryDto,
};
use crate::desk_broker::review_reconcile::{
    record_attempt_gated_review_event_at, AttemptGatedReviewEventInputDto,
};
use std::path::PathBuf;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManualReviewPreviewDto {
    approval_digest: String,
    connections: Vec<AutoCollabConnectionDto>,
    materials: Vec<ReviewMaterialVersionDto>,
}

fn prepare_manual_review(
    input: &mut ReviewLaunchApprovalInputDto,
) -> Result<(PathBuf, PreparedReview, ManualReviewPreviewDto), String> {
    let root = resolve_project_root(&input.project_root)?;
    let card = crate::main_chat_actions::prepare_main_chat_action_execution_at(&root, &input.proposal_id)?;
    if card.status != "ready" || card.card.kind != "collaborate"
        || card.card.raw_kind == "propose_expert" || card.card.execution_state != "pending"
    {
        return Err("原会审提议已处理或已过期，请回到主对话核对".into());
    }
    let prepared = prepare_review(&root, input, true, &ProfileStore::new()?.list()?)?;
    let connections = prepared.seats.iter().map(|seat| seat.connection.clone()).collect::<Vec<_>>();
    input.project_root = root.to_string_lossy().into_owned();
    input.input_versions = prepared.materials.clone();
    input.budget_boundary.estimated_round1_usd = connections.iter().try_fold(0.0, |total, conn| {
        if conn.official {
            Some(total)
        } else {
            conn.quoted_usd_per_call.map(|quote| total + quote)
        }
    });
    if input.budget_boundary.budget_enabled && input.budget_boundary.estimated_round1_usd.is_none() {
        return Err("当前席位含无法估算的费用，不能在硬预算下执行".into());
    }
    let mut approved = input.clone();
    approved.source.clear();
    for seat in &mut approved.seats {
        seat.can_read_whole_project = false;
        seat.supports_excerpt_isolation = true;
    }
    let payload = serde_json::to_vec(&(&approved, &connections)).map_err(|e| e.to_string())?;
    let preview = ManualReviewPreviewDto {
        approval_digest: format!("{:x}", Sha256::digest(payload)),
        connections,
        materials: prepared.materials.clone(),
    };
    Ok((root, prepared, preview))
}

pub(in crate::desk_broker) fn preview_manual_review(mut input: ReviewLaunchApprovalInputDto) -> Result<ManualReviewPreviewDto, String> {
    prepare_manual_review(&mut input).map(|(_, _, preview)| preview)
}

pub(crate) fn start_manual_review(
    app: Option<&tauri::AppHandle>,
    mut input: ReviewLaunchApprovalInputDto,
    expected_approval_digest: &str,
) -> Result<ReviewLaunchOutcomeDto, String> {
    let (root, prepared, preview) = match prepare_manual_review(&mut input) {
        Ok(ready) => ready,
        Err(err) => {
            if let Ok(root) = resolve_project_root(&input.project_root) {
                let card = crate::main_chat_actions::prepare_main_chat_action_execution_at(&root, &input.proposal_id).ok();
                if card.as_ref().is_some_and(|c| c.status == "already_executed" && c.card.execution_state != "dismissed") {
                    if let Ok(assocs) = crate::desk_broker::review_launch_guard::lookup_review_launch_associations_at(
                        crate::desk_broker::review_launch_guard::ReviewAssociationLookupQueryDto {
                            project_root: root.to_string_lossy().into_owned(),
                            proposal_id: Some(input.proposal_id.clone()),
                            ..Default::default()
                        },
                    ) {
                        if let Some(existing) = assocs.into_iter().find(|a| a.revision == input.revision) {
                            let existing_review = crate::desk_broker::review::list_independent_reviews_at(&root.to_string_lossy())
                                .ok()
                                .and_then(|list| list.into_iter().find(|r| r.review_id == existing.review_id));
                            return Ok(ReviewLaunchOutcomeDto {
                                acquired: false,
                                blocked: false,
                                code: "already_claimed".into(),
                                message: format!(
                                    "该会审批准已由{}受理（操作号 {}，会审 {}），未重复创建或重发首轮请求",
                                    existing.source, existing.operation_id, existing.review_id
                                ),
                                first_round_calls_to_dispatch: 0,
                                extra_expert_calls: 0,
                                formal_writes: 0,
                                material_diffs: Vec::new(),
                                association: Some(existing),
                                review: existing_review,
                            });
                        }
                    }
                }
            }
            return Err(err);
        }
    };
    if preview.approval_digest != expected_approval_digest {
        return Ok(blocked_outcome("approval_changed", "材料、席位或报价在预览后发生变化，请重新确认", Vec::new()));
    }
    for seat in &mut input.seats {
        seat.can_read_whole_project = false;
        seat.supports_excerpt_isolation = true;
    }
    let proposal_id = input.proposal_id.clone();
    let mut outcome = claim_and_prepare_review_launch_at(input)?;
    if outcome.acquired {
        let review_id = outcome.association.as_ref().ok_or("会审关联未保存")?.review_id.clone();
        let app = app.cloned();
        #[cfg(test)]
        let test_config_root = crate::storage::config_root();
        outcome.extra_expert_calls = 0;
        outcome.message = format!("已领取会审 {review_id}，首轮 {} 席等待发送", prepared.seats.len());
        emit_updated_opt(app.as_ref(), &root);
        std::thread::spawn(move || {
            #[cfg(test)]
            let _test_root_guard = test_config_root
                .as_deref()
                .map(crate::storage::redirect_config_root);
            let mut received = 0;
            for (index, seat) in prepared.seats.iter().enumerate() {
                let result = run_manual_seat(
                    &root, &proposal_id, &review_id, index, seat, &prepared.materials,
                );
                let (kind, text, reason) = match result {
                    Ok(text) if !text.trim().is_empty() => ("reply", text, None),
                    Ok(_) => ("failed", String::new(), Some("评审连接未返回正文".to_string())),
                    Err(error) => ("interrupted", String::new(), Some(error)),
                };
                if review_event(&root, &review_id, &seat.connection.seat_id, kind, text, reason).is_ok() && kind == "reply" {
                    received += 1;
                }
                emit_updated_opt(app.as_ref(), &root);
            }
            let _ = crate::main_chat_actions::record_main_chat_action_outcome_at(
                &root, &proposal_id, &format!("会审 {review_id} 已记录 {received}/{} 席首轮意见，其余席位请核对状态", prepared.seats.len()), true,
            );
            if let Some(ref a) = app {
                let _ = a.emit(
                    "main-chat-proposals-changed",
                    serde_json::json!({ "projectRoot": root.to_string_lossy() }),
                );
            }
            emit_updated_opt(app.as_ref(), &root);
        });
    }
    Ok(outcome)
}

fn run_manual_seat(
    root: &Path,
    proposal_id: &str,
    review_id: &str,
    index: usize,
    seat: &PreparedSeat,
    materials: &[ReviewMaterialVersionDto],
) -> Result<String, String> {
    let status = crate::main_chat_actions::prepare_main_chat_action_execution_at(root, proposal_id)?;
    if status.status != "ready" || status.card.execution_state != "pending" {
        return Err("会审授权已撤销，未发送该席请求".into());
    }
    let profiles = ProfileStore::new()?.list()?;
    recheck_prepared_seat(root, seat, materials, &profiles)?;
    let request_id = format!("manual-review-{review_id}-{index}");
    send_prepared_manual_seat(seat, &request_id)
}

pub(super) fn send_prepared_manual_seat(seat: &PreparedSeat, request_id: &str) -> Result<String, String> {
    match &seat.transport {
        Transport::Official(profile) => {
            let alias_slot: std::sync::Arc<std::sync::Mutex<Option<crate::process::CaptureAlias>>> =
                std::sync::Arc::new(std::sync::Mutex::new(None));
            let alias_slot_cb = alias_slot.clone();
            let req_id = request_id.to_string();
            let res = crate::process::with_capture_start_guard(
                Box::new(move |run_id| {
                    if let Ok(mut guard) = alias_slot_cb.lock() {
                        *guard = crate::process::alias_capture(&req_id, run_id);
                    }
                    Ok(())
                }),
                || {
                    crate::ai::ai_prompt_impl_full(
                        vec![profile.clone()], Some(profile.id.clone()), Some(seat.connection.model.clone()),
                        Some("consult"), seat.prompt.clone(), None, None, None,
                    )
                },
            );
            drop(alias_slot);
            res
        }
        Transport::Direct(target) => send_manual_text(target, &seat.prompt, request_id),
    }
}

fn send_manual_text(
    target: &crate::direct_llm::DirectTarget,
    prompt: &str,
    request_id: &str,
) -> Result<String, String> {
    let handle = crate::process::register_capture_handle(request_id)?;
    let reply = crate::direct_llm::complete_bounded_text(target, prompt, MAX_OUTPUT_TOKENS, &handle)?;
    let events = reply.usage.to_usage_events(&reply.model, &crate::usage::today_local());
    if !events.is_empty() {
        let _ = crate::usage::record_ephemeral_usage(&target.usage_agent, request_id, "", false, &events);
    }
    Ok(reply.text)
}

pub(super) fn recheck_prepared_seat(
    root: &Path,
    seat: &PreparedSeat,
    materials: &[ReviewMaterialVersionDto],
    profiles: &[Profile],
) -> Result<(), String> {
    for file in materials {
        read_material(root, file)?;
    }
    let profile = profiles
        .iter()
        .find(|profile| profile.id == seat.connection.profile_id
            && profile.models.contains(&seat.connection.model) && !profile.slot_missing)
        .ok_or("固定连接已不可用")?;
    if binding_sha256(profile)? != seat.connection.binding_sha256
        || (!seat.connection.official
            && crate::usage::bounded_text_request_cost_usd(
                &seat.connection.model, seat.prompt.len(), MAX_OUTPUT_TOKENS,
            ) != seat.connection.quoted_usd_per_call)
    {
        return Err("连接、权限或报价已变，未发出请求".into());
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn manual_review_sends_only_approved_excerpts_and_empty_selection_sends_no_material() {
    use std::time::Duration;

    let project = super::tests::TestProject::new();
    let root = project.path();
    fs::write(root.join("manuscript.md"), "approved-one\nprivate-middle\napproved-three").unwrap();
    fs::write(root.join("unselected.md"), "private-unselected").unwrap();

    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let profile: Profile = serde_json::from_value(serde_json::json!({
        "id": "local-review", "agent": "qwen", "name": "合成连接", "noAuth": true, "hasKey": false,
        "baseUrl": format!("http://{}", server.server_addr().to_ip().unwrap()),
        "models": ["gpt-5-mini"]
    })).unwrap();
    let profiles = [profile];
    let seats: Vec<_> = ["sources", "argument"].map(|id| serde_json::json!({
        "slotId": id, "role": "reviewer", "alias": id, "profileId": "local-review",
        "agentId": "qwen", "model": "gpt-5-mini", "permission": "discuss"
    })).into();
    let mut approval: ReviewLaunchApprovalInputDto = serde_json::from_value(serde_json::json!({
        "projectRoot": root, "proposalId": "fixture", "revision": 1,
        "originConversationId": "main", "originTurnId": "turn-1",
        "question": "合成问题", "accessScope": "selected_excerpts",
        "seats": seats, "maxRounds": 1, "maxCalls": 2,
        "inputVersions": [
            { "path": "manuscript.md", "range": "L1-L1", "approvedVersion": "v1" },
            { "path": "manuscript.md", "range": "L3-L3", "approvedVersion": "v1" }
        ]
    })).unwrap();
    let capture = std::thread::spawn(move || {
        (0..4).map(|_| {
            let mut request = server.recv_timeout(Duration::from_secs(10)).unwrap().unwrap();
            assert_eq!(request.url(), "/v1/chat/completions");
            let body: serde_json::Value = serde_json::from_reader(request.as_reader()).unwrap();
            let response = tiny_http::Response::from_string(
                r#"{"model":"gpt-5-mini","choices":[{"message":{"role":"assistant","content":"合成意见"},"finish_reason":"stop"}]}"#,
            ).with_header(tiny_http::Header::from_bytes("Content-Type", "application/json").unwrap());
            request.respond(response).unwrap();
            body
        }).collect::<Vec<_>>()
    });
    let selected = prepare_review(root, &approval, true, &profiles).unwrap();
    approval.input_versions.clear();
    let question_only = prepare_review(root, &approval, true, &profiles).unwrap();
    for (index, prepared) in [&selected, &question_only].into_iter().enumerate() {
        for (seat_index, seat) in prepared.seats.iter().enumerate() {
            recheck_prepared_seat(root, seat, &prepared.materials, &profiles).unwrap();
            let Transport::Direct(target) = &seat.transport else {
                panic!("合成连接应走有调用上限的 HTTP 通道");
            };
            let id = format!("fixture-{}-{index}-{seat_index}", uuid::Uuid::new_v4());
            assert_eq!(send_manual_text(target, &seat.prompt, &id).unwrap(), "合成意见");
        }
    }
    for (index, request) in capture.join().unwrap().iter().enumerate() {
        let messages = request["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 1);
        let prompt = messages[0]["content"].as_str().unwrap();
        assert!(prompt.contains("合成问题"));
        assert_eq!(request["model"], "gpt-5-mini");
        assert!(request["tools"].is_null());
        assert!(!prompt.contains("private-middle"));
        assert!(!prompt.contains("private-unselected"));
        assert!(!prompt.contains("unselected.md"));
        assert!(!prompt.contains(root.to_str().unwrap()));
        assert_eq!(prompt.contains("manuscript.md"), index < 2);
        assert_eq!(prompt.contains("approved-one"), index < 2);
        assert_eq!(prompt.contains("approved-three"), index < 2);
    }
    fs::write(root.join("manuscript.md"), "v2").unwrap();
    assert!(recheck_prepared_seat(root, &selected.seats[1], &selected.materials, &profiles).is_err());
}

pub(super) fn start(
    app: &tauri::AppHandle,
    mut input: ReviewLaunchApprovalInputDto,
    authorization_id: &str,
) -> Result<ReviewLaunchOutcomeDto, String> {
    let root = resolve_project_root(&input.project_root)?;
    let card =
        crate::main_chat_actions::prepare_main_chat_action_execution_at(&root, &input.proposal_id)?;
    if card.status != "ready"
        || card.card.kind != "collaborate"
        || card.card.raw_kind == "propose_expert"
        || card.card.execution_state != "pending"
    {
        return Ok(blocked_outcome(
            "proposal_unavailable",
            "原提议已处理或当前不可执行，请回到主对话核对",
            Vec::new(),
        ));
    }
    let prepared = prepare_review(&root, &input, false, &ProfileStore::new()?.list()?)?;
    let connections: Vec<_> = prepared
        .seats
        .iter()
        .map(|s| s.connection.clone())
        .collect();
    let materials = material_keys(&prepared.materials);
    input.input_versions = prepared.materials;
    let outcome = update_state(&root, |state| {
        let card = crate::main_chat_actions::prepare_main_chat_action_execution_at(
            &root,
            &input.proposal_id,
        )?;
        if card.status != "ready" || card.card.execution_state != "pending" {
            return Ok(blocked_outcome(
                "proposal_unavailable",
                "原提议已处理或当前不可执行，请回到主对话核对",
                Vec::new(),
            ));
        }
        if state.chat_paused {
            return Ok(blocked_outcome(
                "chat_paused",
                "受限自动复核已在对话中暂停，请在界面明确点击恢复后再自动派发",
                Vec::new(),
            ));
        }
        let Some(auth) = state
            .authorization
            .as_ref()
            .filter(|a| a.authorization_id == authorization_id)
        else {
            return Ok(blocked_outcome(
                "authorization_incomplete",
                "请先保存仍有效的项目授权",
                Vec::new(),
            ));
        };
        if auth.connections.len() != connections.len()
            || auth
                .connections
                .iter()
                .zip(&connections)
                .any(|(a, b)| !bindings_match(a, b))
        {
            return Ok(blocked_outcome(
                "connection_changed",
                "评审席、连接、报价或模型已更改，请重新确认",
                Vec::new(),
            ));
        }
        let used = auth.used_calls + reserved_connections(state, authorization_id);
        let decision = decision_at(
            state,
            auth,
            &connections,
            &materials,
            input.question.clone(),
            used,
            auth.spent_usd + auth.reserved_usd,
            false,
        );
        if !decision.allowed {
            return Ok(blocked_outcome(
                &decision.code,
                decision.message,
                Vec::new(),
            ));
        }
        let budget = auth.budget_usd.unwrap_or_default();
        input.budget_boundary = ReviewBudgetBoundaryDto {
            budget_enabled: budget > 0.0,
            budget_usd: Some(budget),
            raw_budget_input: None,
            estimated_round1_usd: None,
        };
        let proposal_id = input.proposal_id.clone();
        let mut outcome = claim_and_prepare_review_launch_at(input.clone())?;
        if outcome.acquired {
            let id = outcome
                .association
                .as_ref()
                .ok_or("会审关联未保存")?
                .review_id
                .clone();
            state.activities.push(AutoCollabActivityDto {
                activity_id: id.clone(),
                proposal_id,
                review_id: id,
                authorization_id: authorization_id.into(),
                source: auth.source.clone(),
                state: "queued".into(),
                dispatched_calls: 0,
                requested_calls: connections.len() as u32,
                spent_usd: 0.0,
                reserved_usd: 0.0,
                updated_at: crate::sessions::now_iso(),
                stop_requested: false,
                revoked: false,
                message: None,
                owner_instance: instance().into(),
                run_id: None,
            });
            outcome.extra_expert_calls = 0;
            outcome.code = "auto_queued".into();
            outcome.message = "已按本项目授权排队，逐席核对后开始".into();
        }
        Ok(outcome)
    })?;
    if outcome.acquired {
        let id = outcome
            .association
            .as_ref()
            .ok_or("会审关联未保存")?
            .review_id
            .clone();
        let app = app.clone();
        let purpose = input.question;
        emit_updated(&app, &root);
        std::thread::spawn(move || {
            run_review(
                app,
                root,
                id,
                purpose,
                materials,
                input.input_versions,
                prepared.seats,
            )
        });
    }
    Ok(outcome)
}

pub(super) fn claim_seat(
    root: &Path,
    id: &str,
    purpose: &str,
    materials: &[String],
    seat: &AutoCollabConnectionDto,
    index: u32,
    run_id: Option<&str>,
) -> Result<(), String> {
    update_state(root, |state| {
        let activity = state
            .activities
            .iter()
            .find(|a| a.activity_id == id)
            .ok_or("找不到本次协作活动")?;
        let auth = state
            .authorization
            .as_ref()
            .filter(|a| a.authorization_id == activity.authorization_id)
            .ok_or("协作授权已更改")?;
        if !active(activity) || activity.dispatched_calls != index || activity.stop_requested {
            return Err("本次协作已停止或席位已启动".into());
        }
        let decision = decision_at(
            state,
            auth,
            std::slice::from_ref(seat),
            materials,
            purpose.to_owned(),
            auth.used_calls,
            auth.spent_usd + auth.reserved_usd,
            activity.stop_requested,
        );
        if !decision.allowed {
            return Err(decision.message);
        }
        let quote = seat.quoted_usd_per_call.unwrap_or_default();
        let auth = state.authorization.as_mut().ok_or("协作授权已更改")?;
        auth.used_calls += 1;
        auth.reserved_usd += quote;
        let entry = state
            .activities
            .iter_mut()
            .find(|a| a.activity_id == id)
            .ok_or("找不到本次协作活动")?;
        entry.state = "running".into();
        entry.run_id = run_id.map(ToOwned::to_owned);
        entry.dispatched_calls += 1;
        entry.reserved_usd += quote;
        entry.updated_at = crate::sessions::now_iso();
        Ok(())
    })
}

pub(super) fn finish_seat(
    root: &Path,
    id: &str,
    connection: &AutoCollabConnectionDto,
    cost: Option<f64>,
) -> Result<bool, String> {
    update_state(root, |state| {
        let entry = state
            .activities
            .iter_mut()
            .find(|a| a.activity_id == id)
            .ok_or("找不到本次协作活动")?;
        if let Some(cost) = cost.filter(|v| v.is_finite() && *v >= 0.0) {
            let quote = connection.quoted_usd_per_call.unwrap_or_default();
            entry.spent_usd += cost;
            entry.reserved_usd = (entry.reserved_usd - quote).max(0.0);
            if let Some(auth) = state
                .authorization
                .as_mut()
                .filter(|a| a.authorization_id == entry.authorization_id)
            {
                auth.spent_usd += cost;
                auth.reserved_usd = (auth.reserved_usd - quote).max(0.0);
            }
        }
        entry.run_id = None;
        entry.updated_at = crate::sessions::now_iso();
        Ok(entry.stop_requested || entry.revoked)
    })
}

fn review_event(
    root: &Path,
    id: &str,
    slot_id: &str,
    kind: &str,
    text: String,
    reason: Option<String>,
) -> Result<(), String> {
    record_attempt_gated_review_event_at(AttemptGatedReviewEventInputDto {
        project_root: root.to_string_lossy().into_owned(),
        review_id: id.into(),
        slot_id: slot_id.into(),
        attempt: 1,
        kind: kind.into(),
        text,
        reason,
    })
    .map(|_| ())
}

fn run_review(
    app: tauri::AppHandle,
    root: PathBuf,
    id: String,
    purpose: String,
    materials: Vec<String>,
    versions: Vec<ReviewMaterialVersionDto>,
    seats: Vec<PreparedSeat>,
) {
    let result = run_seats(&app, &root, &id, &purpose, &materials, &versions, &seats);
    let stored = update_state(&root, |state| {
        let entry = state
            .activities
            .iter_mut()
            .find(|a| a.activity_id == id)
            .ok_or("找不到本次协作活动")?;
        if active(entry) {
            entry.state = match &result {
                Ok(()) => "completed",
                Err(_) if entry.reserved_usd > 0.0 => "pending_verify",
                Err(_) => "paused",
            }
            .into();
        }
        entry.message = result
            .err()
            .map(|e| crate::sessions::redact_sensitive_text(&e));
        entry.updated_at = crate::sessions::now_iso();
        Ok((entry.proposal_id.clone(), entry.state.clone()))
    });
    if let Ok((proposal_id, state)) = stored {
        if state == "completed" {
            let _ = crate::main_chat_actions::record_main_chat_action_outcome_at(
                &root,
                &proposal_id,
                "独立复核意见已保存，可回到原对话查看",
                true,
            );
            let _ = app.emit(
                "main-chat-proposals-changed",
                serde_json::json!({ "projectRoot": root.to_string_lossy() }),
            );
        }
    }
    emit_updated(&app, &root);
}

fn run_seats(
    app: &tauri::AppHandle,
    root: &Path,
    id: &str,
    purpose: &str,
    materials: &[String],
    versions: &[ReviewMaterialVersionDto],
    seats: &[PreparedSeat],
) -> Result<(), String> {
    for (i, seat) in seats.iter().enumerate() {
        if let Err(reason) = run_seat(app, root, id, purpose, materials, versions, seat, i as u32) {
            for unsent in &seats[i + 1..] {
                review_event(
                    root,
                    id,
                    &unsent.connection.seat_id,
                    "interrupted",
                    String::new(),
                    Some("未发出请求".into()),
                )?;
            }
            return Err(reason);
        }
    }
    Ok(())
}

fn run_seat(
    app: &tauri::AppHandle,
    root: &Path,
    id: &str,
    purpose: &str,
    materials: &[String],
    versions: &[ReviewMaterialVersionDto],
    seat: &PreparedSeat,
    index: u32,
) -> Result<(), String> {
    let slot = &seat.connection.seat_id;
    let checked = || -> Result<(), String> {
        let state = read_state(root)?;
        let activity = state
            .activities
            .iter()
            .find(|a| a.activity_id == id)
            .ok_or("找不到本次协作活动")?;
        if !active(activity) {
            return Err("本次协作已停止，该席请求未发出".into());
        }
        let card = crate::main_chat_actions::prepare_main_chat_action_execution_at(
            root,
            &activity.proposal_id,
        )?;
        if card.status != "ready" || card.card.execution_state != "pending" {
            return Err("原提议已停止或过期，该席请求未发出".into());
        }
        let profiles = ProfileStore::new()?.list()?;
        recheck_prepared_seat(root, seat, versions, &profiles)
    };
    if let Err(reason) = checked() {
        review_event(
            root,
            id,
            slot,
            "interrupted",
            String::new(),
            Some(reason.clone()),
        )?;
        return Err(reason);
    }
    let mut cost = None;
    let response = match &seat.transport {
        Transport::Official(profile) => {
            let (run_root, activity_id, run_purpose, material_keys, connection, run_app) = (
                root.to_path_buf(),
                id.to_string(),
                purpose.to_string(),
                materials.to_vec(),
                seat.connection.clone(),
                app.clone(),
            );
            cost = Some(0.0);
            crate::process::with_capture_start_guard(
                Box::new(move |run_id| {
                    claim_seat(
                        &run_root,
                        &activity_id,
                        &run_purpose,
                        &material_keys,
                        &connection,
                        index,
                        Some(run_id),
                    )?;
                    emit_updated(&run_app, &run_root);
                    Ok(())
                }),
                || {
                    crate::ai::ai_prompt_impl_full(
                        vec![profile.clone()],
                        Some(profile.id.clone()),
                        Some(seat.connection.model.clone()),
                        Some("consult"),
                        seat.prompt.clone(),
                        None,
                        None,
                        None,
                    )
                },
            )
        }
        Transport::Direct(target) => {
            let request_id = format!("auto-collab-{id}-{index}");
            let handle = crate::process::register_capture_handle(&request_id)?;
            if let Err(reason) = claim_seat(
                root,
                id,
                purpose,
                materials,
                &seat.connection,
                index,
                Some(&request_id),
            ) {
                review_event(
                    root,
                    id,
                    slot,
                    "interrupted",
                    String::new(),
                    Some(reason.clone()),
                )?;
                return Err(reason);
            }
            emit_updated(app, root);
            crate::direct_llm::complete_bounded_text(
                target,
                &seat.prompt,
                MAX_OUTPUT_TOKENS,
                &handle,
            )
            .and_then(|reply| {
                let events = reply
                    .usage
                    .to_usage_events(&reply.model, &crate::usage::today_local());
                cost = crate::usage::events_cost_usd(&events);
                if !events.is_empty() {
                    crate::usage::record_ephemeral_usage(
                        &target.usage_agent,
                        &request_id,
                        "",
                        false,
                        &events,
                    )?;
                }
                if reply.text.trim().is_empty() || cost.is_none() {
                    return Err("回复正文或实际用量缺失，待核对".into());
                }
                Ok(reply.text)
            })
        }
    };
    let stopped = finish_seat(root, id, &seat.connection, cost)?;
    if stopped {
        review_event(
            root,
            id,
            slot,
            "interrupted",
            String::new(),
            Some("已请求停止，迟到回执仅供核对".into()),
        )?;
        if let Ok(text) = response {
            review_event(root, id, slot, "reply", text, None)?;
        }
        return Err("已停止余下席位".into());
    }
    let text = match response {
        Ok(text) => text,
        Err(reason) => {
            review_event(
                root,
                id,
                slot,
                "failed",
                String::new(),
                Some(reason.clone()),
            )?;
            emit_updated(app, root);
            return Err(reason);
        }
    };
    review_event(root, id, slot, "reply", text, None)?;
    emit_updated(app, root);
    Ok(())
}
