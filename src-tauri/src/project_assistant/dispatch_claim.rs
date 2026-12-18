//! 跨端（桌面 / 手机工作台 / 飞书 / 桌宠）派活单原子「先领取、后单次执行、异常留待核对」台账（R32 / V32A / V32B）。
//!
//! 存放在项目助手同目录 `project-assistant/<项目哈希>/dispatch-claims.json`，与 `assistant.jsonl` 共用
//! `records.lock`（进程外 OS 文件锁 + 原子落盘）：
//! - 执行 `dispatchWorkOrder` 前必须先 `claim`：手机与电脑同一时刻点击同一张任务单（`project_root + turn_at`）时，
//!   仅唯一调用方获得 `acquired = true` 并分配持久 `operation_id`，另一端立即读到同一 `operation_id` 与状态；
//! - 若领取后回执丢失、`assistant.jsonl` 写回失败、跨端请求超时或进程重启（进程内活动集合已无该 `operation_id`），
//!   自动/显式停留在 `"pending_verify"`（待核对是否已启动），**严禁自动二次重发计费运行**；
//! - 仅当确认在任何进程/工作树拉起之前被前置校验或桌面专属限制（如脏工作副本合并确认、归档副本恢复确认）拒绝时，
//!   才允许 `abort_before_launch` 释放领取锁，供用户回到桌面继续处理。

use super::{
    now_fixed, project_dir, read_jsonl, truncate, with_lock, write_jsonl, AssistantTurnDto,
    DispatchRecordDto, LOG_FILE, ROOT_FILE,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::sync::{Mutex, OnceLock};

const CLAIMS_FILE: &str = "dispatch-claims.json";

static ACTIVE_CLAIMS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

fn active_claims() -> &'static Mutex<HashSet<String>> {
    ACTIVE_CLAIMS.get_or_init(|| Mutex::new(HashSet::new()))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DispatchClaimDto {
    pub operation_id: String,
    pub project_root: String,
    pub turn_at: String,
    /// `"desktop" | "phone" | "im" | "pet"`
    pub source: String,
    /// `"claimed" | "dispatched" | "pending_verify"`
    pub state: String,
    pub claimed_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record: Option<DispatchRecordDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClaimDispatchOutcomeDto {
    pub acquired: bool,
    pub claim: DispatchClaimDto,
}

fn load_claims_unlocked(dir: &Path) -> Result<Vec<DispatchClaimDto>, String> {
    let path = dir.join(CLAIMS_FILE);
    match fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str(&raw).map_err(|e| format!("解析派活领取记录失败：{e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("读取派活领取记录失败：{e}")),
    }
}

fn save_claims_unlocked(dir: &Path, claims: &[DispatchClaimDto]) -> Result<(), String> {
    let path = dir.join(CLAIMS_FILE);
    let bytes =
        serde_json::to_vec_pretty(claims).map_err(|e| format!("序列化派活领取记录失败：{e}"))?;
    crate::storage::atomic_write(&path, &bytes, true)
}

/// 若磁盘上遗留 `state == "claimed"` 但当前进程活动表里已不存在该 `operation_id`（即派发途中应用重启或崩溃），
/// 自动收口为 `"pending_verify"`，防止重启后任何一端误判未派发而重复拉起第二次运行。
fn reconcile_restarted_claims_unlocked(claims: &mut [DispatchClaimDto], now_iso: &str) -> bool {
    let active = active_claims().lock().unwrap_or_else(|e| e.into_inner());
    let mut dirty = false;
    for c in claims.iter_mut() {
        if c.state == "claimed" && !active.contains(&c.operation_id) {
            c.state = "pending_verify".into();
            if c.error.is_none() {
                c.error = Some("派发途中应用曾重启或回执中断，执行状态待核对，未自动重发".into());
            }
            c.updated_at = now_iso.to_string();
            dirty = true;
        }
    }
    dirty
}

pub(crate) fn claim_dispatch_in_dir(
    dir: &Path,
    project_root: &str,
    turn_at: &str,
    source: &str,
) -> Result<ClaimDispatchOutcomeDto, String> {
    let turn_at = turn_at.trim();
    if turn_at.is_empty() {
        return Err("缺少派活单轮次标识".into());
    }
    let clean_source = match source.trim() {
        "phone" => "phone",
        "im" => "im",
        "pet" => "pet",
        _ => "desktop",
    };
    with_lock(dir, || {
        let now = now_fixed().to_rfc3339();
        let rows: Vec<AssistantTurnDto> = read_jsonl(&dir.join(LOG_FILE));
        let turn = rows
            .iter()
            .find(|r| r.at == turn_at)
            .ok_or_else(|| "找不到那一轮项目助手回答（可能已清空）".to_string())?;
        let mut claims = load_claims_unlocked(dir)?;
        let mut claims_dirty = reconcile_restarted_claims_unlocked(&mut claims, &now);

        if let Some(existing_rec) = &turn.dispatched {
            if let Some(existing_claim) = claims.iter_mut().find(|c| c.turn_at == turn_at) {
                if existing_claim.state != "dispatched" || existing_claim.record.is_none() {
                    existing_claim.state = "dispatched".into();
                    existing_claim.record = Some(existing_rec.clone());
                    existing_claim.error = None;
                    existing_claim.updated_at = now;
                    claims_dirty = true;
                }
                let out = existing_claim.clone();
                if claims_dirty {
                    save_claims_unlocked(dir, &claims)?;
                }
                return Ok(ClaimDispatchOutcomeDto {
                    acquired: false,
                    claim: out,
                });
            }
            let synced = DispatchClaimDto {
                operation_id: format!("dc-legacy-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]),
                project_root: project_root.trim().to_string(),
                turn_at: turn_at.to_string(),
                source: clean_source.to_string(),
                state: "dispatched".into(),
                claimed_at: existing_rec.at.clone(),
                updated_at: now,
                record: Some(existing_rec.clone()),
                error: None,
            };
            claims.push(synced.clone());
            save_claims_unlocked(dir, &claims)?;
            return Ok(ClaimDispatchOutcomeDto {
                acquired: false,
                claim: synced,
            });
        }

        if let Some(existing_claim) = claims.iter().find(|c| c.turn_at == turn_at).cloned() {
            if claims_dirty {
                save_claims_unlocked(dir, &claims)?;
            }
            return Ok(ClaimDispatchOutcomeDto {
                acquired: false,
                claim: existing_claim,
            });
        }

        let op_id = format!("dc-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
        let claim = DispatchClaimDto {
            operation_id: op_id.clone(),
            project_root: project_root.trim().to_string(),
            turn_at: turn_at.to_string(),
            source: clean_source.to_string(),
            state: "claimed".into(),
            claimed_at: now.clone(),
            updated_at: now,
            record: None,
            error: None,
        };
        claims.push(claim.clone());
        if claims.len() > 300 {
            let drop_n = claims.len() - 300;
            claims.drain(0..drop_n);
        }
        save_claims_unlocked(dir, &claims)?;
        let _ = crate::storage::atomic_write(&dir.join(ROOT_FILE), project_root.trim().as_bytes(), true);
        active_claims()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(op_id);
        Ok(ClaimDispatchOutcomeDto {
            acquired: true,
            claim,
        })
    })
}

pub(crate) fn resolve_dispatch_claim_in_dir(
    dir: &Path,
    project_root: &str,
    turn_at: &str,
    operation_id: &str,
    resolution: &str,
    record: Option<DispatchRecordDto>,
    error: Option<String>,
) -> Result<DispatchClaimDto, String> {
    let turn_at = turn_at.trim();
    let operation_id = operation_id.trim();
    if turn_at.is_empty() || operation_id.is_empty() {
        return Err("缺少派活领取操作标识".into());
    }
    active_claims()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(operation_id);

    with_lock(dir, || {
        let now = now_fixed().to_rfc3339();
        let mut claims = load_claims_unlocked(dir)?;
        let Some(idx) = claims
            .iter()
            .position(|c| c.turn_at == turn_at && c.operation_id == operation_id)
        else {
            if let Some(other) = claims.iter().find(|c| c.turn_at == turn_at) {
                return Ok(other.clone());
            }
            return Err(format!("找不到对应的派活领取记录：{operation_id}"));
        };

        match resolution.trim() {
            "abort_before_launch" => {
                // 仅在尚未拉起任何运行/工作树的前置校验或桌面专属门禁拒绝时释放领取锁
                let snapshot = claims.remove(idx);
                save_claims_unlocked(dir, &claims)?;
                Ok(snapshot)
            }
            "dispatched" => {
                let mut rec = record.ok_or("确认派活完成时缺少派活记录")?;
                rec.title = truncate(&crate::sessions::redact_sensitive_text(&rec.title), 200);
                rec.note = truncate(&rec.note, 300);
                let log_path = dir.join(LOG_FILE);
                let mut rows: Vec<AssistantTurnDto> = read_jsonl(&log_path);
                if let Some(row) = rows.iter_mut().find(|r| r.at == turn_at) {
                    row.dispatched = Some(rec.clone());
                    let _ = crate::storage::atomic_write(
                        &dir.join(ROOT_FILE),
                        project_root.trim().as_bytes(),
                        true,
                    );
                    if let Err(write_err) = write_jsonl(&log_path, &rows) {
                        claims[idx].state = "pending_verify".into();
                        claims[idx].record = Some(rec);
                        claims[idx].error = Some(format!(
                            "运行已拉起但问答记录写回失败（{write_err}），已锁定待核对，不自动重发"
                        ));
                        claims[idx].updated_at = now;
                        let out = claims[idx].clone();
                        save_claims_unlocked(dir, &claims)?;
                        return Ok(out);
                    }
                    claims[idx].state = "dispatched".into();
                    claims[idx].record = Some(rec);
                    claims[idx].error = None;
                    claims[idx].updated_at = now;
                    let out = claims[idx].clone();
                    save_claims_unlocked(dir, &claims)?;
                    Ok(out)
                } else {
                    claims[idx].state = "pending_verify".into();
                    claims[idx].record = Some(rec);
                    claims[idx].error =
                        Some("运行已拉起但原问答轮次不存在，已锁定待核对，不自动重发".into());
                    claims[idx].updated_at = now;
                    let out = claims[idx].clone();
                    save_claims_unlocked(dir, &claims)?;
                    Ok(out)
                }
            }
            "pending_verify" => {
                claims[idx].state = "pending_verify".into();
                if let Some(mut rec) = record {
                    rec.title = truncate(&crate::sessions::redact_sensitive_text(&rec.title), 200);
                    rec.note = truncate(&rec.note, 300);
                    claims[idx].record = Some(rec);
                }
                claims[idx].error = Some(
                    error
                        .map(|s| truncate(&crate::sessions::redact_sensitive_text(s.trim()), 300))
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| "派发回执未确认，请先核对任务是否已启动，未自动重发".into()),
                );
                claims[idx].updated_at = now;
                let out = claims[idx].clone();
                save_claims_unlocked(dir, &claims)?;
                Ok(out)
            }
            other => Err(format!("未知的派活领取收口动作：{other}")),
        }
    })
}

/// 手机工作台 HTTP `/api/dispatch` 等待桌面事件桥超时时调用：若已被领取仍在途，转入 `pending_verify` 并返回操作号，绝不重发。
pub(crate) fn mark_claim_timeout_for_project(
    project_root: &str,
    turn_at: &str,
    reason: &str,
) -> Option<String> {
    let dir = project_dir(project_root).ok()?;
    mark_claim_timeout_in_dir(&dir, turn_at, reason)
}

pub(crate) fn mark_claim_timeout_in_dir(
    dir: &Path,
    turn_at: &str,
    reason: &str,
) -> Option<String> {
    let turn_at = turn_at.trim();
    if turn_at.is_empty() {
        return None;
    }
    with_lock(dir, || {
        let now = now_fixed().to_rfc3339();
        let mut claims = load_claims_unlocked(dir)?;
        let Some(c) = claims.iter_mut().find(|c| c.turn_at == turn_at) else {
            return Ok(None);
        };
        let op_id = c.operation_id.clone();
        if c.state == "claimed" {
            active_claims()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&op_id);
            c.state = "pending_verify".into();
            c.error = Some(truncate(reason, 300));
            c.updated_at = now;
            save_claims_unlocked(dir, &claims)?;
        }
        Ok(Some(op_id))
    })
    .ok()
    .flatten()
}

pub(crate) fn claim_dispatch_sync(
    project_root: &str,
    turn_at: &str,
    source: &str,
) -> Result<ClaimDispatchOutcomeDto, String> {
    let dir = project_dir(project_root)?;
    claim_dispatch_in_dir(&dir, project_root, turn_at, source)
}

pub(crate) fn resolve_dispatch_claim_sync(
    project_root: &str,
    turn_at: &str,
    operation_id: &str,
    resolution: &str,
    record: Option<DispatchRecordDto>,
    error: Option<String>,
) -> Result<DispatchClaimDto, String> {
    let dir = project_dir(project_root)?;
    resolve_dispatch_claim_in_dir(
        &dir,
        project_root,
        turn_at,
        operation_id,
        resolution,
        record,
        error,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};

    fn temp_assistant_dir(tag: &str, turn_at: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("ccode-r32-claim-{tag}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let turn = AssistantTurnDto {
            at: turn_at.to_string(),
            question: "帮我派这张单".into(),
            answer: "已起草派活单".into(),
            connection: "Claude Code".into(),
            basis: String::new(),
            cost_usd: None,
            dispatched: None,
            echo_of: None,
            proposals: None,
            member: None,
        };
        write_jsonl(&dir.join(LOG_FILE), &[turn]).unwrap();
        dir
    }

    fn sample_record(note: &str) -> DispatchRecordDto {
        DispatchRecordDto {
            at: "2026-12-16T13:00:00Z".into(),
            target: "goal".into(),
            step: None,
            title: "补跑文献核对".into(),
            mode: "goal".into(),
            mail_id: None,
            task_id: Some("task-her-1".into()),
            worktree_path: Some("/tmp/wt-her-1".into()),
            note: note.into(),
            base_ahead: None,
            echoed: None,
            echoed_at: None,
        }
    }

    #[test]
    fn r32_v32a_desktop_and_phone_concurrent_claim_yields_single_winner_and_same_operation_id() {
        let turn_at = "2026-12-16T12:58:00Z";
        let dir = Arc::new(temp_assistant_dir("concurrent", turn_at));
        let barrier = Arc::new(Barrier::new(2));

        let d1 = Arc::clone(&dir);
        let b1 = Arc::clone(&barrier);
        let t_desktop = std::thread::spawn(move || {
            b1.wait();
            claim_dispatch_in_dir(&d1, "/proj/her", turn_at, "desktop").unwrap()
        });

        let d2 = Arc::clone(&dir);
        let b2 = Arc::clone(&barrier);
        let t_phone = std::thread::spawn(move || {
            b2.wait();
            claim_dispatch_in_dir(&d2, "/proj/her", turn_at, "phone").unwrap()
        });

        let r_desktop = t_desktop.join().unwrap();
        let r_phone = t_phone.join().unwrap();
        assert_ne!(
            r_desktop.acquired, r_phone.acquired,
            "手机与电脑同时点击同一张派活单只能有唯一领取胜出者"
        );
        assert_eq!(
            r_desktop.claim.operation_id, r_phone.claim.operation_id,
            "两端必须指向同一个可定位操作 ID"
        );

        let winner = if r_desktop.acquired { &r_desktop } else { &r_phone };
        let resolved = resolve_dispatch_claim_in_dir(
            &dir,
            "/proj/her",
            turn_at,
            &winner.claim.operation_id,
            "dispatched",
            Some(sample_record("已在隔离副本启动目标")),
            None,
        )
        .unwrap();
        assert_eq!(resolved.state, "dispatched");
        assert_eq!(
            resolved.record.as_ref().and_then(|r| r.task_id.as_deref()),
            Some("task-her-1")
        );

        // 任何一端再次点击均直接命中同一 dispatched 记录，绝不二次领取
        let after = claim_dispatch_in_dir(&dir, "/proj/her", turn_at, "phone").unwrap();
        assert!(!after.acquired);
        assert_eq!(after.claim.state, "dispatched");
        assert_eq!(after.claim.operation_id, winner.claim.operation_id);

        let _ = fs::remove_dir_all(&*dir);
    }

    #[test]
    fn r32_v32b_lost_receipt_timeout_restart_stay_pending_verify_and_prelaunch_abort_releases() {
        let turn_at = "2026-12-16T12:59:00Z";
        let dir = temp_assistant_dir("v32b", turn_at);

        // 1. 手机端触发桌面专属限制（如脏工作副本合并确认）在前置阶段拒绝：释放领取锁，回桌面仍可正常派发
        let phone_try = claim_dispatch_in_dir(&dir, "/proj/her", turn_at, "phone").unwrap();
        assert!(phone_try.acquired);
        resolve_dispatch_claim_in_dir(
            &dir,
            "/proj/her",
            turn_at,
            &phone_try.claim.operation_id,
            "abort_before_launch",
            None,
            None,
        )
        .unwrap();

        // 2. 桌面端领取后在派发途中发生模拟重启（进程活动表清空）：再次触发自动落入 pending_verify，0 次重发
        let desk_try = claim_dispatch_in_dir(&dir, "/proj/her", turn_at, "desktop").unwrap();
        assert!(desk_try.acquired);
        active_claims()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&desk_try.claim.operation_id);

        let after_restart = claim_dispatch_in_dir(&dir, "/proj/her", turn_at, "phone").unwrap();
        assert!(!after_restart.acquired, "应用重启后遗留的在途领取严禁自动二次重发");
        assert_eq!(after_restart.claim.state, "pending_verify");
        assert_eq!(after_restart.claim.operation_id, desk_try.claim.operation_id);

        // 3. 模拟超时标记：新轮次领取后网关等待超时，立即锁定 pending_verify
        let turn2 = "2026-12-16T13:05:00Z";
        let dir2 = temp_assistant_dir("timeout", turn2);
        let c2 = claim_dispatch_in_dir(&dir2, "/proj/her", turn2, "phone").unwrap();
        assert!(c2.acquired);
        let timed_out_op =
            mark_claim_timeout_in_dir(&dir2, turn2, "等待桌面派活回执超时").expect("应返回操作号");
        assert_eq!(timed_out_op, c2.claim.operation_id);
        let retry_after_timeout =
            claim_dispatch_in_dir(&dir2, "/proj/her", turn2, "phone").unwrap();
        assert!(!retry_after_timeout.acquired, "请求超时后绝不自动再发");
        assert_eq!(retry_after_timeout.claim.state, "pending_verify");

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&dir2);
    }
}
