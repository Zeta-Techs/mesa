use chrono::DateTime;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
pub const MODE_MANUAL: &str = "manual";
pub const MODE_SUGGEST: &str = "suggest";
pub const MODE_BOUNDED_AUTO: &str = "bounded_auto";
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AutoCollabConnectionDto {
    pub seat_id: String,
    pub profile_id: String,
    pub agent_id: String,
    pub model: String,
    #[serde(default)]
    pub official: bool,
    #[serde(default)]
    pub quoted_usd_per_call: Option<f64>,
    #[serde(default)]
    pub pricing_source: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AutoCollabAuthorizationDto {
    pub authorization_id: String,
    pub selected_seats: Vec<String>,
    pub connections: Vec<AutoCollabConnectionDto>,
    pub readable_materials: Vec<String>,
    pub max_calls: u32,
    pub max_rounds: u32,
    pub budget_usd: Option<f64>,
    pub expires_at: String,
    pub allowed_purpose: String,
    pub source: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AutoCollabDispatchInputDto {
    pub mode: String,
    #[serde(default)]
    pub authorization: Option<AutoCollabAuthorizationDto>,
    #[serde(default)]
    pub requested_seats: Vec<String>,
    #[serde(default)]
    pub requested_materials: Vec<String>,
    #[serde(default)]
    pub requested_profile_ids: Vec<String>,
    pub requested_calls: u32,
    pub requested_round: u32,
    #[serde(default)]
    pub used_calls: u32,
    #[serde(default)]
    pub spent_usd: f64,
    pub purpose: String,
    pub now: String,
    #[serde(default)]
    pub revoked: bool,
    #[serde(default)]
    pub stop_requested: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AutoCollabDispatchDecisionDto {
    pub mode: String,
    pub allowed: bool,
    pub paused: bool,
    pub code: String,
    pub message: String,
    #[serde(default)]
    pub authorization_source: Option<String>,
    pub remaining_calls: u32,
    pub remaining_rounds: u32,
    pub extra_expert_calls: u32,
    pub formal_writes: u32,
    #[serde(default)]
    pub unknown_cost_connections: Vec<String>,
    #[serde(default)]
    pub activity: Vec<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AutoCollabActivityDto {
    pub activity_id: String,
    pub authorization_id: String,
    pub source: String,
    pub state: String,
    pub dispatched_calls: u32,
    pub requested_calls: u32,
    pub stop_requested: bool,
    pub revoked: bool,
}
fn paused(
    input: &AutoCollabDispatchInputDto,
    code: &str,
    message: impl Into<String>,
    authorization_source: Option<String>,
    remaining_calls: u32,
    remaining_rounds: u32,
    unknown_cost_connections: Vec<String>,
) -> AutoCollabDispatchDecisionDto {
    AutoCollabDispatchDecisionDto {
        mode: input.mode.trim().to_string(),
        allowed: false,
        paused: true,
        code: code.to_string(),
        message: message.into(),
        authorization_source,
        remaining_calls,
        remaining_rounds,
        extra_expert_calls: input.used_calls,
        formal_writes: 0,
        unknown_cost_connections,
        activity: Vec::new(),
    }
}
fn complete(
    input: &AutoCollabDispatchInputDto,
    auth: &AutoCollabAuthorizationDto,
    remaining_calls: u32,
    remaining_rounds: u32,
) -> AutoCollabDispatchDecisionDto {
    AutoCollabDispatchDecisionDto {
        mode: MODE_BOUNDED_AUTO.to_string(),
        allowed: true,
        paused: false,
        code: "bounded_auto_allowed".into(),
        message: format!(
            "已按授权单 {} 派发 {} 次调用，授权来源：{}，剩余 {} 次调用 / {} 轮",
            auth.authorization_id.trim(),
            input.requested_calls,
            auth.source.trim(),
            remaining_calls,
            remaining_rounds
        ),
        authorization_source: Some(auth.source.trim().to_string()),
        remaining_calls,
        remaining_rounds,
        extra_expert_calls: input.requested_calls,
        formal_writes: 0,
        unknown_cost_connections: Vec::new(),
        activity: vec![format!(
            "授权 {} · {} · {} 次调用",
            auth.authorization_id.trim(),
            auth.source.trim(),
            input.requested_calls
        )],
    }
}
fn non_empty_unique(values: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    values
        .iter()
        .map(|v| v.trim())
        .filter(|v| !v.is_empty())
        .filter(|v| seen.insert((*v).to_string()))
        .map(ToOwned::to_owned)
        .collect()
}
fn invalid_budget(value: Option<f64>, all_official: bool) -> bool {
    !matches!(value, Some(v) if v.is_finite() && (if all_official { v >= 0.0 } else { v > 0.0 }))
}
pub fn evaluate_auto_collab_dispatch(
    input: AutoCollabDispatchInputDto,
) -> AutoCollabDispatchDecisionDto {
    let mode = input.mode.trim();
    if mode == MODE_MANUAL {
        return paused(
            &input,
            "manual_requires_user",
            "当前项目处于手动模式，不主动派发，请由你手动发起",
            None,
            0,
            0,
            Vec::new(),
        );
    }
    if mode == MODE_SUGGEST {
        return paused(
            &input,
            "suggestion_requires_confirmation",
            "当前项目处于建议模式，已回到可编辑建议预览，等待你确认",
            None,
            0,
            0,
            Vec::new(),
        );
    }
    if mode != MODE_BOUNDED_AUTO {
        return paused(
            &input,
            "unknown_collaboration_mode",
            "未知协作模式，已暂停自动派发",
            None,
            0,
            0,
            Vec::new(),
        );
    }
    let Some(auth) = input.authorization.as_ref() else {
        return paused(
            &input,
            "authorization_incomplete",
            "受限自动缺少完整七要素授权单，已退回建议确认",
            None,
            0,
            0,
            Vec::new(),
        );
    };
    let source = auth.source.trim().to_string();
    let auth_id = auth.authorization_id.trim().to_string();
    let seats = non_empty_unique(&auth.selected_seats);
    let requested_seats = non_empty_unique(&input.requested_seats);
    let requested_materials = non_empty_unique(&input.requested_materials);
    let allowed_materials: HashSet<String> = non_empty_unique(&auth.readable_materials)
        .into_iter()
        .collect();
    let connections: Vec<&AutoCollabConnectionDto> = auth
        .connections
        .iter()
        .filter(|c| seats.iter().any(|seat| seat == c.seat_id.trim()))
        .collect();
    let dispatch_connections: Vec<&AutoCollabConnectionDto> = requested_seats
        .iter()
        .filter_map(|seat| connections.iter().find(|c| c.seat_id.trim() == seat).copied())
        .collect();
    let all_official = !connections.is_empty() && connections.iter().all(|c| c.official);
    let connection_profiles: HashSet<String> = connections
        .iter()
        .map(|c| c.profile_id.trim().to_string())
        .filter(|p| !p.is_empty())
        .collect();
    let requested_profiles: HashSet<String> = non_empty_unique(&input.requested_profile_ids)
        .into_iter()
        .collect();
    if auth_id.is_empty()
        || seats.is_empty()
        || connections.len() != seats.len()
        || connections.iter().any(|c| {
            c.seat_id.trim().is_empty()
                || c.profile_id.trim().is_empty()
                || c.agent_id.trim().is_empty()
                || c.model.trim().is_empty()
        })
        || allowed_materials.is_empty()
        || auth.max_calls == 0
        || auth.max_rounds == 0
        || invalid_budget(auth.budget_usd, all_official)
        || auth.allowed_purpose.trim().is_empty()
        || auth.source.trim().is_empty()
    {
        return paused(
            &input,
            "authorization_incomplete",
            "受限自动授权未完整绑定对象、固定连接、材料范围、次数、预算、到期时间或用途，已退回建议确认",
            Some(source),
            auth.max_calls.saturating_sub(input.used_calls),
            auth.max_rounds.saturating_sub(input.requested_round.saturating_sub(1)),
            Vec::new(),
        );
    }
    let now = DateTime::parse_from_rfc3339(input.now.trim());
    let expires = DateTime::parse_from_rfc3339(auth.expires_at.trim());
    let (Ok(now), Ok(expires)) = (now, expires) else {
        return paused(
            &input,
            "authorization_expired",
            "授权到期时间无法核验，已暂停自动派发",
            Some(source),
            auth.max_calls.saturating_sub(input.used_calls),
            auth.max_rounds,
            Vec::new(),
        );
    };
    if expires <= now {
        return paused(
            &input,
            "authorization_expired",
            "授权已到期，已暂停自动派发并退回建议确认",
            Some(source),
            auth.max_calls.saturating_sub(input.used_calls),
            auth.max_rounds,
            Vec::new(),
        );
    }
    if input.revoked {
        return paused(
            &input,
            "authorization_revoked",
            "授权已撤销，已停止尚未发出的派发",
            Some(source),
            auth.max_calls.saturating_sub(input.used_calls),
            auth.max_rounds,
            Vec::new(),
        );
    }
    if input.stop_requested {
        return paused(
            &input,
            "dispatch_stop_requested",
            "已请求停止在途派发，未发出的席位不会再启动",
            Some(source),
            auth.max_calls.saturating_sub(input.used_calls),
            auth.max_rounds,
            Vec::new(),
        );
    }
    if input.purpose.trim().is_empty() || input.purpose.trim() != auth.allowed_purpose.trim() {
        return paused(
            &input,
            "purpose_changed",
            "允许用途发生变化，旧授权不再适用，已退回建议确认",
            Some(source),
            auth.max_calls.saturating_sub(input.used_calls),
            auth.max_rounds,
            Vec::new(),
        );
    }
    if requested_seats.is_empty() || requested_seats.iter().any(|s| !seats.contains(s)) {
        return paused(
            &input,
            "seat_scope_expanded",
            "请求席位超出授权对象范围，已暂停自动派发",
            Some(source),
            auth.max_calls.saturating_sub(input.used_calls),
            auth.max_rounds,
            Vec::new(),
        );
    }
    if requested_profiles != connection_profiles {
        return paused(
            &input,
            "connection_changed",
            "请求连接与授权固定 profileId 不一致，已暂停且不自动换连接",
            Some(source),
            auth.max_calls.saturating_sub(input.used_calls),
            auth.max_rounds,
            Vec::new(),
        );
    }
    if requested_materials.is_empty() || requested_materials.iter().any(|m| !allowed_materials.contains(m)) {
        return paused(
            &input,
            "material_scope_expanded",
            "请求材料范围超出授权目录，已暂停自动派发",
            Some(source),
            auth.max_calls.saturating_sub(input.used_calls),
            auth.max_rounds,
            Vec::new(),
        );
    }
    let remaining_calls = auth.max_calls.saturating_sub(input.used_calls);
    let remaining_rounds = auth.max_rounds.saturating_sub(input.requested_round.saturating_sub(1));
    if input.requested_round == 0 || input.requested_round > auth.max_rounds {
        return paused(
            &input,
            "round_limit_exceeded",
            "请求轮次超出授权上限，已暂停并退回建议确认",
            Some(source),
            remaining_calls,
            remaining_rounds,
            Vec::new(),
        );
    }
    if input.requested_calls == 0 || input.requested_calls > remaining_calls {
        return paused(
            &input,
            "call_limit_exceeded",
            "请求调用次数超出剩余额度，已暂停并退回建议确认",
            Some(source),
            remaining_calls,
            remaining_rounds,
            Vec::new(),
        );
    }
    let mut unknown = Vec::new();
    if !dispatch_connections.is_empty() {
        for index in 0..input.requested_calls as usize {
            let connection = dispatch_connections[index % dispatch_connections.len()];
            if !connection.official && connection.quoted_usd_per_call.is_none() {
                let label = format!("{}（{}）", connection.profile_id.trim(), connection.model.trim());
                if !unknown.contains(&label) {
                    unknown.push(label);
                }
            }
        }
    }
    if !unknown.is_empty() {
        return paused(
            &input,
            "unknown_cost",
            format!("存在未报价按量连接：{}，有花费硬上限时整组不自动启动", unknown.join("、")),
            Some(source),
            remaining_calls,
            remaining_rounds,
            unknown,
        );
    }
    let estimated_cost: f64 = if dispatch_connections.is_empty() {
        0.0
    } else {
        (0..input.requested_calls as usize)
            .map(|index| {
                let connection = dispatch_connections[index % dispatch_connections.len()];
                if connection.official {
                    0.0
                } else {
                    connection.quoted_usd_per_call.unwrap_or(0.0)
                }
            })
            .sum()
    };
    if !input.spent_usd.is_finite()
        || input.spent_usd < 0.0
        || input.spent_usd + estimated_cost > auth.budget_usd.unwrap_or(0.0) + 1e-9
    {
        return paused(
            &input,
            "budget_exceeded",
            "预计花费将超过授权硬上限，已暂停且不重试计费请求",
            Some(source),
            remaining_calls,
            remaining_rounds,
            Vec::new(),
        );
    }
    complete(&input, auth, remaining_calls - input.requested_calls, remaining_rounds)
}
pub fn revoke_auto_collab_activity(entries: &mut [AutoCollabActivityDto], activity_id: &str) -> bool {
    let Some(entry) = entries.iter_mut().find(|e| e.activity_id == activity_id) else {
        return false;
    };
    entry.revoked = true;
    entry.stop_requested = true;
    entry.state = "revoked".into();
    true
}
#[cfg(test)]
mod tests {
    use super::*;
    fn conn(seat: &str, profile: &str, agent: &str, model: &str, official: bool, price: Option<f64>) -> AutoCollabConnectionDto {
        AutoCollabConnectionDto { seat_id: seat.into(), profile_id: profile.into(), agent_id: agent.into(), model: model.into(), official, quoted_usd_per_call: price, pricing_source: None }
    }
    fn input(unknown: bool) -> AutoCollabDispatchInputDto {
        AutoCollabDispatchInputDto { mode: MODE_BOUNDED_AUTO.into(), authorization: Some(AutoCollabAuthorizationDto {
            authorization_id: "auth-r53".into(), selected_seats: vec!["seat-a".into(), "seat-b".into()],
            connections: vec![conn("seat-a", "profile-a", "claude-code", "claude-sonnet", false, Some(0.1)), conn("seat-b", "profile-b", "codex", "gpt", false, if unknown { None } else { Some(0.1) })],
            readable_materials: vec!["A.md".into(), "B.md".into()], max_calls: 2, max_rounds: 1, budget_usd: Some(1.0),
            expires_at: "2027-01-01T00:00:00Z".into(), allowed_purpose: "核查核心结论".into(), source: "主对话建议卡".into(),
        }), requested_seats: vec!["seat-a".into(), "seat-b".into()], requested_materials: vec!["A.md".into(), "B.md".into()],
        requested_profile_ids: vec!["profile-a".into(), "profile-b".into()], requested_calls: 2, requested_round: 1,
        used_calls: 0, spent_usd: 0.0, purpose: "核查核心结论".into(), now: "2026-12-17T00:00:00Z".into(), revoked: false, stop_requested: false }
    }
    #[test]
    fn i18_i20_modes_price_and_revoke() {
        let first = evaluate_auto_collab_dispatch(input(false));
        assert!(first.allowed && first.extra_expert_calls == 2 && first.formal_writes == 0);
        let mut next = input(false);
        next.requested_round = 2;
        next.used_calls = 2;
        let paused = evaluate_auto_collab_dispatch(next);
        assert!(paused.paused && paused.code == "round_limit_exceeded" && paused.formal_writes == 0);
        let result = evaluate_auto_collab_dispatch(input(true));
        assert!(result.paused && result.code == "unknown_cost" && result.extra_expert_calls == 0);
        let mut next = input(false);
        next.used_calls = 1;
        next.requested_calls = 2;
        next.revoked = true;
        let result = evaluate_auto_collab_dispatch(next);
        assert!(result.paused && result.code == "authorization_revoked" && result.extra_expert_calls == 1 && result.formal_writes == 0);
        let mut entries = vec![AutoCollabActivityDto {
            activity_id: "activity-1".into(),
            authorization_id: "auth-r53".into(),
            source: "主对话建议卡".into(),
            state: "running".into(),
            dispatched_calls: 1,
            requested_calls: 2,
            stop_requested: false,
            revoked: false,
        }];
        assert!(revoke_auto_collab_activity(&mut entries, "activity-1"));
        assert_eq!((entries[0].dispatched_calls, entries[0].stop_requested, entries[0].state.as_str()), (1, true, "revoked"));
    }

    #[test]
    fn cost_uses_each_dispatched_seat_and_official_zero_budget_is_valid() {
        let mut mixed = input(false);
        mixed.authorization.as_mut().unwrap().connections[1].quoted_usd_per_call = Some(0.4);
        mixed.authorization.as_mut().unwrap().budget_usd = Some(0.5);
        assert!(evaluate_auto_collab_dispatch(mixed.clone()).allowed);
        mixed.authorization.as_mut().unwrap().budget_usd = Some(0.49);
        assert_eq!(evaluate_auto_collab_dispatch(mixed).code, "budget_exceeded");

        let mut official = input(false);
        let auth = official.authorization.as_mut().unwrap();
        auth.budget_usd = Some(0.0);
        for connection in &mut auth.connections {
            connection.official = true;
            connection.quoted_usd_per_call = None;
        }
        let decision = evaluate_auto_collab_dispatch(official);
        assert!(decision.allowed);
        assert_eq!(decision.formal_writes, 0);
    }
}
