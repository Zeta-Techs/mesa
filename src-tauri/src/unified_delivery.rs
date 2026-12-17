//! 跨会话消息统一身份与单通道送达状态机（T16a）：
//!
//! - 统一消息身份：`messageId + fromSession + toSession + channel`（`"desk"` | `"project_mail"`）；
//! - 统一送达状态：`"pending_approval"`（待放行/待空闲）| `"delivered"`（已送达）| `"undelivered"`（未送达 + 原因）| `"withdrawn"`（已撤回）；
//! - 唯一通道选择规则（与前端共读 `tests/fixtures/independent-review-cases.json`）：
//!   1. 发送方与接收方同属当前活跃协作桌成员时 → **只走桌内投递（`desk`）**；
//!   2. 否则若双方同属同一项目 → **只走项目内传话（`project_mail`）**；
//!   3. 绝不两条通道各送一次；重复 `messageId` 到达时幂等去重；
//! - 失败不改道：选定通道投递失败时明确标为 `undelivered` 并记录脱敏原因，**绝不自动改走另一条通道重发**。

use crate::desk_broker::review_barrier::{
    current_active_desk_snapshot, enqueue_unified_desk_delivery, withdraw_pending_desk_delivery,
};
use crate::sessions::{self, redact_sensitive_text};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::sync::{LazyLock, Mutex};

const MAX_RECORDS: usize = 256;
const PREVIEW_MAX_CHARS: usize = 240;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChannelSelectionInput {
    pub desk_active: bool,
    #[serde(default)]
    pub desk_member_tab_ids: Vec<String>,
    #[serde(default)]
    pub desk_member_run_ids: Vec<String>,
    #[serde(default)]
    pub sender_tab_id: Option<String>,
    #[serde(default)]
    pub sender_run_id: Option<String>,
    #[serde(default)]
    pub recipient_tab_id: Option<String>,
    #[serde(default)]
    pub recipient_run_id: Option<String>,
    pub same_project: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedMessageRecordDto {
    pub message_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desk_id: Option<String>,
    pub from_session: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_run_id: Option<String>,
    pub from_label: String,
    pub to_session: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_run_id: Option<String>,
    pub to_label: String,
    /// `"desk"` | `"project_mail"`
    pub channel: String,
    /// `"pending_approval"` | `"delivered"` | `"undelivered"` | `"withdrawn"`
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_reason: Option<String>,
    pub text_preview: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedDeliverySendInputDto {
    pub message_id: String,
    #[serde(default)]
    pub project_root: Option<String>,
    #[serde(default)]
    pub from_tab_id: Option<String>,
    #[serde(default)]
    pub from_run_id: Option<String>,
    #[serde(default)]
    pub from_label: Option<String>,
    #[serde(default)]
    pub to_tab_id: Option<String>,
    #[serde(default)]
    pub to_run_id: Option<String>,
    #[serde(default)]
    pub to_label: Option<String>,
    pub text: String,
    #[serde(default)]
    pub same_project: Option<bool>,
    #[serde(default)]
    pub is_initial_review_prompt: bool,
    #[serde(default)]
    pub desk_active_hint: Option<bool>,
    #[serde(default)]
    pub desk_id_hint: Option<String>,
    #[serde(default)]
    pub desk_member_tab_ids_hint: Option<Vec<String>>,
    #[serde(default)]
    pub desk_member_run_ids_hint: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedDeliverySendResultDto {
    pub duplicate_ignored: bool,
    pub record: UnifiedMessageRecordDto,
}

#[derive(Default)]
struct DeliveryLedger {
    order: VecDeque<String>,
    by_id: HashMap<String, UnifiedMessageRecordDto>,
}

impl DeliveryLedger {
    fn upsert(&mut self, rec: UnifiedMessageRecordDto) -> UnifiedMessageRecordDto {
        let id = rec.message_id.clone();
        if !self.by_id.contains_key(&id) {
            self.order.push_back(id.clone());
            while self.order.len() > MAX_RECORDS {
                if let Some(old) = self.order.pop_front() {
                    self.by_id.remove(&old);
                }
            }
        }
        self.by_id.insert(id, rec.clone());
        rec
    }
}

static DELIVERY_LEDGER: LazyLock<Mutex<DeliveryLedger>> =
    LazyLock::new(|| Mutex::new(DeliveryLedger::default()));

fn clean_opt(v: Option<&str>) -> Option<String> {
    v.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

fn clip_preview(text: &str) -> String {
    let clean = redact_sensitive_text(text.trim());
    if clean.chars().count() <= PREVIEW_MAX_CHARS {
        clean
    } else {
        format!(
            "{}…",
            clean.chars().take(PREVIEW_MAX_CHARS).collect::<String>()
        )
    }
}

/// 权威跨会话通道选择器（纯函数，与前端 `selectUnifiedDeliveryChannel` 共读夹具对齐）：
/// - 双方同为活跃协作桌成员 → `Some("desk")`；
/// - 否则双方同属一个项目 → `Some("project_mail")`；
/// - 否则 → `None`（不可跨项目直连）。
pub fn select_delivery_channel(input: &ChannelSelectionInput) -> Option<&'static str> {
    let s_tab = clean_opt(input.sender_tab_id.as_deref());
    let s_run = clean_opt(input.sender_run_id.as_deref());
    let r_tab = clean_opt(input.recipient_tab_id.as_deref());
    let r_run = clean_opt(input.recipient_run_id.as_deref());

    // 禁止向自身发送
    if (s_tab.is_some() && s_tab == r_tab) || (s_run.is_some() && s_run != Some("you".into()) && s_run == r_run) {
        return None;
    }

    if input.desk_active {
        let sender_on_desk = s_tab
            .as_ref()
            .is_some_and(|t| input.desk_member_tab_ids.contains(t))
            || s_run
                .as_ref()
                .is_some_and(|r| input.desk_member_run_ids.contains(r));
        let recipient_on_desk = r_tab
            .as_ref()
            .is_some_and(|t| input.desk_member_tab_ids.contains(t))
            || r_run
                .as_ref()
                .is_some_and(|r| input.desk_member_run_ids.contains(r));
        if sender_on_desk && recipient_on_desk {
            return Some("desk");
        }
    }

    if input.same_project {
        return Some("project_mail");
    }
    None
}

/// 供 `project_mail::take_at` 查询某 `messageId` 是否已通过 `desk` 路由或已处于终态，防止跨通道重复投递。
pub(crate) fn is_message_handled_elsewhere(message_id: &str) -> bool {
    let g = DELIVERY_LEDGER.lock().unwrap_or_else(|e| e.into_inner());
    let Some(rec) = g.by_id.get(message_id.trim()) else {
        return false;
    };
    rec.channel == "desk" || matches!(rec.status.as_str(), "delivered" | "undelivered" | "withdrawn")
}

/// 供 `project_mail` / `desk_broker` 在观测到消息状态流转时登记或更新统一台账。
pub(crate) fn record_or_update_status(
    message_id: &str,
    status: &str,
    failure_reason: Option<&str>,
) -> Option<UnifiedMessageRecordDto> {
    let mut g = DELIVERY_LEDGER.lock().unwrap_or_else(|e| e.into_inner());
    let rec = g.by_id.get_mut(message_id.trim())?;
    rec.status = status.to_string();
    rec.failure_reason = failure_reason
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(redact_sensitive_text);
    rec.updated_at = sessions::now_iso();
    Some(rec.clone())
}

pub fn send_unified_message_with(
    app: Option<&tauri::AppHandle>,
    input: UnifiedDeliverySendInputDto,
) -> Result<UnifiedDeliverySendResultDto, String> {
    let msg_id = input.message_id.trim().to_string();
    if msg_id.is_empty() {
        return Err("跨会话消息 messageId 不能为空".into());
    }
    let trimmed_text = input.text.trim();
    if trimmed_text.is_empty() {
        return Err("跨会话消息正文不能为空".into());
    }
    crate::agent_dispatch::ensure_no_embedded_secrets(&[("跨会话消息正文", trimmed_text)])?;

    // 1. 幂等检查：同一 messageId 再次到达绝不重复投递
    {
        let g = DELIVERY_LEDGER.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = g.by_id.get(&msg_id) {
            return Ok(UnifiedDeliverySendResultDto {
                duplicate_ignored: true,
                record: existing.clone(),
            });
        }
    }

    let desk_snap = current_active_desk_snapshot();
    let desk_active = desk_snap
        .as_ref()
        .is_some_and(|s| s.active)
        || input.desk_active_hint.unwrap_or(false);
    let desk_id = desk_snap
        .as_ref()
        .map(|s| s.desk_id.clone())
        .or_else(|| clean_opt(input.desk_id_hint.as_deref()));
    let mut desk_member_tab_ids: Vec<String> = desk_snap
        .as_ref()
        .map(|s| s.panes.iter().map(|p| p.tab_id.clone()).collect())
        .unwrap_or_default();
    if let Some(ref extra_tabs) = input.desk_member_tab_ids_hint {
        for t in extra_tabs {
            let ct = t.trim();
            if !ct.is_empty() && !desk_member_tab_ids.iter().any(|x| x == ct) {
                desk_member_tab_ids.push(ct.to_string());
            }
        }
    }
    let mut desk_member_run_ids: Vec<String> = desk_snap
        .as_ref()
        .map(|s| {
            s.panes
                .iter()
                .filter_map(|p| clean_opt(p.run_id.as_deref()))
                .collect()
        })
        .unwrap_or_default();
    if let Some(ref extra_runs) = input.desk_member_run_ids_hint {
        for r in extra_runs {
            let cr = r.trim();
            if !cr.is_empty() && !desk_member_run_ids.iter().any(|x| x == cr) {
                desk_member_run_ids.push(cr.to_string());
            }
        }
    }

    let from_tab = clean_opt(input.from_tab_id.as_deref());
    let from_run = clean_opt(input.from_run_id.as_deref());
    let to_tab = clean_opt(input.to_tab_id.as_deref());
    let to_run = clean_opt(input.to_run_id.as_deref());

    let inferred_same_project = match input.same_project {
        Some(v) => v,
        None => {
            if input.project_root.as_deref().map(str::trim).is_some_and(|s| !s.is_empty()) {
                true
            } else if let (Some(fr), Some(tr)) = (from_run.as_deref(), to_run.as_deref()) {
                if fr == crate::project_mail::FROM_YOU {
                    crate::runs::run_get_sync(tr.to_string())
                        .ok()
                        .flatten()
                        .and_then(|r| r.project_root)
                        .is_some()
                } else {
                    let a = crate::runs::run_get_sync(fr.to_string()).ok().flatten();
                    let b = crate::runs::run_get_sync(tr.to_string()).ok().flatten();
                    match (
                        a.and_then(|r| r.project_root),
                        b.and_then(|r| r.project_root),
                    ) {
                        (Some(pa), Some(pb)) => crate::paths::same_path(&pa, &pb),
                        _ => false,
                    }
                }
            } else {
                false
            }
        }
    };

    let from_session = from_run
        .clone()
        .or_else(|| from_tab.clone())
        .unwrap_or_else(|| "you".into());
    let to_session = to_run
        .clone()
        .or_else(|| to_tab.clone())
        .ok_or_else(|| "缺少接收方会话标识（toTabId 或 toRunId）".to_string())?;
    let from_label = redact_sensitive_text(
        input
            .from_label
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&from_session),
    );
    let to_label = redact_sensitive_text(
        input
            .to_label
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&to_session),
    );
    let now = sessions::now_iso();

    let Some(selected_channel) = select_delivery_channel(&ChannelSelectionInput {
        desk_active,
        desk_member_tab_ids,
        desk_member_run_ids,
        sender_tab_id: from_tab.clone(),
        sender_run_id: from_run.clone(),
        recipient_tab_id: to_tab.clone(),
        recipient_run_id: to_run.clone(),
        same_project: inferred_same_project,
    }) else {
        let rec = UnifiedMessageRecordDto {
            message_id: msg_id,
            project_root: clean_opt(input.project_root.as_deref()),
            desk_id,
            from_session,
            from_tab_id: from_tab,
            from_run_id: from_run,
            from_label,
            to_session,
            to_tab_id: to_tab,
            to_run_id: to_run,
            to_label,
            channel: "none".into(),
            status: "undelivered".into(),
            failure_reason: Some("发送方与接收方既不在同一协作桌也不属于同一项目，已拒绝投递".into()),
            text_preview: clip_preview(trimmed_text),
            created_at: now.clone(),
            updated_at: now,
        };
        let stored = DELIVERY_LEDGER
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .upsert(rec);
        return Ok(UnifiedDeliverySendResultDto {
            duplicate_ignored: false,
            record: stored,
        });
    };

    // 2. 先在统一台账占位登记选定通道，绝不跨通道双发或失败改道
    let placeholder = UnifiedMessageRecordDto {
        message_id: msg_id.clone(),
        project_root: clean_opt(input.project_root.as_deref()),
        desk_id: desk_id.clone(),
        from_session: from_session.clone(),
        from_tab_id: from_tab.clone(),
        from_run_id: from_run.clone(),
        from_label: from_label.clone(),
        to_session: to_session.clone(),
        to_tab_id: to_tab.clone(),
        to_run_id: to_run.clone(),
        to_label: to_label.clone(),
        channel: selected_channel.to_string(),
        status: "pending_approval".into(),
        failure_reason: None,
        text_preview: clip_preview(trimmed_text),
        created_at: now.clone(),
        updated_at: now,
    };
    {
        let mut g = DELIVERY_LEDGER.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = g.by_id.get(&msg_id) {
            return Ok(UnifiedDeliverySendResultDto {
                duplicate_ignored: true,
                record: existing.clone(),
            });
        }
        g.upsert(placeholder);
    }

    // 3. 严格只走唯一选定的通道；若失败立即标为 undelivered，绝不回退另一通道
    let dispatch_outcome: Result<&'static str, String> = if selected_channel == "desk" {
        let sender_key = from_tab
            .as_deref()
            .or(from_run.as_deref())
            .unwrap_or(&from_session);
        let target_key = to_tab
            .as_deref()
            .or(to_run.as_deref())
            .unwrap_or(&to_session);
        match enqueue_unified_desk_delivery(
            app,
            &msg_id,
            sender_key,
            target_key,
            trimmed_text,
            input.is_initial_review_prompt,
        ) {
            Ok(st) if st == "pending_approval" => Ok("pending_approval"),
            Ok(_) => Ok("delivered"),
            Err(e) => Err(e),
        }
    } else {
        let Some(ref target_run_id) = to_run else {
            let updated = record_or_update_status(
                &msg_id,
                "undelivered",
                Some("项目内传话缺少接收方 Run 标识，未送达"),
            )
            .unwrap();
            return Ok(UnifiedDeliverySendResultDto {
                duplicate_ignored: false,
                record: updated,
            });
        };
        let sender_run_id = from_run.as_deref().unwrap_or(crate::project_mail::FROM_YOU);
        match crate::project_mail::enqueue_unified_mail_with_id(
            &msg_id,
            sender_run_id,
            target_run_id,
            trimmed_text,
        ) {
            Ok(()) => Ok("pending_approval"),
            Err(e) => Err(e),
        }
    };

    let final_rec = match dispatch_outcome {
        Ok(st) => record_or_update_status(&msg_id, st, None).unwrap(),
        Err(err) => record_or_update_status(&msg_id, "undelivered", Some(&err)).unwrap(),
    };
    Ok(UnifiedDeliverySendResultDto {
        duplicate_ignored: false,
        record: final_rec,
    })
}

pub fn mark_unified_delivery_outcome_at(
    message_id: &str,
    status: &str,
    reason: Option<&str>,
    fallback_meta: Option<UnifiedMessageRecordDto>,
) -> Result<UnifiedMessageRecordDto, String> {
    let clean_id = message_id.trim();
    if clean_id.is_empty() {
        return Err("messageId 不能为空".into());
    }
    if !matches!(
        status,
        "pending_approval" | "delivered" | "undelivered" | "withdrawn"
    ) {
        return Err(format!("不支持的统一送达状态：{status}"));
    }
    if let Some(updated) = record_or_update_status(clean_id, status, reason) {
        return Ok(updated);
    }
    if let Some(mut meta) = fallback_meta {
        let now = sessions::now_iso();
        meta.message_id = clean_id.to_string();
        meta.status = status.to_string();
        meta.failure_reason = reason
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(redact_sensitive_text);
        meta.from_label = redact_sensitive_text(&meta.from_label);
        meta.to_label = redact_sensitive_text(&meta.to_label);
        meta.text_preview = clip_preview(&meta.text_preview);
        if meta.created_at.trim().is_empty() {
            meta.created_at = now.clone();
        }
        meta.updated_at = now;
        let stored = DELIVERY_LEDGER
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .upsert(meta);
        return Ok(stored);
    }
    Err(format!("找不到跨会话消息记录：{clean_id}"))
}

pub fn withdraw_unified_delivery_at(message_id: &str) -> Result<UnifiedMessageRecordDto, String> {
    let clean_id = message_id.trim();
    if clean_id.is_empty() {
        return Err("messageId 不能为空".into());
    }
    let existing = {
        let g = DELIVERY_LEDGER.lock().unwrap_or_else(|e| e.into_inner());
        g.by_id.get(clean_id).cloned()
    };
    if let Some(ref rec) = existing {
        if rec.status == "delivered" {
            return Err("该消息已送达目标会话，无法撤回".into());
        }
        if rec.status == "withdrawn" {
            return Ok(rec.clone());
        }
        if rec.channel == "desk" {
            let _ = withdraw_pending_desk_delivery(clean_id)?;
        } else if rec.channel == "project_mail" {
            let ok = crate::project_mail::withdraw_mail_by_id(clean_id)?;
            if !ok {
                return Err("该留话已送达，无法撤回".into());
            }
        }
        return record_or_update_status(clean_id, "withdrawn", None)
            .ok_or_else(|| "更新撤回状态失败".into());
    }

    // 兼容撤回此前直接经发件箱或工作台创建的项目内留话
    let ok = crate::project_mail::withdraw_mail_by_id(clean_id)?;
    if !ok {
        return Err("该留话已送达，无法撤回".into());
    }
    let now = sessions::now_iso();
    let rec = UnifiedMessageRecordDto {
        message_id: clean_id.to_string(),
        project_root: None,
        desk_id: None,
        from_session: crate::project_mail::FROM_YOU.into(),
        from_tab_id: None,
        from_run_id: None,
        from_label: "工作台".into(),
        to_session: String::new(),
        to_tab_id: None,
        to_run_id: None,
        to_label: String::new(),
        channel: "project_mail".into(),
        status: "withdrawn".into(),
        failure_reason: None,
        text_preview: String::new(),
        created_at: now.clone(),
        updated_at: now,
    };
    Ok(DELIVERY_LEDGER
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .upsert(rec))
}

pub fn list_unified_deliveries_at(
    project_root: Option<&str>,
    desk_id: Option<&str>,
) -> Vec<UnifiedMessageRecordDto> {
    let g = DELIVERY_LEDGER.lock().unwrap_or_else(|e| e.into_inner());
    let proj_q = clean_opt(project_root);
    let desk_q = clean_opt(desk_id);
    let mut out: Vec<UnifiedMessageRecordDto> = g
        .order
        .iter()
        .rev()
        .filter_map(|id| g.by_id.get(id))
        .filter(|rec| {
            let proj_ok = match (&proj_q, &rec.project_root) {
                (Some(q), Some(rp)) => crate::paths::same_path(q, rp),
                (Some(_), None) => desk_q.is_some() && rec.desk_id == desk_q,
                (None, _) => true,
            };
            let desk_ok = match (&desk_q, &rec.desk_id) {
                (Some(q), Some(rd)) => q == rd,
                (Some(_), None) => proj_q.is_some() && proj_ok,
                (None, _) => true,
            };
            proj_ok && desk_ok
        })
        .cloned()
        .collect();
    out.truncate(100);
    out
}

#[tauri::command]
pub async fn unified_delivery_send(
    app: tauri::AppHandle,
    input: UnifiedDeliverySendInputDto,
) -> Result<UnifiedDeliverySendResultDto, String> {
    tauri::async_runtime::spawn_blocking(move || send_unified_message_with(Some(&app), input))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn unified_delivery_mark_outcome(
    message_id: String,
    status: String,
    reason: Option<String>,
    fallback_meta: Option<UnifiedMessageRecordDto>,
) -> Result<UnifiedMessageRecordDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        mark_unified_delivery_outcome_at(&message_id, &status, reason.as_deref(), fallback_meta)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn unified_delivery_withdraw(
    message_id: String,
) -> Result<UnifiedMessageRecordDto, String> {
    tauri::async_runtime::spawn_blocking(move || withdraw_unified_delivery_at(&message_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn unified_delivery_list(
    project_root: Option<String>,
    desk_id: Option<String>,
) -> Result<Vec<UnifiedMessageRecordDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        Ok(list_unified_deliveries_at(
            project_root.as_deref(),
            desk_id.as_deref(),
        ))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
#[path = "unified_delivery_tests.rs"]
mod tests;
