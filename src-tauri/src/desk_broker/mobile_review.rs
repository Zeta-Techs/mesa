//! 手机工作台独立会审查询、预览、受控发起与撤销入口（A04 / R49–R51）。
//!
//! 与桌面主对话共享同一套后端权威逻辑：
//! - 预览与发起均强制绑定已登记项目根、`source = "phone"` 与 `accessScope = "selected_excerpts"`；
//! - 复用 `auto_collab::dispatch::preview_manual_review` / `start_manual_review` 与 `.ccode/local/review-launch.lock`，
//!   保证桌面与手机并发确认同一 `(proposalId, revision)` 仅生成唯一 `operationId` 与首轮两席请求；
//! - 撤销同步作废原提议卡、停止在途席位/自动协作并通知桌面端刷新；
//! - 所有出站文本均经 `redact_sensitive_text` 脱敏，连接清单仅暴露最小可选项（不含密钥或上游凭据）。

use super::auto_collab::{self, dispatch};
use super::review::{list_independent_reviews_at, resolve_project_root};
use super::review_launch_guard::{
    lookup_review_launch_associations_at, ReviewAssociationLookupQueryDto,
    ReviewLaunchApprovalInputDto, ReviewLaunchAssociationDto,
};
use crate::main_chat_actions::{
    dismiss_main_chat_action_card_at, list_main_chat_action_cards_at, MainChatActionCardDto,
};
use crate::profiles::{AccountType, ProfileStore};
use crate::sessions::redact_sensitive_text;
use serde_json::{json, Value};

fn is_pending_review_proposal(card: &MainChatActionCardDto) -> bool {
    card.kind == "collaborate"
        && card.raw_kind != "propose_expert"
        && card.execution_state == "pending"
        && card.validation_status == "valid"
}

fn shape_proposal(card: &MainChatActionCardDto) -> Value {
    let payload = card.payload.as_ref().and_then(Value::as_object);
    let reason = payload
        .and_then(|p| p.get("reason"))
        .and_then(Value::as_str)
        .map(redact_sensitive_text)
        .unwrap_or_default();
    let origin_conversation_id = payload
        .and_then(|p| p.get("originConversationId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(redact_sensitive_text);
    let origin_turn_id = payload
        .and_then(|p| p.get("originTurnId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(redact_sensitive_text);
    let revision = payload
        .and_then(|p| p.get("revision"))
        .and_then(Value::as_u64)
        .map(|n| n.max(1) as u32)
        .unwrap_or(1);

    let materials: Vec<Value> = match payload
        .and_then(|p| p.get("materials"))
        .and_then(Value::as_array)
    {
        Some(arr) if !arr.is_empty() => arr
            .iter()
            .filter_map(|item| {
                let obj = item.as_object()?;
                let path = obj.get("path")?.as_str()?.trim();
                if path.is_empty() {
                    return None;
                }
                let range = obj
                    .get("range")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(redact_sensitive_text);
                let version = obj
                    .get("version")
                    .or_else(|| obj.get("approvedVersion"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .or(card.current_revision.as_deref())
                    .or(card.source_revision.as_deref())
                    .unwrap_or("v1")
                    .to_string();
                let selected = obj.get("selected").and_then(Value::as_bool).unwrap_or(true);
                Some(json!({
                    "path": redact_sensitive_text(path),
                    "range": range,
                    "approvedVersion": version,
                    "selected": selected,
                }))
            })
            .collect(),
        _ => match card.target_ref.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(rel) => vec![json!({
                "path": redact_sensitive_text(rel),
                "range": Value::Null,
                "approvedVersion": card.current_revision.as_deref().or(card.source_revision.as_deref()).unwrap_or("v1"),
                "selected": true,
            })],
            None => Vec::new(),
        },
    };

    let raw_seats = payload.and_then(|p| p.get("seats")).and_then(Value::as_array);
    let seats: Vec<Value> = match raw_seats {
        Some(arr) if arr.len() >= 2 => arr
            .iter()
            .take(2)
            .enumerate()
            .map(|(idx, item)| {
                let obj = item.as_object();
                let default_id = if idx == 0 { "s1" } else { "s2" };
                let default_alias = if idx == 0 { "原文核查席" } else { "论证评审席" };
                let slot_id = obj
                    .and_then(|o| o.get("slotId").or_else(|| o.get("id")))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(default_id);
                let alias = obj
                    .and_then(|o| o.get("alias"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(default_alias);
                let profile_id = obj
                    .and_then(|o| o.get("profileId").or_else(|| o.get("connectionRef")))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                let agent_id = obj
                    .and_then(|o| o.get("agentId"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                let model = obj
                    .and_then(|o| o.get("model"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                json!({
                    "slotId": slot_id,
                    "role": "reviewer",
                    "alias": redact_sensitive_text(alias),
                    "profileId": profile_id,
                    "agentId": agent_id,
                    "model": model,
                })
            })
            .collect(),
        _ => vec![
            json!({
                "slotId": "s1",
                "role": "reviewer",
                "alias": "原文核查席",
                "profileId": "",
                "agentId": "",
                "model": "",
            }),
            json!({
                "slotId": "s2",
                "role": "reviewer",
                "alias": "论证评审席",
                "profileId": "",
                "agentId": "",
                "model": "",
            }),
        ],
    };

    let question = if !card.proposed_changes.trim().is_empty() {
        redact_sensitive_text(card.proposed_changes.trim())
    } else {
        redact_sensitive_text(card.title.trim())
    };

    json!({
        "proposalId": card.card_id,
        "title": redact_sensitive_text(&card.title),
        "question": question,
        "reason": reason,
        "scopeSummary": redact_sensitive_text(&card.scope_summary),
        "originConversationId": origin_conversation_id,
        "originTurnId": origin_turn_id,
        "originVerified": origin_conversation_id.is_some(),
        "revision": revision,
        "materials": materials,
        "seats": seats,
        "createdAt": card.created_at,
    })
}

fn normalize_launch_input(
    project_root: &str,
    body: &Value,
) -> Result<ReviewLaunchApprovalInputDto, String> {
    let raw = body.get("input").unwrap_or(body);
    let mut input: ReviewLaunchApprovalInputDto =
        serde_json::from_value(raw.clone()).map_err(|e| format!("会审请求参数不合法：{e}"))?;
    input.project_root = project_root.to_string();
    input.source = "phone".into();
    input.access_scope = "selected_excerpts".into();
    input.workspace_dir = None;
    input.max_rounds = Some(1);
    input.max_calls = 2;
    if input.origin_conversation_id.trim().is_empty() {
        input.origin_conversation_id = "project-pending".into();
    }
    if input.origin_turn_id.as_deref().map(str::trim).is_some_and(str::is_empty) {
        input.origin_turn_id = None;
    }
    for seat in &mut input.seats {
        seat.role = "reviewer".into();
        seat.permission = "discuss".into();
        seat.tab_id.clear();
        seat.run_id = None;
        seat.can_read_whole_project = false;
        seat.supports_excerpt_isolation = true;
    }
    Ok(input)
}

pub(crate) fn overview_review_summary(project_root: &str) -> Value {
    let pending_proposals = resolve_project_root(project_root)
        .ok()
        .and_then(|root| list_main_chat_action_cards_at(&root).ok())
        .map(|cards| cards.iter().filter(|c| is_pending_review_proposal(c)).count())
        .unwrap_or(0);
    let reviews = list_independent_reviews_at(project_root).unwrap_or_default();
    let active_reviews = reviews.iter().filter(|r| r.stage != "completed").count();
    json!({
        "pendingProposals": pending_proposals,
        "activeReviews": active_reviews,
        "totalReviews": reviews.len(),
    })
}

pub(crate) fn list_mobile_reviews(project_root: &str) -> Result<Value, String> {
    let root = resolve_project_root(project_root)?;
    let proposals: Vec<Value> = list_main_chat_action_cards_at(&root)?
        .iter()
        .filter(|c| is_pending_review_proposal(c))
        .map(shape_proposal)
        .collect();

    let associations: Vec<ReviewLaunchAssociationDto> =
        lookup_review_launch_associations_at(ReviewAssociationLookupQueryDto {
            project_root: project_root.to_string(),
            ..Default::default()
        })
        .unwrap_or_default();

    let reviews: Vec<Value> = list_independent_reviews_at(project_root)?
        .into_iter()
        .take(12)
        .map(|rec| {
            let assoc = associations
                .iter()
                .find(|a| a.review_id == rec.review_id)
                .cloned();
            let mut val = serde_json::to_value(&rec).unwrap_or_else(|_| json!({}));
            if let Some(obj) = val.as_object_mut() {
                if let Some(a) = assoc {
                    obj.insert("operationId".into(), json!(a.operation_id));
                    obj.insert("proposalId".into(), json!(a.proposal_id));
                    obj.insert("source".into(), json!(a.source));
                    obj.insert("approvedMaterials".into(), json!(a.approved_materials));
                }
            }
            val
        })
        .collect();

    let mut auto_collab = auto_collab::state_for_display(&root)?;
    for entry in &mut auto_collab.activities {
        if let Some(msg) = entry.message.as_deref() {
            entry.message = Some(redact_sensitive_text(msg));
        }
    }

    let hidden: std::collections::HashSet<String> = crate::settings::read_current()
        .hidden_profiles
        .unwrap_or_default()
        .into_iter()
        .collect();
    let is_chat_model = |m: &str| {
        let low = m.trim().to_ascii_lowercase();
        !low.is_empty()
            && ![
                "dall-e", "gpt-image", "imagen", "flux", "midjourney", "sdxl", "stable-diffusion",
                "seedream", "kolors", "wanx", "cogview", "recraft", "ideogram", "nano-banana",
                "embed", "rerank", "whisper", "tts", "transcribe", "speech", "audio-preview",
                "sora", "veo", "kling", "moderation",
            ]
            .iter()
            .any(|kw| low.contains(kw))
    };
    let profiles: Vec<Value> = ProfileStore::new()?
        .list()?
        .into_iter()
        .filter(|p| !p.slot_missing && !hidden.contains(&p.id))
        .filter_map(|p| {
            let models: Vec<String> = p
                .models
                .into_iter()
                .filter(|m| is_chat_model(m))
                .collect();
            if models.is_empty() {
                return None;
            }
            let account_type = match p.account_type {
                AccountType::Official => "official",
                AccountType::Api => "api",
            };
            Some(json!({
                "id": p.id,
                "name": redact_sensitive_text(&p.name),
                "agent": p.agent,
                "accountType": account_type,
                "models": models,
            }))
        })
        .collect();

    Ok(json!({
        "proposals": proposals,
        "reviews": reviews,
        "autoCollab": auto_collab,
        "profiles": profiles,
    }))
}

pub(crate) fn preview_mobile_review(project_root: &str, body: &Value) -> Result<Value, String> {
    let input = normalize_launch_input(project_root, body)?;
    let preview = dispatch::preview_manual_review(input)?;
    Ok(json!({ "ok": true, "preview": preview }))
}

pub(crate) fn launch_mobile_review(
    app: Option<&tauri::AppHandle>,
    project_root: &str,
    body: &Value,
) -> Result<Value, String> {
    let expected_digest = body
        .get("expectedApprovalDigest")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("缺少预览确认摘要，请先核对预览")?;
    let input = normalize_launch_input(project_root, body)?;
    let outcome = dispatch::start_manual_review(app, input, expected_digest)?;
    Ok(json!({
        "ok": !outcome.blocked,
        "outcome": outcome,
    }))
}

pub(crate) fn revoke_mobile_review(
    app: Option<&tauri::AppHandle>,
    project_root: &str,
    body: &Value,
) -> Result<Value, String> {
    let root = resolve_project_root(project_root)?;
    let mut proposal_id = body
        .get("proposalId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let mut review_id = body
        .get("reviewId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let activity_id = body
        .get("activityId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let revoke_authorization = body
        .get("revokeAuthorization")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    if proposal_id.is_none()
        && review_id.is_none()
        && activity_id.is_none()
        && !revoke_authorization
    {
        return Err("缺少要撤销的会审或授权标识".into());
    }

    if proposal_id.is_none() || review_id.is_none() {
        if let Ok(assocs) = lookup_review_launch_associations_at(ReviewAssociationLookupQueryDto {
            project_root: project_root.to_string(),
            review_id: review_id.clone(),
            proposal_id: proposal_id.clone(),
            ..Default::default()
        }) {
            if let Some(first) = assocs.first() {
                if proposal_id.is_none() && !first.proposal_id.trim().is_empty() {
                    proposal_id = Some(first.proposal_id.clone());
                }
                if review_id.is_none() && !first.review_id.trim().is_empty() {
                    review_id = Some(first.review_id.clone());
                }
            }
        }
    }

    if let Some(ref pid) = proposal_id {
        dismiss_main_chat_action_card_at(&root, pid, Some("手机工作台已撤销独立会审"))?;
    }
    if let Some(ref rid) = review_id {
        for idx in 0..2 {
            let _ = crate::process::cancel_capture(&format!("manual-review-{rid}-{idx}"));
        }
    }

    let auto_collab = if activity_id.is_some() || revoke_authorization {
        auto_collab::revoke_or_stop_at(app, &root, activity_id.as_deref(), revoke_authorization)?
    } else {
        auto_collab::emit_updated_opt(app, &root);
        auto_collab::state_for_display(&root)?
    };

    Ok(json!({
        "ok": true,
        "message": "已撤销独立会审并停止后续席位",
        "proposalId": proposal_id,
        "reviewId": review_id,
        "autoCollab": auto_collab,
    }))
}
