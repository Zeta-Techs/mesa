//! 受控限流恢复票据与明示热接棒（M2a-3，过红队 R11）。
//!
//! 与 `scheduler.rs` 定时雷达补跑语义完全隔离：
//! - 限流恢复票据严格禁止在 `missed_closed`（应用关闭）与 `missed_asleep`（电脑睡眠）后自动补跑；
//! - 恢复前必须核对 `{run_id, generation}` 仍处于未完成且未被人工重跑/改派、且余量可确认就绪，
//!   任何一项核不清一律降级为人工确认卡，绝不静默重复执行；
//! - 票据领取走进程锁 + 原子 CAS，并发竞争下仅允许唯一胜出者。

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const TICKETS_FILE: &str = "recovery-tickets.json";

static STORE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn store_lock() -> &'static Mutex<()> {
    STORE_LOCK.get_or_init(|| Mutex::new(()))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryTicketDto {
    pub ticket_id: String,
    pub run_id: String,
    pub generation: u64,
    pub project_root: String,
    pub agent_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
    /// 预计额度恢复时刻（Unix 毫秒时间戳）
    pub resume_at_ms: i64,
    /// 可选关联交接单路径（如 `.ccode/handoffs/.../order.md`）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff_order_path: Option<String>,
    /// `"pending" | "claimed" | "draft_prepared" | "resumed" | "downgraded_manual" | "invalidated" | "dismissed"`
    pub status: String,
    /// 热接棒交接草稿已准备好的目标 Agent（尚未确认发出接手前保持 `draft_prepared`，取消草稿可继续）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prepared_handoff_agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prepared_handoff_at: Option<String>,
    #[serde(default)]
    pub reason: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WakeContext {
    OnTime,
    MissedClosed,
    MissedAsleep,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunLiveness {
    StillInterrupted,
    CompletedOrManuallyRerun,
    GenerationMoved,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuotaReadiness {
    Ready,
    Exhausted,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TicketEvaluation {
    AllowClaim,
    DowngradeManual(String),
    Invalidate(String),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HotHandoffPacketDto {
    pub from_ticket_id: String,
    pub from_agent: String,
    pub to_agent: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_profile_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff_order_path: Option<String>,
    pub prompt: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolveTicketResultDto {
    pub ticket: RecoveryTicketDto,
    pub claimed_by_caller: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hot_handoff: Option<HotHandoffPacketDto>,
}

/// R11 核心判定：到期恢复票据必须同时满足准点唤醒、任务仍未完结/未换代、余量确认就绪，
/// 否则绝不自动执行（睡眠/关机错过或余量不明降级为人工卡；人工已完成/重跑立即作废）。
pub fn evaluate_due_ticket(
    ticket: &RecoveryTicketDto,
    wake: WakeContext,
    liveness: RunLiveness,
    quota: QuotaReadiness,
) -> TicketEvaluation {
    if ticket.status != "pending" {
        return TicketEvaluation::Invalidate("票据已处理或失效，不再重复恢复".into());
    }
    match liveness {
        RunLiveness::CompletedOrManuallyRerun => {
            return TicketEvaluation::Invalidate("原任务已由你完成或手动重跑，恢复票据已自动作废".into());
        }
        RunLiveness::GenerationMoved => {
            return TicketEvaluation::Invalidate("原任务已进入新代次或改派，旧恢复票据已作废".into());
        }
        RunLiveness::StillInterrupted => {}
    }
    match wake {
        WakeContext::MissedClosed => {
            return TicketEvaluation::DowngradeManual(
                "限流闹钟在应用关闭期间到期（missed_closed），禁止自动补跑，已转为人工确认卡".into(),
            );
        }
        WakeContext::MissedAsleep => {
            return TicketEvaluation::DowngradeManual(
                "限流闹钟在电脑睡眠期间到期（missed_asleep），禁止自动补跑，已转为人工确认卡".into(),
            );
        }
        WakeContext::OnTime => {}
    }
    match quota {
        QuotaReadiness::Ready => TicketEvaluation::AllowClaim,
        QuotaReadiness::Exhausted => TicketEvaluation::DowngradeManual(
            "目标连接当前仍处于限流状态，已转为人工确认卡（可延期或热接棒备选 Agent）".into(),
        ),
        QuotaReadiness::Unknown => TicketEvaluation::DowngradeManual(
            "目标连接余量暂无法确认，不猜测自动续跑，已转为人工确认卡".into(),
        ),
    }
}

pub fn build_hot_handoff_packet(
    ticket: &RecoveryTicketDto,
    to_agent: &str,
    to_profile_id: Option<String>,
) -> HotHandoffPacketDto {
    let order_hint = ticket
        .handoff_order_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|p| format!("先完整阅读交接单 `{p}`，"))
        .unwrap_or_default();
    let prompt = format!(
        "【明示热接棒】原执行体 {}（Run {} / 代次 {}）因限流暂停，现由你（{}）带着既有落盘产物接力推进。{}先核对当前磁盘已有进度再继续未完成部分，禁止重复已完成的阶段。",
        ticket.agent_id, ticket.run_id, ticket.generation, to_agent, order_hint
    );
    HotHandoffPacketDto {
        from_ticket_id: ticket.ticket_id.clone(),
        from_agent: ticket.agent_id.clone(),
        to_agent: to_agent.to_string(),
        to_profile_id,
        handoff_order_path: ticket.handoff_order_path.clone(),
        prompt,
    }
}

fn default_store_base() -> Result<PathBuf, String> {
    crate::storage::config_root().ok_or_else(|| "找不到 Mesa 配置目录".into())
}

fn tickets_path(base: &Path) -> PathBuf {
    base.join(TICKETS_FILE)
}

fn load_tickets_unlocked(base: &Path) -> Result<Vec<RecoveryTicketDto>, String> {
    let p = tickets_path(base);
    match fs::read_to_string(p) {
        Ok(text) => serde_json::from_str(&text).map_err(|e| format!("解析恢复票据失败：{e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("读取恢复票据失败：{e}")),
    }
}

fn save_tickets_unlocked(base: &Path, list: &[RecoveryTicketDto]) -> Result<(), String> {
    fs::create_dir_all(base).map_err(|e| format!("创建恢复票据目录失败：{e}"))?;
    let bytes = serde_json::to_vec_pretty(list).map_err(|e| e.to_string())?;
    crate::storage::atomic_write(&tickets_path(base), &bytes, true)
}

pub(crate) fn schedule_ticket_in(
    base: &Path,
    run_id: &str,
    generation: u64,
    project_root: &str,
    agent_id: &str,
    profile_id: Option<String>,
    resume_at_ms: i64,
    handoff_order_path: Option<String>,
    reason: &str,
) -> Result<RecoveryTicketDto, String> {
    let _g = store_lock().lock().map_err(|_| "恢复票据进程锁异常")?;
    let _file = crate::storage::config_lock("recovery-tickets")?;
    let mut list = load_tickets_unlocked(base)?;
    let now = crate::sessions::now_iso();
    // 同 {run_id, generation} 的旧 pending 票据直接刷新，防止重复建票
    if let Some(existing) = list
        .iter_mut()
        .find(|t| t.run_id == run_id && t.generation == generation && t.status == "pending")
    {
        existing.resume_at_ms = resume_at_ms;
        existing.handoff_order_path = handoff_order_path;
        existing.reason = reason.to_string();
        existing.updated_at = now;
        let out = existing.clone();
        save_tickets_unlocked(base, &list)?;
        return Ok(out);
    }
    let ticket = RecoveryTicketDto {
        ticket_id: format!("rt-{}", &uuid::Uuid::new_v4().to_string()[..12]),
        run_id: run_id.to_string(),
        generation,
        project_root: project_root.to_string(),
        agent_id: agent_id.to_string(),
        profile_id,
        resume_at_ms,
        handoff_order_path,
        status: "pending".into(),
        prepared_handoff_agent: None,
        prepared_handoff_at: None,
        reason: reason.to_string(),
        created_at: now.clone(),
        updated_at: now,
    };
    list.push(ticket.clone());
    if list.len() > 200 {
        let drop_n = list.len() - 200;
        list.drain(0..drop_n);
    }
    save_tickets_unlocked(base, &list)?;
    Ok(ticket)
}

/// 原子领取票据：仅当 `status == "pending"` 且 R11 评估允许时才完结为 `"resumed"`，并发下严格单胜出者。
pub(crate) fn claim_ticket_atomic_in(
    base: &Path,
    ticket_id: &str,
    wake: WakeContext,
    liveness: RunLiveness,
    quota: QuotaReadiness,
) -> Result<(RecoveryTicketDto, bool), String> {
    let _g = store_lock().lock().map_err(|_| "恢复票据进程锁异常")?;
    let _file = crate::storage::config_lock("recovery-tickets")?;
    let mut list = load_tickets_unlocked(base)?;
    let idx = list
        .iter()
        .position(|t| t.ticket_id == ticket_id)
        .ok_or_else(|| format!("找不到恢复票据：{ticket_id}"))?;
    if list[idx].status == "pending" && list[idx].resume_at_ms > chrono::Utc::now().timestamp_millis() {
        return Err("恢复票据尚未到预约时间".into());
    }
    let eval = evaluate_due_ticket(&list[idx], wake, liveness, quota);
    let now = crate::sessions::now_iso();
    let claimed = match eval {
        TicketEvaluation::AllowClaim => {
            list[idx].status = "resumed".into();
            list[idx].updated_at = now;
            true
        }
        TicketEvaluation::DowngradeManual(why) => {
            list[idx].status = "downgraded_manual".into();
            list[idx].reason = why;
            list[idx].updated_at = now;
            false
        }
        TicketEvaluation::Invalidate(why) => {
            if list[idx].status == "pending" {
                list[idx].status = "invalidated".into();
                list[idx].reason = why;
                list[idx].updated_at = now;
            }
            false
        }
    };
    let out = list[idx].clone();
    save_tickets_unlocked(base, &list)?;
    Ok((out, claimed))
}

#[tauri::command]
pub async fn recovery_ticket_schedule(
    run_id: String,
    generation: u64,
    project_root: String,
    agent_id: String,
    profile_id: Option<String>,
    resume_at_ms: i64,
    handoff_order_path: Option<String>,
    reason: Option<String>,
) -> Result<RecoveryTicketDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base = default_store_base()?;
        let conn = crate::runs::db()?;
        let run = crate::runs::get_run_at(&conn, run_id.trim())?.ok_or("找不到原对话运行记录")?;
        if run.agent != agent_id || run.profile_id != profile_id {
            return Err("原对话的连接已变化，请重新核对后预约".into());
        }
        schedule_ticket_in(
            &base,
            run_id.trim(),
            generation,
            project_root.trim(),
            agent_id.trim(),
            profile_id,
            resume_at_ms,
            handoff_order_path,
            reason.as_deref().unwrap_or("限流暂停，预约恢复确认"),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) fn list_tickets_in(
    base: &Path,
    project_root: Option<&str>,
) -> Result<Vec<RecoveryTicketDto>, String> {
    let _g = store_lock().lock().map_err(|_| "恢复票据进程锁异常")?;
    let _file = crate::storage::config_lock("recovery-tickets")?;
    let mut list = load_tickets_unlocked(base)?;
    if let Some(root) = project_root.map(str::trim).filter(|s| !s.is_empty()) {
        list.retain(|t| crate::paths::same_path(&t.project_root, root));
    }
    list.retain(|t| {
        matches!(
            t.status.as_str(),
            "pending" | "downgraded_manual" | "claimed" | "draft_prepared"
        )
    });
    for ticket in &mut list {
        if ticket.status == "claimed" {
            ticket.status = "downgraded_manual".into();
        }
    }
    Ok(list)
}

pub(crate) fn prepare_hot_handoff_in(
    base: &Path,
    ticket_id: &str,
    to_agent: &str,
    backup_profile_id: Option<String>,
) -> Result<ResolveTicketResultDto, String> {
    let to_agent = to_agent.trim();
    if to_agent.is_empty() {
        return Err("热接棒需要指定备选 Agent".into());
    }
    let _g = store_lock().lock().map_err(|_| "恢复票据进程锁异常")?;
    let _file = crate::storage::config_lock("recovery-tickets")?;
    let mut list = load_tickets_unlocked(base)?;
    let idx = list
        .iter()
        .position(|t| t.ticket_id == ticket_id)
        .ok_or_else(|| format!("找不到恢复票据：{ticket_id}"))?;
    if !matches!(
        list[idx].status.as_str(),
        "pending" | "downgraded_manual" | "claimed" | "draft_prepared"
    ) {
        return Err("该恢复票据已处理".into());
    }
    let packet = build_hot_handoff_packet(&list[idx], to_agent, backup_profile_id);
    let now = crate::sessions::now_iso();
    // R32 / V32A：填入输入框仅处于「草稿已准备」态，用户取消或未发出前票据继续保留，真实发出确认后才转 resumed
    list[idx].status = "draft_prepared".into();
    list[idx].prepared_handoff_agent = Some(to_agent.to_string());
    list[idx].prepared_handoff_at = Some(now.clone());
    list[idx].reason = format!("已填入 {to_agent} 热接棒草稿，发送接手后确认完结（取消草稿仍可继续）");
    list[idx].updated_at = now;
    let out = list[idx].clone();
    save_tickets_unlocked(base, &list)?;
    Ok(ResolveTicketResultDto {
        ticket: out,
        claimed_by_caller: true,
        hot_handoff: Some(packet),
    })
}

pub(crate) fn cancel_hot_handoff_in(
    base: &Path,
    ticket_id: &str,
    now_ms: i64,
) -> Result<ResolveTicketResultDto, String> {
    let _g = store_lock().lock().map_err(|_| "恢复票据进程锁异常")?;
    let _file = crate::storage::config_lock("recovery-tickets")?;
    let mut list = load_tickets_unlocked(base)?;
    let idx = list
        .iter()
        .position(|t| t.ticket_id == ticket_id)
        .ok_or_else(|| format!("找不到恢复票据：{ticket_id}"))?;
    if !matches!(
        list[idx].status.as_str(),
        "draft_prepared" | "pending" | "downgraded_manual"
    ) {
        return Err("该恢复票据已完结，无需取消草稿".into());
    }
    list[idx].status = if list[idx].resume_at_ms > now_ms {
        "pending".into()
    } else {
        "downgraded_manual".into()
    };
    list[idx].prepared_handoff_agent = None;
    list[idx].prepared_handoff_at = None;
    list[idx].reason = "已取消热接棒草稿，恢复票据仍可继续或重新接棒".into();
    list[idx].updated_at = crate::sessions::now_iso();
    let out = list[idx].clone();
    save_tickets_unlocked(base, &list)?;
    Ok(ResolveTicketResultDto {
        ticket: out,
        claimed_by_caller: false,
        hot_handoff: None,
    })
}

pub(crate) fn confirm_hot_handoff_in(
    base: &Path,
    ticket_id: &str,
    backup_agent: Option<&str>,
) -> Result<ResolveTicketResultDto, String> {
    let _g = store_lock().lock().map_err(|_| "恢复票据进程锁异常")?;
    let _file = crate::storage::config_lock("recovery-tickets")?;
    let mut list = load_tickets_unlocked(base)?;
    let idx = list
        .iter()
        .position(|t| t.ticket_id == ticket_id)
        .ok_or_else(|| format!("找不到恢复票据：{ticket_id}"))?;
    if list[idx].status == "resumed" {
        return Ok(ResolveTicketResultDto {
            ticket: list[idx].clone(),
            claimed_by_caller: false,
            hot_handoff: None,
        });
    }
    if !matches!(
        list[idx].status.as_str(),
        "draft_prepared" | "pending" | "downgraded_manual" | "claimed"
    ) {
        return Err("该恢复票据已失效或忽略，无法确认接手".into());
    }
    let agent = backup_agent
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| list[idx].prepared_handoff_agent.clone())
        .unwrap_or_else(|| list[idx].agent_id.clone());
    list[idx].status = "resumed".into();
    list[idx].prepared_handoff_agent = Some(agent.clone());
    list[idx].reason = format!("已确认由 {agent} 接手继续");
    list[idx].updated_at = crate::sessions::now_iso();
    let out = list[idx].clone();
    save_tickets_unlocked(base, &list)?;
    Ok(ResolveTicketResultDto {
        ticket: out,
        claimed_by_caller: true,
        hot_handoff: None,
    })
}

#[tauri::command]
pub async fn recovery_ticket_list(
    project_root: Option<String>,
) -> Result<Vec<RecoveryTicketDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base = default_store_base()?;
        list_tickets_in(&base, project_root.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn recovery_ticket_resolve(
    ticket_id: String,
    action: String,
    wake_context: Option<WakeContext>,
    backup_agent: Option<String>,
    backup_profile_id: Option<String>,
) -> Result<ResolveTicketResultDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base = default_store_base()?;
        match action.trim() {
            "claim" => {
                let wake = wake_context.unwrap_or(WakeContext::OnTime);
                // 查运行时状态：如果原 run 已经关闭则视为人工完成/重跑，立即作废
                let snap = {
                    let _g = store_lock().lock().map_err(|_| "恢复票据进程锁异常")?;
                    let _file = crate::storage::config_lock("recovery-tickets")?;
                    load_tickets_unlocked(&base)?
                        .into_iter()
                        .find(|t| t.ticket_id == ticket_id)
                        .ok_or_else(|| format!("找不到恢复票据：{ticket_id}"))?
                };
                let liveness = match crate::runs::db()
                    .ok()
                    .and_then(|c| crate::runs::get_run_at(&c, &snap.run_id).ok().flatten())
                {
                    Some(r) if r.closed_at.is_some() => RunLiveness::CompletedOrManuallyRerun,
                    Some(r) if r.agent != snap.agent_id || r.profile_id != snap.profile_id => {
                        RunLiveness::GenerationMoved
                    }
                    Some(_) => RunLiveness::StillInterrupted,
                    None => RunLiveness::CompletedOrManuallyRerun,
                };
                if snap.resume_at_ms > chrono::Utc::now().timestamp_millis() {
                    return Err("恢复票据尚未到预约时间".into());
                }
                let quota = match crate::subscription_quota::cached_quota_readiness(
                    &snap.agent_id,
                    snap.profile_id.as_deref(),
                ) {
                    Some(Some(_)) => QuotaReadiness::Exhausted,
                    Some(None) => QuotaReadiness::Ready,
                    None => QuotaReadiness::Unknown,
                };
                let (ticket, claimed) = claim_ticket_atomic_in(&base, &ticket_id, wake, liveness, quota)?;
                Ok(ResolveTicketResultDto {
                    ticket,
                    claimed_by_caller: claimed,
                    hot_handoff: None,
                })
            }
            "hot_handoff" | "prepare_handoff" => {
                let to_agent = backup_agent
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or("热接棒需要指定备选 Agent")?;
                prepare_hot_handoff_in(&base, &ticket_id, to_agent, backup_profile_id)
            }
            "cancel_handoff" => {
                cancel_hot_handoff_in(&base, &ticket_id, chrono::Utc::now().timestamp_millis())
            }
            "confirm_handoff" => {
                confirm_hot_handoff_in(&base, &ticket_id, backup_agent.as_deref())
            }
            "dismiss" => {
                let _g = store_lock().lock().map_err(|_| "恢复票据进程锁异常")?;
                let _file = crate::storage::config_lock("recovery-tickets")?;
                let mut list = load_tickets_unlocked(&base)?;
                let idx = list
                    .iter()
                    .position(|t| t.ticket_id == ticket_id)
                    .ok_or_else(|| format!("找不到恢复票据：{ticket_id}"))?;
                list[idx].status = "dismissed".into();
                list[idx].updated_at = crate::sessions::now_iso();
                let out = list[idx].clone();
                save_tickets_unlocked(&base, &list)?;
                Ok(ResolveTicketResultDto {
                    ticket: out,
                    claimed_by_caller: false,
                    hot_handoff: None,
                })
            }
            other => Err(format!("未知的恢复票据动作：{other}")),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_base(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ccode-r11-{tag}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn r11_missed_asleep_and_missed_closed_strictly_forbid_auto_catchup() {
        let base = temp_base("sleep");
        let t1 = schedule_ticket_in(&base, "run-1", 1, "/proj", "codex", None, 1000, None, "rate limit").unwrap();
        let (after_sleep, ok1) = claim_ticket_atomic_in(
            &base,
            &t1.ticket_id,
            WakeContext::MissedAsleep,
            RunLiveness::StillInterrupted,
            QuotaReadiness::Ready,
        )
        .unwrap();
        assert!(!ok1, "睡眠期间到期绝不允许自动补跑");
        assert_eq!(after_sleep.status, "downgraded_manual");
        assert!(after_sleep.reason.contains("missed_asleep"));

        let t2 = schedule_ticket_in(&base, "run-2", 1, "/proj", "claude-code", None, 2000, None, "rate limit").unwrap();
        let (after_closed, ok2) = claim_ticket_atomic_in(
            &base,
            &t2.ticket_id,
            WakeContext::MissedClosed,
            RunLiveness::StillInterrupted,
            QuotaReadiness::Ready,
        )
        .unwrap();
        assert!(!ok2, "应用关闭期间到期绝不允许自动补跑");
        assert_eq!(after_closed.status, "downgraded_manual");
        assert!(after_closed.reason.contains("missed_closed"));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn r11_manual_completion_or_generation_move_invalidates_ticket_and_never_reruns() {
        let base = temp_base("manual");
        let t = schedule_ticket_in(&base, "run-3", 2, "/proj", "codex", None, 1000, None, "rate limit").unwrap();
        let (done, ok) = claim_ticket_atomic_in(
            &base,
            &t.ticket_id,
            WakeContext::OnTime,
            RunLiveness::CompletedOrManuallyRerun,
            QuotaReadiness::Ready,
        )
        .unwrap();
        assert!(!ok);
        assert_eq!(done.status, "invalidated");

        let t2 = schedule_ticket_in(&base, "run-4", 2, "/proj", "codex", None, 1000, None, "rate limit").unwrap();
        let (moved, ok2) = claim_ticket_atomic_in(
            &base,
            &t2.ticket_id,
            WakeContext::OnTime,
            RunLiveness::GenerationMoved,
            QuotaReadiness::Ready,
        )
        .unwrap();
        assert!(!ok2);
        assert_eq!(moved.status, "invalidated");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn r11_unknown_quota_downgrades_and_atomic_double_claim_has_single_winner() {
        let base = temp_base("claim");
        let t_unk = schedule_ticket_in(&base, "run-5", 1, "/proj", "codex", None, 1000, None, "rate limit").unwrap();
        let (unk, ok_unk) = claim_ticket_atomic_in(
            &base,
            &t_unk.ticket_id,
            WakeContext::OnTime,
            RunLiveness::StillInterrupted,
            QuotaReadiness::Unknown,
        )
        .unwrap();
        assert!(!ok_unk);
        assert_eq!(unk.status, "downgraded_manual");

        let t_ok = schedule_ticket_in(
            &base,
            "run-6",
            1,
            "/proj",
            "codex",
            None,
            1000,
            Some(".ccode/handoffs/dft-0a/order.md".into()),
            "rate limit",
        )
        .unwrap();
        let (first, won1) = claim_ticket_atomic_in(
            &base,
            &t_ok.ticket_id,
            WakeContext::OnTime,
            RunLiveness::StillInterrupted,
            QuotaReadiness::Ready,
        )
        .unwrap();
        let (second, won2) = claim_ticket_atomic_in(
            &base,
            &t_ok.ticket_id,
            WakeContext::OnTime,
            RunLiveness::StillInterrupted,
            QuotaReadiness::Ready,
        )
        .unwrap();
        assert!(won1 && !won2, "同一恢复票据并发竞争只能有唯一胜出者");
        assert_eq!(first.status, "resumed");
        assert_eq!(second.status, "resumed");

        let pkt = build_hot_handoff_packet(&t_ok, "claude-code", Some("prof-opus".into()));
        assert!(pkt.prompt.contains("dft-0a/order.md"));
        assert_eq!(pkt.to_agent, "claude-code");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn r32_v32a_hot_handoff_separates_draft_preparation_cancel_and_confirmed_resume() {
        let base = temp_base("r32-handoff");
        let ticket = schedule_ticket_in(
            &base,
            "run-limit-1",
            1,
            "/proj-her",
            "codex",
            None,
            1000,
            Some(".ccode/handoffs/h1/order.md".into()),
            "429 rate limit",
        )
        .unwrap();

        // 1. 点击热接棒填入交接语：仅进入 draft_prepared，仍留在待办列表中可查可继续
        let prepared = prepare_hot_handoff_in(
            &base,
            &ticket.ticket_id,
            "claude-code",
            Some("prof-claude".into()),
        )
        .unwrap();
        assert_eq!(prepared.ticket.status, "draft_prepared");
        assert_eq!(prepared.ticket.prepared_handoff_agent.as_deref(), Some("claude-code"));
        assert!(prepared.hot_handoff.as_ref().unwrap().prompt.contains("run-limit-1"));
        let listed_after_prepare = list_tickets_in(&base, Some("/proj-her")).unwrap();
        assert_eq!(listed_after_prepare.len(), 1, "草稿准备阶段绝不能提前把恢复票据销账隐藏");
        assert_eq!(listed_after_prepare[0].status, "draft_prepared");

        // 2. 用户在输入框取消草稿：退回可继续状态，仍可再次发起热接棒或核实恢复
        let cancelled = cancel_hot_handoff_in(&base, &ticket.ticket_id, 2000).unwrap();
        assert_eq!(cancelled.ticket.status, "downgraded_manual");
        assert!(cancelled.ticket.prepared_handoff_agent.is_none());
        let listed_after_cancel = list_tickets_in(&base, Some("/proj-her")).unwrap();
        assert_eq!(listed_after_cancel.len(), 1, "取消交接语草稿后票据必须继续保留可继续");

        // 3. 重新准备草稿并确认接手发出后才推进为 resumed 并移出待办列表
        let prepared_again = prepare_hot_handoff_in(&base, &ticket.ticket_id, "claude-code", None).unwrap();
        assert_eq!(prepared_again.ticket.status, "draft_prepared");
        let confirmed = confirm_hot_handoff_in(&base, &ticket.ticket_id, Some("claude-code")).unwrap();
        assert_eq!(confirmed.ticket.status, "resumed");
        assert!(confirmed.claimed_by_caller);
        let listed_after_confirm = list_tickets_in(&base, Some("/proj-her")).unwrap();
        assert!(listed_after_confirm.is_empty(), "真实确认接手后票据才结案离场");

        let _ = fs::remove_dir_all(&base);
    }
}
