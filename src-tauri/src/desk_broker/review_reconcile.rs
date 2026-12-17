//! 独立会审执行状态对账、跨重启盲审恢复、结果落盘重读核验与按尝试号（`attempt`）门控单席故障重试
//! （R51，验收 V51A / V51B，关闭 M05 / M08，夹具 I11–I13）。
//!
//! 核心保证：
//! - 调度 `done / idle`、重复或迟到事件到达时必须重读磁盘 `.ccode/local/independent-reviews.json`：
//!   区分调度结束与结果真实落盘；若某席结果写入失败、文件截断或未读到落盘正文，强制标 `pending_verify`（「结果待核对」），
//!   `can_claim_all_completed = false`，绝不宣称全员成功，且零自动重跑计费（`I13`、`V51B`）；
//! - 断线或进程重启恢复时，保留已落盘席位的正式意见并重新激活首轮盲审隔离屏障，未决席标 `pending_verify`，
//!   绝不自动补发首轮请求（`I11`、`V51A`）；
//! - 仅允许对已明确失败/缺席（`absent`）的单个席位递增 `attempt`（`1 -> 2`）发起单席重试（已成功席位保持不变、零重复调用），
//!   且任何携带旧 `attempt < entry.attempt` 的迟到失败或旧回执事件一律按 `stale_attempt_ignored` 丢弃，绝不覆盖新尝试结果（`I12`、`V51A`）。

use super::review::{
    ensure_no_symlink_along, read_reviews_file, redact_record, resolve_project_root,
    write_reviews_file, IndependentReviewRecordDto, INDEPENDENT_REVIEWS_REL,
};
use super::review_barrier::sync_barrier_from_record;
use super::review_launch_guard::{
    lookup_review_launch_associations_at, ReviewAssociationLookupQueryDto,
    ReviewLaunchAssociationDto,
};
use super::support::clip_chars;
use crate::sessions::{self, redact_sensitive_text};
use serde::{Deserialize, Serialize};
use std::fs;

const MAX_RECONCILE_OPINION_CHARS: usize = 16_000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReconciledReviewSeatDto {
    pub slot_id: String,
    pub alias: String,
    pub attempt: u32,
    /// `"persisted_submitted"` | `"confirmed_failed"` | `"running"` | `"pending_verify"` | `"late"`
    pub reconciled_state: String,
    pub has_persisted_opinion: bool,
    pub can_retry_single_seat: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewReconciliationInputDto {
    pub project_root: String,
    pub review_id: String,
    /// 调度器观测到的信号：`"running"` | `"done"` | `"idle"` | `"restarted"` | `"write_failed"`
    #[serde(default)]
    pub scheduler_signal: String,
    /// 当前进程内仍确认存活运行的席位 slotId 列表（重启后为空）
    #[serde(default)]
    pub live_running_slot_ids: Vec<String>,
    /// 明确上报过落盘失败的席位 slotId 列表
    #[serde(default)]
    pub persistence_failed_slot_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewReconciliationReportDto {
    pub review_id: String,
    /// `"running"` | `"awaiting_judgment"` | `"partial_failed"` | `"pending_verify"`
    pub overall_state: String,
    pub status_badge: String,
    pub can_claim_all_completed: bool,
    pub round1_blind_isolated: bool,
    pub auto_rerun_calls: u32,
    pub seats: Vec<ReconciledReviewSeatDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub association: Option<ReviewLaunchAssociationDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record: Option<IndependentReviewRecordDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttemptGatedReviewEventInputDto {
    pub project_root: String,
    pub review_id: String,
    pub slot_id: String,
    pub attempt: u32,
    /// `"reply"` | `"failed"` | `"timeout"` | `"interrupted"`
    pub kind: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttemptGatedReviewEventResultDto {
    /// `"accepted"` | `"marked_absent"` | `"duplicate_ignored"` | `"stale_attempt_ignored"` | `"marked_late"`
    pub verdict: String,
    pub current_attempt: u32,
    pub record: IndependentReviewRecordDto,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SingleSeatRetryInputDto {
    pub project_root: String,
    pub review_id: String,
    pub slot_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SingleSeatRetryOutcomeDto {
    pub armed: bool,
    pub slot_id: String,
    pub new_attempt: u32,
    pub additional_expert_calls: u32,
    pub message: String,
    pub record: IndependentReviewRecordDto,
}

/// 重读磁盘真实会审记录与持久关联，区分调度结束、结果真实落盘、断线/重启未知与单席明确失败（I11 / I13 / V51A / V51B）。
pub fn reconcile_review_execution_at(
    input: ReviewReconciliationInputDto,
) -> Result<ReviewReconciliationReportDto, String> {
    let root = resolve_project_root(&input.project_root)?;
    let _guard = crate::projects::project_config_lock(&root)?;
    let review_id = input.review_id.trim();
    if review_id.is_empty() {
        return Err("缺少会审 ID".into());
    }

    let association = lookup_review_launch_associations_at(ReviewAssociationLookupQueryDto {
        project_root: input.project_root.clone(),
        review_id: Some(review_id.to_string()),
        ..Default::default()
    })
    .ok()
    .and_then(|mut v| if v.is_empty() { None } else { Some(v.remove(0)) });

    // 显式核对磁盘文件可读与 JSON 完整性：文件缺失、损坏或找不到该 reviewId 时一律标「结果待核对」，绝不宣称完成且零补跑
    if let Err(_e) = ensure_no_symlink_along(&root, INDEPENDENT_REVIEWS_REL) {
        return Ok(ReviewReconciliationReportDto {
            review_id: review_id.to_string(),
            overall_state: "pending_verify".into(),
            status_badge: "结果待核对".into(),
            can_claim_all_completed: false,
            round1_blind_isolated: true,
            auto_rerun_calls: 0,
            seats: Vec::new(),
            association,
            record: None,
        });
    }
    let ledger_path = root.join(INDEPENDENT_REVIEWS_REL);
    let parsed_file = if !ledger_path.exists() {
        Err("磁盘尚未找到独立会审台账文件".to_string())
    } else {
        fs::read(&ledger_path)
            .map_err(|e| format!("读取磁盘会审记录失败：{e}"))
            .and_then(|bytes| {
                serde_json::from_slice::<super::review::ReviewLedgerFile>(&bytes)
                    .map_err(|e| format!("会审记录不完整或损坏：{e}"))
            })
    };

    let file = match parsed_file {
        Ok(f) => f,
        Err(_err) => {
            return Ok(ReviewReconciliationReportDto {
                review_id: review_id.to_string(),
                overall_state: "pending_verify".into(),
                status_badge: "结果待核对".into(),
                can_claim_all_completed: false,
                round1_blind_isolated: true,
                auto_rerun_calls: 0,
                seats: Vec::new(),
                association,
                record: None,
            });
        }
    };

    let Some(raw_rec) = file.reviews.iter().find(|r| r.review_id == review_id) else {
        return Ok(ReviewReconciliationReportDto {
            review_id: review_id.to_string(),
            overall_state: "pending_verify".into(),
            status_badge: "结果待核对".into(),
            can_claim_all_completed: false,
            round1_blind_isolated: true,
            auto_rerun_calls: 0,
            seats: Vec::new(),
            association,
            record: None,
        });
    };

    let rec = redact_record(raw_rec);
    if rec.stage != "completed" {
        sync_barrier_from_record(&rec);
    }
    let round1_blind_isolated = rec.stage == "round1_blind"
        && rec
            .blind_integrity
            .as_ref()
            .is_none_or(|b| b.can_claim_strict_blind);

    let signal = input.scheduler_signal.trim().to_ascii_lowercase();
    let scheduler_finished = matches!(
        signal.as_str(),
        "done" | "idle" | "restarted" | "write_failed"
    );

    let mut seats = Vec::with_capacity(rec.ledger.len());
    let mut persisted_submitted_count = 0usize;
    let mut has_pending_verify = false;
    let mut has_confirmed_failed = false;
    let mut has_running = false;

    for entry in &rec.ledger {
        let persist_failed = input
            .persistence_failed_slot_ids
            .iter()
            .any(|id| id.trim() == entry.slot_id);
        let is_live = input
            .live_running_slot_ids
            .iter()
            .any(|id| id.trim() == entry.slot_id);
        let has_persisted_opinion =
            entry.status == "submitted" && !entry.opinion_text.trim().is_empty() && !persist_failed;

        if has_persisted_opinion {
            persisted_submitted_count += 1;
            seats.push(ReconciledReviewSeatDto {
                slot_id: entry.slot_id.clone(),
                alias: entry.alias.clone(),
                attempt: entry.attempt.max(1),
                reconciled_state: "persisted_submitted".into(),
                has_persisted_opinion: true,
                can_retry_single_seat: false,
                detail: Some("结果已持久化落盘".into()),
            });
        } else if persist_failed || (entry.status == "submitted" && entry.opinion_text.trim().is_empty()) {
            has_pending_verify = true;
            seats.push(ReconciledReviewSeatDto {
                slot_id: entry.slot_id.clone(),
                alias: entry.alias.clone(),
                attempt: entry.attempt.max(1),
                reconciled_state: "pending_verify".into(),
                has_persisted_opinion: false,
                can_retry_single_seat: false,
                detail: Some("结果写入失败或磁盘未读到正文，状态待核对（未自动重跑）".into()),
            });
        } else if entry.status == "absent" {
            has_confirmed_failed = true;
            seats.push(ReconciledReviewSeatDto {
                slot_id: entry.slot_id.clone(),
                alias: entry.alias.clone(),
                attempt: entry.attempt.max(1),
                reconciled_state: "confirmed_failed".into(),
                has_persisted_opinion: false,
                can_retry_single_seat: rec.stage == "round1_blind",
                detail: entry.absent_reason.clone(),
            });
        } else if entry.status == "late" {
            has_confirmed_failed = true;
            seats.push(ReconciledReviewSeatDto {
                slot_id: entry.slot_id.clone(),
                alias: entry.alias.clone(),
                attempt: entry.attempt.max(1),
                reconciled_state: "late".into(),
                has_persisted_opinion: false,
                can_retry_single_seat: false,
                detail: Some("超过首轮截止后到达，未计入本轮结论".into()),
            });
        } else if is_live && !scheduler_finished {
            has_running = true;
            seats.push(ReconciledReviewSeatDto {
                slot_id: entry.slot_id.clone(),
                alias: entry.alias.clone(),
                attempt: entry.attempt.max(1),
                reconciled_state: "running".into(),
                has_persisted_opinion: false,
                can_retry_single_seat: false,
                detail: Some("首轮独立执行中".into()),
            });
        } else {
            // 调度已报 done/idle 或应用重启后进程已不在，但磁盘仍停在 pending：标「结果待核对」，绝不自动补发（I11 / I13）
            has_pending_verify = true;
            seats.push(ReconciledReviewSeatDto {
                slot_id: entry.slot_id.clone(),
                alias: entry.alias.clone(),
                attempt: entry.attempt.max(1),
                reconciled_state: "pending_verify".into(),
                has_persisted_opinion: false,
                can_retry_single_seat: false,
                detail: Some("回执未达或重启后状态未知，待人工核对，未自动补发".into()),
            });
        }
    }

    let reviewer_total = rec.members.iter().filter(|m| m.role == "reviewer").count();
    let all_persisted =
        reviewer_total >= 2 && persisted_submitted_count == reviewer_total && !has_pending_verify;

    let (overall_state, status_badge) = if has_pending_verify {
        ("pending_verify", "结果待核对")
    } else if has_running {
        ("running", "首轮盲审进行中")
    } else if all_persisted {
        ("awaiting_judgment", "首轮全部落盘 · 待你裁决")
    } else if has_confirmed_failed {
        ("partial_failed", "单席失败 · 可单独重试失败席")
    } else {
        ("pending_verify", "结果待核对")
    };

    Ok(ReviewReconciliationReportDto {
        review_id: rec.review_id.clone(),
        overall_state: overall_state.into(),
        status_badge: status_badge.into(),
        can_claim_all_completed: all_persisted,
        round1_blind_isolated,
        auto_rerun_calls: 0,
        seats,
        association,
        record: Some(rec),
    })
}

/// 按 `(slotId, attempt)` 门控记录评审回执：旧尝试号迟到失败/回复一律按 `stale_attempt_ignored` 丢弃，绝不覆盖新尝试（I12）。
pub fn record_attempt_gated_review_event_at(
    input: AttemptGatedReviewEventInputDto,
) -> Result<AttemptGatedReviewEventResultDto, String> {
    let root = resolve_project_root(&input.project_root)?;
    let _guard = crate::projects::project_config_lock(&root)?;
    let mut file = read_reviews_file(&root)?;
    let Some(rec) = file
        .reviews
        .iter_mut()
        .find(|r| r.review_id == input.review_id.trim())
    else {
        return Err(format!("找不到独立会审记录：{}", input.review_id));
    };

    let slot_q = input.slot_id.trim();
    let Some(entry) = rec.ledger.iter_mut().find(|e| e.slot_id == slot_q) else {
        return Err(format!("找不到评审席位：{slot_q}"));
    };

    let current_attempt = entry.attempt.max(1);
    let event_attempt = input.attempt.max(1);
    if event_attempt < current_attempt {
        let snapshot = redact_record(rec);
        return Ok(AttemptGatedReviewEventResultDto {
            verdict: "stale_attempt_ignored".into(),
            current_attempt,
            record: snapshot,
        });
    }

    let now = sessions::now_iso();
    let kind = input.kind.trim().to_ascii_lowercase();
    let verdict: String;

    match kind.as_str() {
        "failed" | "timeout" | "interrupted" => {
            if entry.status == "submitted" {
                verdict = "duplicate_ignored".into();
            } else {
                let default_reason = match kind.as_str() {
                    "timeout" => "评审超时未完成",
                    "failed" => "评审执行失败",
                    _ => "评审中途中断",
                };
                let reason = input
                    .reason
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(default_reason);
                entry.status = "absent".into();
                entry.opinion_text.clear();
                entry.absent_reason = Some(redact_sensitive_text(reason));
                verdict = "marked_absent".into();
            }
        }
        "reply" => {
            let clean_text =
                redact_sensitive_text(&clip_chars(input.text.trim(), MAX_RECONCILE_OPINION_CHARS));
            if clean_text.is_empty() {
                return Err("评审意见正文不能为空".into());
            }
            if entry.status == "submitted" {
                entry.duplicate_ignored_count = entry.duplicate_ignored_count.saturating_add(1);
                verdict = "duplicate_ignored".into();
            } else if entry.status == "absent" {
                entry.late_text = Some(clean_text);
                verdict = "marked_absent".into();
            } else if rec.stage != "round1_blind" {
                entry.status = "late".into();
                entry.opinion_text.clear();
                entry.late_text = Some(clean_text);
                verdict = "marked_late".into();
            } else {
                entry.status = "submitted".into();
                entry.opinion_text = clean_text;
                entry.submitted_at = Some(now.clone());
                verdict = "accepted".into();
            }
        }
        other => return Err(format!("不支持的会审事件类型：{other}")),
    }

    rec.updated_at = now;
    let snapshot = redact_record(rec);
    write_reviews_file(&root, &file)?;
    sync_barrier_from_record(&snapshot);
    Ok(AttemptGatedReviewEventResultDto {
        verdict,
        current_attempt,
        record: snapshot,
    })
}

/// 批准单席重试：仅允许已明确失败（`absent`）的单个席位递增 `attempt` 并只放行 1 次新调用，已成功席位原样保留（I12 / V51A）。
pub fn retry_failed_review_seat_at(
    input: SingleSeatRetryInputDto,
) -> Result<SingleSeatRetryOutcomeDto, String> {
    let root = resolve_project_root(&input.project_root)?;
    let _guard = crate::projects::project_config_lock(&root)?;
    let mut file = read_reviews_file(&root)?;
    let Some(rec) = file
        .reviews
        .iter_mut()
        .find(|r| r.review_id == input.review_id.trim())
    else {
        return Err(format!("找不到独立会审记录：{}", input.review_id));
    };
    if rec.stage != "round1_blind" {
        return Err("仅支持在首轮盲审阶段对已确认失败的单个席位发起重试".into());
    }
    let slot_q = input.slot_id.trim();
    let Some(entry) = rec.ledger.iter_mut().find(|e| e.slot_id == slot_q) else {
        return Err(format!("找不到评审席位：{slot_q}"));
    };
    if entry.status == "submitted" {
        return Err(format!(
            "评审席「{}」已保存正式意见，单席重试不会重复调用已成功席位",
            entry.alias
        ));
    }
    if entry.status != "absent" {
        return Err(format!(
            "评审席「{}」当前状态为「{}」（尚未确认失败），请先核对状态，避免盲目重复计费",
            entry.alias, entry.status
        ));
    }

    let next_attempt = entry.attempt.max(1).saturating_add(1);
    entry.attempt = next_attempt;
    entry.status = "pending".into();
    entry.opinion_text.clear();
    entry.absent_reason = None;
    entry.late_text = None;
    let alias = entry.alias.clone();

    rec.updated_at = sessions::now_iso();
    let snapshot = redact_record(rec);
    write_reviews_file(&root, &file)?;
    sync_barrier_from_record(&snapshot);

    Ok(SingleSeatRetryOutcomeDto {
        armed: true,
        slot_id: slot_q.to_string(),
        new_attempt: next_attempt,
        additional_expert_calls: 1,
        message: format!("已批准仅重试「{alias}」（尝试 #{next_attempt}），其余已成功席位保持不变"),
        record: snapshot,
    })
}

#[tauri::command]
pub async fn independent_review_reconcile_execution(
    input: ReviewReconciliationInputDto,
) -> Result<ReviewReconciliationReportDto, String> {
    tauri::async_runtime::spawn_blocking(move || reconcile_review_execution_at(input))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn independent_review_record_attempt_event(
    input: AttemptGatedReviewEventInputDto,
) -> Result<AttemptGatedReviewEventResultDto, String> {
    tauri::async_runtime::spawn_blocking(move || record_attempt_gated_review_event_at(input))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn independent_review_retry_seat(
    input: SingleSeatRetryInputDto,
) -> Result<SingleSeatRetryOutcomeDto, String> {
    tauri::async_runtime::spawn_blocking(move || retry_failed_review_seat_at(input))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::desk_broker::review_launch_guard::{
        claim_and_prepare_review_launch_at, ReviewBudgetBoundaryDto, ReviewLaunchApprovalInputDto,
        ReviewLaunchSeatDto, ReviewMaterialVersionDto,
    };
    use std::path::{Path, PathBuf};

    struct TempTestDir(PathBuf);
    impl TempTestDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "ccode-r51-{tag}-{}",
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&dir).expect("create temp dir");
            Self(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempTestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn launch_two_seat_review(root: &Path) -> String {
        fs::create_dir_all(root.join("tables")).unwrap();
        fs::write(root.join("tables/table2.md"), "| v3 |\n").unwrap();
        let out = claim_and_prepare_review_launch_at(ReviewLaunchApprovalInputDto {
            project_root: root.to_string_lossy().into_owned(),
            workspace_dir: None,
            proposal_id: "p51".into(),
            revision: 1,
            origin_conversation_id: "main-7".into(),
            origin_turn_id: Some("turn-21".into()),
            source: "desktop".into(),
            question: "核查表 2 归因与显著性结论".into(),
            access_scope: "selected_excerpts".into(),
            input_versions: vec![ReviewMaterialVersionDto {
                path: "tables/table2.md".into(),
                range: Some("1-20".into()),
                approved_version: "v3".into(),
                current_version: Some("v3".into()),
                approved_sha256: None,
            }],
            seats: vec![
                ReviewLaunchSeatDto {
                    slot_id: "s1".into(),
                    role: "reviewer".into(),
                    alias: "原文核查席".into(),
                    tab_id: "tab-s1".into(),
                    run_id: None,
                    profile_id: Some("prof-1".into()),
                    agent_id: "claude-code".into(),
                    model: "claude-sonnet-4-5".into(),
                    permission: "discuss".into(),
                    can_read_whole_project: false,
                    supports_excerpt_isolation: true,
                    connection_submit_state: Some("ready".into()),
                },
                ReviewLaunchSeatDto {
                    slot_id: "s2".into(),
                    role: "reviewer".into(),
                    alias: "论证评审席".into(),
                    tab_id: "tab-s2".into(),
                    run_id: None,
                    profile_id: Some("prof-2".into()),
                    agent_id: "codex".into(),
                    model: "gpt-5.4".into(),
                    permission: "discuss".into(),
                    can_read_whole_project: false,
                    supports_excerpt_isolation: true,
                    connection_submit_state: Some("ready".into()),
                },
            ],
            max_rounds: Some(4),
            max_calls: 4,
            budget_boundary: ReviewBudgetBoundaryDto::default(),
            target_step: None,
        })
        .unwrap();
        assert!(out.acquired);
        out.review.unwrap().review_id
    }

    #[test]
    fn i11_restart_after_second_seat_receipt_lost_restores_first_seat_marks_second_pending_verify_with_zero_auto_resend() {
        let tmp = TempTestDir::new("i11");
        let root_str = tmp.path().to_string_lossy().into_owned();
        let review_id = launch_two_seat_review(tmp.path());

        // 第一席回执正常落盘，第二席回执丢失，随后应用重启（live_running_slot_ids 为空）
        let s1_res = record_attempt_gated_review_event_at(AttemptGatedReviewEventInputDto {
            project_root: root_str.clone(),
            review_id: review_id.clone(),
            slot_id: "s1".into(),
            attempt: 1,
            kind: "reply".into(),
            text: "表 2 第 3 行过电位归因需要补充对照样本容量。".into(),
            reason: None,
        })
        .unwrap();
        assert_eq!(s1_res.verdict, "accepted");

        let report = reconcile_review_execution_at(ReviewReconciliationInputDto {
            project_root: root_str,
            review_id,
            scheduler_signal: "restarted".into(),
            live_running_slot_ids: Vec::new(),
            persistence_failed_slot_ids: Vec::new(),
        })
        .unwrap();

        assert_eq!(report.overall_state, "pending_verify");
        assert_eq!(report.status_badge, "结果待核对");
        assert!(!report.can_claim_all_completed);
        assert!(report.round1_blind_isolated, "重启后仍恢复首轮盲审隔离");
        assert_eq!(report.auto_rerun_calls, 0, "I11：重启不自动补发任何计费请求");
        assert_eq!(
            report.association.as_ref().map(|a| a.origin_conversation_id.as_str()),
            Some("main-7")
        );
        assert_eq!(report.seats[0].reconciled_state, "persisted_submitted");
        assert_eq!(report.seats[1].reconciled_state, "pending_verify");
    }

    #[test]
    fn i12_single_seat_retry_increments_only_seat2_attempt_and_drops_stale_attempt_failure_event() {
        let tmp = TempTestDir::new("i12");
        let root_str = tmp.path().to_string_lossy().into_owned();
        let review_id = launch_two_seat_review(tmp.path());

        // 第一席保存，第二席 attempt=1 明确失败
        record_attempt_gated_review_event_at(AttemptGatedReviewEventInputDto {
            project_root: root_str.clone(),
            review_id: review_id.clone(),
            slot_id: "s1".into(),
            attempt: 1,
            kind: "reply".into(),
            text: "第一席正式核查意见：A 文献仅在酸性介质测得。".into(),
            reason: None,
        })
        .unwrap();
        record_attempt_gated_review_event_at(AttemptGatedReviewEventInputDto {
            project_root: root_str.clone(),
            review_id: review_id.clone(),
            slot_id: "s2".into(),
            attempt: 1,
            kind: "failed".into(),
            text: String::new(),
            reason: Some("连接网关 502".into()),
        })
        .unwrap();

        // 已成功的 s1 拒绝重试
        let s1_retry_err = retry_failed_review_seat_at(SingleSeatRetryInputDto {
            project_root: root_str.clone(),
            review_id: review_id.clone(),
            slot_id: "s1".into(),
        });
        assert!(s1_retry_err.is_err());

        // 批准仅重试第二席：s2 attempt 1 -> 2，新增 1 次专家调用（总调用 2 + 1 = 3）
        let retry_out = retry_failed_review_seat_at(SingleSeatRetryInputDto {
            project_root: root_str.clone(),
            review_id: review_id.clone(),
            slot_id: "s2".into(),
        })
        .unwrap();
        assert!(retry_out.armed);
        assert_eq!(retry_out.new_attempt, 2);
        assert_eq!(retry_out.additional_expert_calls, 1);

        // 第二席新尝试（attempt=2）先返回正式意见
        let new_reply = record_attempt_gated_review_event_at(AttemptGatedReviewEventInputDto {
            project_root: root_str.clone(),
            review_id: review_id.clone(),
            slot_id: "s2".into(),
            attempt: 2,
            kind: "reply".into(),
            text: "第二席重试正式意见：B 文献时长差异不支持单因素归因。".into(),
            reason: None,
        })
        .unwrap();
        assert_eq!(new_reply.verdict, "accepted");

        // 随后收到 attempt=1 的迟到旧失败事件 -> 严格丢弃，绝不覆盖 attempt=2 的新回复（I12）
        let stale_fail = record_attempt_gated_review_event_at(AttemptGatedReviewEventInputDto {
            project_root: root_str,
            review_id,
            slot_id: "s2".into(),
            attempt: 1,
            kind: "failed".into(),
            text: String::new(),
            reason: Some("旧尝试迟到超时".into()),
        })
        .unwrap();
        assert_eq!(stale_fail.verdict, "stale_attempt_ignored");
        assert_eq!(stale_fail.current_attempt, 2);
        assert_eq!(stale_fail.record.ledger[0].attempt, 1);
        assert_eq!(stale_fail.record.ledger[0].status, "submitted");
        assert_eq!(stale_fail.record.ledger[1].attempt, 2);
        assert_eq!(stale_fail.record.ledger[1].status, "submitted");
        assert!(stale_fail.record.ledger[1]
            .opinion_text
            .contains("第二席重试正式意见"));
    }

    #[test]
    fn i13_done_and_idle_when_second_seat_cannot_persist_marks_pending_verify_and_never_claims_all_complete() {
        let tmp = TempTestDir::new("i13");
        let root_str = tmp.path().to_string_lossy().into_owned();
        let review_id = launch_two_seat_review(tmp.path());

        record_attempt_gated_review_event_at(AttemptGatedReviewEventInputDto {
            project_root: root_str.clone(),
            review_id: review_id.clone(),
            slot_id: "s1".into(),
            attempt: 1,
            kind: "reply".into(),
            text: "第一席已落盘意见".into(),
            reason: None,
        })
        .unwrap();

        // 第二席无法持久化，但调度器先后发出 done 与 idle，重读磁盘不到第二席结果 -> 标结果待核对、不宣称全员完成、不再计费
        for sig in ["done", "idle"] {
            let report = reconcile_review_execution_at(ReviewReconciliationInputDto {
                project_root: root_str.clone(),
                review_id: review_id.clone(),
                scheduler_signal: sig.into(),
                live_running_slot_ids: Vec::new(),
                persistence_failed_slot_ids: vec!["s2".into()],
            })
            .unwrap();
            assert_eq!(report.overall_state, "pending_verify");
            assert_eq!(report.status_badge, "结果待核对");
            assert!(!report.can_claim_all_completed);
            assert_eq!(report.auto_rerun_calls, 0);
        }
    }

    #[test]
    fn i21_reopens_real_two_seat_ledger_without_resending_and_fails_closed_on_corruption() {
        let tmp = TempTestDir::new("i21");
        let root = tmp.path();
        let project_root = root.to_string_lossy().into_owned();
        let manuscript = root.join("manuscript.md");
        let original = "# 实验条件\n仅并列描述 A 和 B。\n";
        fs::write(&manuscript, original).unwrap();
        let review_id = launch_two_seat_review(root);
        for (slot_id, text) in [
            ("s1", "保留 A 页码和 B 图表。"),
            ("s2", "并列描述实验条件，不推断因果。"),
        ] {
            let receipt = record_attempt_gated_review_event_at(AttemptGatedReviewEventInputDto {
                project_root: project_root.clone(),
                review_id: review_id.clone(),
                slot_id: slot_id.into(),
                attempt: 1,
                kind: "reply".into(),
                text: text.into(),
                reason: None,
            })
            .unwrap();
            assert_eq!(receipt.verdict, "accepted");
        }
        let reopen = || {
            reconcile_review_execution_at(ReviewReconciliationInputDto {
                project_root: project_root.clone(),
                review_id: review_id.clone(),
                scheduler_signal: "restarted".into(),
                live_running_slot_ids: Vec::new(),
                persistence_failed_slot_ids: Vec::new(),
            })
            .unwrap()
        };
        let ledger = root.join(INDEPENDENT_REVIEWS_REL);
        let persisted = fs::read(&ledger).unwrap();
        let report = reopen();
        assert_eq!(report.overall_state, "awaiting_judgment");
        assert_eq!(report.auto_rerun_calls, 0);
        assert_eq!(report.seats.iter().filter(|seat| seat.has_persisted_opinion).count(), 2);
        assert_eq!(report.association.unwrap().origin_conversation_id, "main-7");
        assert_eq!(report.record.unwrap().ledger[1].opinion_text, "并列描述实验条件，不推断因果。");
        assert_eq!(fs::read(&ledger).unwrap(), persisted);

        fs::write(&ledger, &persisted[..persisted.len() / 2]).unwrap();
        let damaged = reopen();
        assert_eq!(damaged.overall_state, "pending_verify");
        assert!(!damaged.can_claim_all_completed);
        assert_eq!(damaged.auto_rerun_calls, 0);
        assert_eq!(fs::read(&ledger).unwrap(), &persisted[..persisted.len() / 2]);
        assert_eq!(fs::read_to_string(&manuscript).unwrap(), original);
    }

    #[test]
    fn v40_old_consult_link_reads_the_original_record_without_creating_directories() {
        let tmp = TempTestDir::new("v40-consult-link");
        let root = tmp.path();
        let missing = root.join("retired-project");
        let meta = crate::consult::Meta {
            id: "old-review-01".into(),
            title: "大纲实验条件".into(),
            title_source: "user".into(),
            created_at: "2026-12-17T00:00:00Z".into(),
            question: "两组条件是否可比？".into(),
            materials: Vec::new(),
            members: Vec::new(),
            cross_rounds: 0,
            relay_limit: 0,
            read_root: None,
            read_label: None,
            step: Some("综述大纲".into()),
        };
        crate::consult::write_meta(root, &meta).unwrap();
        let file = crate::consult::dir_of(root).join("old-review-01.jsonl");
        let original = fs::read(&file).unwrap();
        assert_eq!(crate::consult::list_at(root)[0].id, meta.id);
        assert_eq!(crate::consult::read_at(root, &meta.id).unwrap().meta, meta);
        assert!(crate::consult::read_at(&missing, &meta.id).is_err());
        assert!(!missing.exists());
        assert_eq!(fs::read(&file).unwrap(), original);
    }
}
