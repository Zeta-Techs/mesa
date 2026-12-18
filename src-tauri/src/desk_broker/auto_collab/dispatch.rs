use super::*;
use crate::desk_broker::review_launch_guard::{
    blocked_outcome, claim_and_prepare_review_launch_at, ReviewBudgetBoundaryDto,
};
use crate::desk_broker::review_reconcile::{
    record_attempt_gated_review_event_at, AttemptGatedReviewEventInputDto,
};
use std::path::PathBuf;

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
    let prepared = prepare_review(&root, &input)?;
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
            budget_enabled: budget >= 0.01,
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
        for file in versions {
            read_material(root, file)?;
        }
        let profiles = ProfileStore::new()?.list()?;
        let profile = profiles
            .iter()
            .find(|p| {
                p.id == seat.connection.profile_id
                    && p.models.iter().any(|model| model == &seat.connection.model)
            })
            .ok_or("固定连接已不可用")?;
        if binding_sha256(profile)? != seat.connection.binding_sha256
            || (!seat.connection.official
                && crate::usage::bounded_text_request_cost_usd(
                    &seat.connection.model,
                    seat.prompt.len(),
                    MAX_OUTPUT_TOKENS,
                ) != seat.connection.quoted_usd_per_call)
        {
            return Err("连接、权限或报价已变，未发出请求".into());
        }
        Ok(())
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
        Err(reason) if seat.connection.official => {
            review_event(
                root,
                id,
                slot,
                "failed",
                String::new(),
                Some(reason.clone()),
            )?;
            return Err(reason);
        }
        Err(reason) => return Err(reason),
    };
    review_event(root, id, slot, "reply", text, None)?;
    emit_updated(app, root);
    Ok(())
}
