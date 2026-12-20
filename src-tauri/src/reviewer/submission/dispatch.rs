//! 定稿逐席尝试、分批派发与位置对账。

use super::*;
use crate::reviewer::{parse_reviewer_findings_with_limit, profile_readonly_eligible, snapshot_worktree_hashes};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

pub(super) fn run(
    input: SubmissionInput,
    expected_revision: String,
    seat: SubmissionSeat,
    profile_id: String,
    model: String,
) -> Result<SubmissionStatus, String> {
    let scope = SubmissionScope::resolve(input)?;
    let snapshot = scope.snapshot()?;
    if snapshot.revision != expected_revision || snapshot.manuscript.trim().is_empty() {
        return Err("稿件或评审材料版本已变化，请刷新后确认".into());
    }
    let profiles = crate::profiles::ProfileStore::new()?.list()?;
    let profile = profiles.iter().find(|profile| profile.id == profile_id && !profile.slot_missing
        && profile.models.iter().any(|available| available == &model) && profile_readonly_eligible(profile, Some(&model)))
        .ok_or("指定连接或模型无法支持只读独立审阅")?;
    let model = model.trim().to_owned();
    let model_family =
        crate::desk_broker::review_integrity::infer_review_model_family(&profile.agent, &model);
    let papers = scope.project.join("papers").to_string_lossy().into_owned();
    run_at(
        &scope,
        snapshot,
        seat,
        model.clone(),
        model_family,
        |prompt| {
            let run_started = Arc::new(AtomicBool::new(false));
            let observed = Arc::clone(&run_started);
            let result = crate::ai::with_run_hook(
                Box::new(move |_| observed.store(true, Ordering::Relaxed)),
                || {
                    crate::ai::ai_inspect_readonly(
                        vec![profile.clone()],
                        Some(profile_id.clone()),
                        Some(model.clone()),
                        &scope.source,
                        std::slice::from_ref(&papers),
                        prompt,
                        None,
                        None,
                        None,
                        &[],
                    )
                },
            );
            (result, run_started.load(Ordering::Relaxed))
        },
    )
}

pub(super) fn run_at(
    scope: &SubmissionScope,
    snapshot: SubmissionSnapshot,
    seat: SubmissionSeat,
    model: String,
    model_family: String,
    mut inspect: impl FnMut(String) -> (Result<String, String>, bool),
) -> Result<SubmissionStatus, String> {
    let expected_revision = &snapshot.revision;
    let before = snapshot_worktree_hashes(&scope.source);
    let mut report = SubmissionReport {
        report_id: uuid::Uuid::new_v4().simple().to_string(),
        seat,
        revision: snapshot.revision.clone(),
        model,
        model_family,
        readonly_verified: false,
        state: "pending_verify".into(),
        created_at: now_iso(),
        summary: String::new(),
        findings: Vec::new(),
    };
    let (round, previous) = scope.round_with_basis(&snapshot.revision)?;
    let has_prior_baseline = !previous.claims.is_empty();
    let (_, changed, _) = previous_claims(&previous, &snapshot);
    let mut priority = changed;
    priority.extend(revision_edits::check_prior_edits(&round, &snapshot).0);
    priority.extend(strengthened_locations(snapshot.texts.get(DRAFT).and_then(|text| text.as_deref()).unwrap_or(""), &snapshot.manuscript));
    priority.sort();
    priority.dedup();
    scope.update_round(&snapshot, |round| {
        if let Some(previous) = round.reports.get(&seat) {
            if retry_keeps_findings(round, previous, &report)? {
                report.findings.clone_from(&previous.findings);
                report.readonly_verified = previous.readonly_verified;
            }
            round.previous_attempts.push(previous.clone());
        }
        round.reports.insert(seat, report.clone());
        Ok(())
    })?;
    let remaining = missing_submission_positions(&priority, &report.findings);
    let batches: Vec<_> = if priority.is_empty() && report.findings.is_empty() {
        vec![&[][..]]
    } else {
        remaining.chunks(20).collect()
    };
    for batch in batches {
        if &scope.snapshot()?.revision != expected_revision
            || snapshot_worktree_hashes(&scope.source) != before
        {
            report.state = "failed".into();
            report.summary = "派发前发现材料换版，已暂停剩余批次。".into();
            save_submission_attempt(scope, &snapshot, &report, None)?;
            return evaluate(scope, scope.snapshot()?);
        }
        let scope_instruction = if batch.is_empty() {
            "请通读全文逐条核对；若通读全文已核对且确无问题，请明确回复「已核对全文，未发现问题」。".to_string()
        } else if !has_prior_baseline {
            format!(
                "当前为首轮全稿审阅，请通读全文并逐一核对下列待复审位置（即使原文支持也单独回执），其他段落如发现 [P0]/[P1] 问题也必须一并列出。待复审位置：{}。",
                batch.join("、")
            )
        } else {
            format!(
                "逐一核对本批位置，即使原文支持也单独回执；若在上下文中发现其他段落的 [P0]/[P1] 问题也请一并列出。待复审位置：{}。",
                batch.join("、")
            )
        };
        let prompt = format!(
            "你正在独立只读审阅综述步骤「{}」的 {}。{}只读取必要材料，不修改任何文件。逐条用 [P0]、[P1] 或 [P2] 开头，接 [相对路径:行号]，给出原句、原文依据、影响及建议。{}不要判断可投稿。",
            scope.step_name, snapshot.manuscript_path, seat.scope(), scope_instruction
        );
        let (result, run_started) =
            crate::direct_llm::with_single_gateway_delivery(|| inspect(prompt));
        let result = match result {
            Err(reason) if reason == crate::ai::EMPTY_REPLY_ERROR => Ok(String::new()),
            result => result,
        };
        let current = scope.snapshot()?;
        let verified = &current.revision == expected_revision
            && snapshot_worktree_hashes(&scope.source) == before;
        match result {
            Ok(raw) if verified && !raw.trim().is_empty() => {
                let clean = redact_sensitive_text(&raw);
                let prev_len = report.findings.len();
                let structured = collect_submission_findings(&mut report, batch, &clean);
                if structured == 0 {
                    report.findings.truncate(prev_len);
                    if let Err((bad_state, msg)) = classify_zero_finding_reply(&clean) {
                        report.state = bad_state.into();
                        report.readonly_verified = !report.findings.is_empty() && report.readonly_verified;
                        report.summary = format!(
                            "{msg} 原回复摘要：{}",
                            clean.chars().take(400).collect::<String>()
                        );
                        save_submission_attempt(scope, &snapshot, &report, Some(clean))?;
                        return evaluate(scope, current);
                    }
                }
                report.readonly_verified = true;
                report.summary = clean.chars().take(6000).collect();
                save_submission_attempt(scope, &snapshot, &report, Some(clean))?;
            }
            Ok(raw) => {
                report.state = if verified { "failed" } else { "pending_verify" }.into();
                report.summary = if verified {
                    "该批次未收到正文，可以重试此席。"
                } else {
                    "审阅期间材料发生变化，请核对原请求。"
                }
                .into();
                save_submission_attempt(
                    scope,
                    &snapshot,
                    &report,
                    Some(redact_sensitive_text(&raw)),
                )?;
                return evaluate(scope, current);
            }
            Err(reason) => {
                let detail: String = redact_sensitive_text(&reason).chars().take(500).collect();
                if !run_started || reason.starts_with(crate::direct_llm::GATEWAY_BEFORE_SEND) {
                    report.state = "failed".into();
                    report.summary = format!("本批未开始派发，可以重试此席。{detail}");
                } else {
                    report.summary = format!("请求结果待核对。{detail}");
                }
                save_submission_attempt(scope, &snapshot, &report, None)?;
                return evaluate(scope, current);
            }
        }
    }
    let missing = missing_submission_positions(&priority, &report.findings);
    if missing.is_empty() {
        report.state = "completed".into();
    } else {
        report.state = "incomplete".into();
        report.summary = format!("已核对 {}/{} 处。待补：{}", priority.len() - missing.len(), priority.len(), missing.join("、"));
    }
    save_submission_attempt(scope, &snapshot, &report, None)?;
    evaluate(scope, scope.snapshot()?)
}

pub(super) fn mark_pending_seat_unreceived(
    input: SubmissionInput,
    expected_revision: String,
    seat: SubmissionSeat,
) -> Result<SubmissionStatus, String> {
    let scope = SubmissionScope::resolve(input)?;
    mark_pending_seat_unreceived_at(&scope, &expected_revision, seat)
}

pub(super) fn mark_pending_seat_unreceived_at(
    scope: &SubmissionScope,
    expected_revision: &str,
    seat: SubmissionSeat,
) -> Result<SubmissionStatus, String> {
    let snapshot = scope.snapshot()?;
    if snapshot.revision != expected_revision {
        return Err("材料版本已变化，请刷新后再核对席位状态".into());
    }
    scope.update_round(&snapshot, |round| {
        let report = round
            .reports
            .get_mut(&seat)
            .ok_or_else(|| "该席暂无待核对的审阅记录".to_string())?;
        if report.state != "pending_verify" {
            return Err("仅滞留在「请求待核对」的席位可显式标为未收到".into());
        }
        report.state = "failed".into();
        report.summary = if report.findings.is_empty() {
            "作者已核实未收到回执，可重试本席。".into()
        } else {
            format!("作者已核实后续批次未收到回执（已保留前 {} 条意见），可继续仅补跑剩余批次。", report.findings.len())
        };
        Ok(())
    })?;
    evaluate(scope, snapshot)
}

pub(super) fn retry_keeps_findings(
    round: &ReviewRound,
    previous: &SubmissionReport,
    next: &SubmissionReport,
) -> Result<bool, String> {
    if matches!(previous.state.as_str(), "failed" | "incomplete") {
        if !previous.findings.is_empty() && previous.model != next.model {
            return Err("该席已有有效意见，请继续用原模型补齐缺项".into());
        }
        return Ok(!previous.findings.is_empty());
    }
    // 同模型自查允许替换任一席（证据席或论证席），保留另一席意见并要求与另一席不同模型族。
    if previous.state == "completed" && previous.readonly_verified {
        let other_seat = match previous.seat {
            SubmissionSeat::Evidence => SubmissionSeat::Argument,
            SubmissionSeat::Argument => SubmissionSeat::Evidence,
        };
        if let Some(other) = round.reports.get(&other_seat).filter(|report| {
            report.state == "completed" && report.readonly_verified && same_model(previous, report)
        }) {
            return if same_model(other, next) {
                Err("请选择与另一评审席不同模型族的模型".into())
            } else {
                Ok(false)
            };
        }
    }
    Err("该席已有完整回执或待核对请求，不会重复启动".into())
}

fn normalize_submission_position(location: &str) -> Option<String> {
    let (path, line) = location.rsplit_once(':')?;
    let start_part = line.trim().split(['-', '–', '—']).next()?.trim();
    let number = start_part.trim_start_matches(['L', 'l']).parse::<usize>().ok()?;
    (number > 0).then(|| format!("{}:{number}", path.trim().replace('\\', "/")))
}

pub(super) fn missing_submission_positions(required: &[String], findings: &[SubmissionFinding]) -> Vec<String> {
    let covered: BTreeSet<_> = findings.iter().filter_map(|finding| finding.location.as_deref()).collect();
    required.iter().filter(|position| !covered.contains(position.as_str())).cloned().collect()
}

fn classify_zero_finding_reply(raw: &str) -> Result<(), (&'static str, &'static str)> {
    let lower = raw.to_ascii_lowercase();
    const REFUSAL_MARKERS: &[&str] = &[
        "无法审阅", "无法完成审阅", "无法阅读", "无法访问", "无法读取", "无法核对",
        "未能读取", "无法查看", "看不到", "没有权限", "拒绝审阅",
        "cannot review", "unable to review", "cannot access", "unable to read", "cannot read",
    ];
    if REFUSAL_MARKERS.iter().any(|m| raw.contains(m) || lower.contains(m)) {
        return Err((
            "failed",
            "该席返回无法审阅或未能读取稿件，未计入有效独立意见，请检查材料或重试此席。",
        ));
    }
    const CLEAN_MARKERS: &[&str] = &[
        "已核对全文，未发现问题", "已核对，未发现问题", "未发现问题", "未发现实质问题",
        "未发现阻塞", "无阻塞项", "无明显问题", "均与原文一致",
        "no issues found", "no findings", "no blocking issues",
    ];
    if CLEAN_MARKERS.iter().any(|m| raw.contains(m) || lower.contains(m)) {
        return Ok(());
    }
    Err((
        "incomplete",
        "该席未返回可解析的结构化意见或明确的「已核对无问题」结论，未计入有效独立意见，可重试此席。",
    ))
}

pub(super) fn collect_submission_findings(report: &mut SubmissionReport, batch: &[String], raw: &str) -> usize {
    let mut structured = 0usize;
    for finding in parse_reviewer_findings_with_limit(raw, usize::MAX) {
        let location = finding.location.as_deref().and_then(normalize_submission_position);
        let is_blocking = matches!(finding.priority.as_deref(), Some("P0" | "P1"));
        if !batch.is_empty()
            && (finding.priority.is_none()
                || (!is_blocking && !location.as_ref().is_some_and(|at| batch.contains(at))))
        {
            continue;
        }
        if finding.priority.is_some() || location.is_some() {
            structured += 1;
        }
        if report.findings.iter().any(|item| item.location == location && item.note == finding.note && item.priority == finding.priority) {
            continue;
        }
        report.findings.push(SubmissionFinding {
            finding_id: format!("{}-{}", report.report_id, report.findings.len()),
            location,
            note: finding.note,
            priority: finding.priority,
        });
    }
    structured
}

fn save_submission_attempt(scope: &SubmissionScope, snapshot: &SubmissionSnapshot, report: &SubmissionReport, raw: Option<String>) -> Result<(), String> {
    scope.update_round(snapshot, |round| {
        let stored = round.reports.get_mut(&report.seat).filter(|item| item.report_id == report.report_id)
            .ok_or("独立审阅尝试已变化")?;
        stored.clone_from(report);
        if let Some(raw) = raw {
            round.raw_receipts.entry(report.report_id.clone()).or_default().push(raw);
        }
        Ok(())
    })
}
