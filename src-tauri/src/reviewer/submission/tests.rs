use super::dispatch::{
    collect_submission_findings, missing_submission_positions, retry_keeps_findings, run_at,
};
use super::*;

struct TempScope(PathBuf);

impl TempScope {
    fn new() -> (Self, SubmissionScope) {
        let root = std::env::temp_dir().join(format!("mesa-submission-{}", uuid::Uuid::new_v4()));
        let source = root.join("candidate");
        for folder in ["manuscript", "notes", "papers", "submission", "output"] {
            fs::create_dir_all(source.join(folder)).unwrap();
        }
        (
            Self(root.clone()),
            SubmissionScope {
                project: source.clone(),
                source,
                record_dir: root.join("protected"),
                step_name: "润色与定稿".into(),
            },
        )
    }
}

impl Drop for TempScope {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn completed(seat: SubmissionSeat, model: &str, revision: &str) -> SubmissionReport {
    SubmissionReport {
        report_id: format!("test-{seat:?}"),
        seat,
        revision: revision.into(),
        model: model.into(),
        model_family: String::new(),
        readonly_verified: true,
        state: "completed".into(),
        created_at: "2026-06-01T10:00:00Z".into(),
        summary: String::new(),
        findings: vec![SubmissionFinding {
            finding_id: format!("finding-{seat:?}"),
            location: Some("manuscript/review-final.md:1".into()),
            note: "核对原句".into(),
            priority: Some("P1".into()),
        }],
    }
}

#[test]
fn submission_retries_only_failed_or_incomplete_seats_and_replaces_same_model_evidence() {
    let mut round = ReviewRound::default();
    let argument = completed(SubmissionSeat::Argument, "model-a", "r1");
    let mut evidence = completed(SubmissionSeat::Evidence, "model-a", "r1");
    let mut next = completed(SubmissionSeat::Evidence, "model-b", "r1");
    round.reports.insert(SubmissionSeat::Argument, argument.clone());

    assert!(retry_keeps_findings(&round, &argument, &next).is_err());
    assert!(!retry_keeps_findings(&round, &evidence, &next).unwrap());
    next.model = "model-a".into();
    assert!(retry_keeps_findings(&round, &evidence, &next).is_err());

    evidence.state = "pending_verify".into();
    assert!(retry_keeps_findings(&round, &evidence, &next).is_err());
    evidence.state = "incomplete".into();
    assert!(retry_keeps_findings(&round, &evidence, &next).unwrap());
    next.model = "model-b".into();
    assert!(retry_keeps_findings(&round, &evidence, &next).is_err());

    evidence.state = "failed".into();
    evidence.findings.clear();
    assert!(!retry_keeps_findings(&round, &evidence, &next).unwrap());
}

#[test]
fn a10_submission_reopens_after_partial_batches_without_replaying_completed_work() {
    use crate::direct_llm::DirectTarget;
    use std::time::Duration;

    let (_temp, scope) = TempScope::new();
    let draft = "可能降低给定条件下的阻抗 [@source2026]。\n".repeat(31);
    let final_text = "证实降低给定条件下的阻抗 [@source2026]。\n".repeat(31);
    fs::write(scope.source.join(DRAFT), &draft).unwrap();
    fs::write(scope.source.join(FINAL), &final_text).unwrap();
    let revision = scope.snapshot().unwrap().revision;

    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let profile: crate::profiles::Profile = serde_json::from_value(serde_json::json!({
        "id": "submission-fixture", "agent": "qwen", "name": "合成定稿连接",
        "noAuth": true, "hasKey": false,
        "baseUrl": format!("http://{}", server.server_addr().to_ip().unwrap()),
        "models": ["gpt-5-mini", "gpt-4.1-mini"]
    })).unwrap();
    let target = crate::direct_llm::target_from_profile(&profile, Some("gpt-5-mini"), None, false)
        .unwrap().unwrap();
    let alternative = crate::direct_llm::target_from_profile(&profile, Some("gpt-4.1-mini"), None, false)
        .unwrap().unwrap();
    let offline = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let unreachable = DirectTarget {
        base_url: format!("http://{}", offline.local_addr().unwrap()),
        ..target.clone()
    };
    drop(offline);
    let provider = std::thread::spawn(move || {
        let mut recorded = Vec::new();
        for index in 0..6 {
            let mut request = server
                .recv_timeout(Duration::from_secs(20))
                .unwrap()
                .unwrap();
            let request_body: serde_json::Value = serde_json::from_reader(request.as_reader()).unwrap();
            let messages = request_body["messages"].as_array().unwrap();
            let prompt = messages.last().unwrap()["content"].as_str().unwrap();
            let model = request_body["model"].as_str().unwrap();
            assert_eq!(model, if index == 5 { "gpt-4.1-mini" } else { "gpt-5-mini" });
            let positions: Vec<_> = prompt
                .split_once("待复审位置：")
                .unwrap()
                .1
                .split_once('。')
                .unwrap()
                .0
                .split('、')
                .map(str::to_string)
                .collect();
            let body = if index == 2 {
                String::new()
            } else {
                positions
                    .iter()
                    .map(|at| format!("[P2] [{at}] 合成回执"))
                    .collect::<Vec<_>>()
                    .join("\n")
            };
            recorded.push(positions);
            if index == 5 {
                drop(request.into_writer());
            } else {
                let body = serde_json::json!({
                    "model": model,
                    "choices": [{"message": {"role": "assistant", "content": body}, "finish_reason": "stop"}]
                }).to_string();
                request
                    .respond(tiny_http::Response::from_string(body).with_header(
                        tiny_http::Header::from_bytes("Content-Type", "application/json").unwrap(),
                    ))
                    .unwrap();
            }
        }
        recorded
    });
    let send = |target: &DirectTarget, prompt| {
        let started = std::cell::Cell::new(false);
        let result = crate::direct_agent::run_direct_readonly_inspect(
            target, &scope.source, &[], prompt, &[],
            Duration::from_secs(10), Duration::from_secs(10), None,
            |_| started.set(true),
        ).map(|(text, _)| text);
        assert!(started.get());
        (result, started.get())
    };
    let run = |scope: &SubmissionScope,
               seat,
               model: &str,
               inspect: &mut dyn FnMut(String) -> (Result<String, String>, bool)| {
        run_at(
            scope,
            scope.snapshot().unwrap(),
            seat,
            model.to_string(),
            model.to_string(),
            inspect,
        )
    };
    let reopened = || SubmissionScope {
        source: scope.source.clone(),
        project: scope.project.clone(),
        record_dir: scope.record_dir.clone(),
        step_name: scope.step_name.clone(),
    };
    let argument = run(
        &scope,
        SubmissionSeat::Argument,
        &target.model,
        &mut |prompt| send(&target, prompt),
    )
    .unwrap();
    assert_eq!(argument.reports[0].findings.len(), 31);
    let first_id = argument.reports[0].report_id.clone();
    let empty = run(
        &scope,
        SubmissionSeat::Evidence,
        &target.model,
        &mut |prompt| send(&target, prompt),
    )
    .unwrap();
    assert!(empty
        .reports
        .iter()
        .any(|report| report.seat == SubmissionSeat::Evidence && report.state == "failed"));
    let mut attempted = 0;
    let failed = run(
        &reopened(),
        SubmissionSeat::Evidence,
        &target.model,
        &mut |prompt| {
            attempted += 1;
            if attempted == 2 {
                send(&unreachable, prompt)
            } else {
                send(&target, prompt)
            }
        },
    )
    .unwrap();
    let evidence = failed
        .reports
        .iter()
        .find(|report| report.seat == SubmissionSeat::Evidence)
        .unwrap();
    assert_eq!(evidence.state, "failed");
    assert_eq!(evidence.findings.len(), 20);

    let completed = run(
        &reopened(),
        SubmissionSeat::Evidence,
        &target.model,
        &mut |prompt| send(&target, prompt),
    )
    .unwrap();
    assert_eq!(completed.reports[0].report_id, first_id);
    assert_eq!(completed.reports[1].findings.len(), 31);
    let dropped = run(
        &reopened(),
        SubmissionSeat::Evidence,
        &alternative.model,
        &mut |prompt| send(&alternative, prompt),
    )
    .unwrap();
    assert_eq!(dropped.reports[1].state, "pending_verify");
    let after_restart = reopened();
    let outcome = run(
        &after_restart,
        SubmissionSeat::Evidence,
        &alternative.model,
        &mut |_| panic!("待核对不能重复发送"),
    );
    assert!(outcome.unwrap_err().contains("待核对"));
    let persisted = after_restart.read_round(&revision).unwrap();
    assert_eq!(
        persisted.reports[&SubmissionSeat::Argument].report_id,
        first_id
    );
    assert_eq!(persisted.previous_attempts.len(), 3);
    assert_eq!(persisted.previous_attempts[1].findings.len(), 20);
    assert_eq!(persisted.previous_attempts[2].findings.len(), 31);
    assert_eq!(scope.snapshot().unwrap().revision, revision);
    assert_eq!(
        fs::read_to_string(scope.source.join(FINAL)).unwrap(),
        final_text
    );
    let requests = provider.join().unwrap();
    assert_eq!(requests[0], requests[3]);
    assert_eq!(requests[1], requests[4]);
    assert_eq!(requests[4].len(), 11);
}

#[test]
fn submission_batches_keep_all_positions_and_avoid_duplicate_or_missing_receipts() {
    for count in [0, 30, 31, 100, 101] {
        let positions: Vec<_> = (1..=count).map(|line| format!("{FINAL}:{line}")).collect();
        let mut report = completed(SubmissionSeat::Evidence, "fixture", "r1");
        report.findings.clear();
        for batch in positions.chunks(20).rev() {
            let raw = batch.iter().rev().filter(|position| !position.ends_with(":31"))
                .map(|position| format!("[P1] [{position}] 合成意见：核对这处引文"))
                .collect::<Vec<_>>().join("\n");
            collect_submission_findings(&mut report, batch, &raw);
            collect_submission_findings(&mut report, batch, &raw);
        }
        let missing = missing_submission_positions(&positions, &report.findings);
        assert_eq!(missing, if count >= 31 { vec![format!("{FINAL}:31")] } else { Vec::new() });
        assert_eq!(report.findings.len(), count - missing.len());
        if let Some(position) = missing.first() {
            collect_submission_findings(&mut report, &missing, &format!("[P2] [{position}] 合成意见：缺项已核对"));
        }
        assert!(missing_submission_positions(&positions, &report.findings).is_empty());
        assert_eq!(report.findings.len(), count);
    }
}

#[test]
fn submission_status_binds_real_inputs_and_keeps_absent_or_same_model_partial() {
    let (_temp, scope) = TempScope::new();
    fs::write(
        scope.source.join(DRAFT),
        "可能降低给定条件下的阻抗 [@source2026].\n",
    )
    .unwrap();
    fs::write(
        scope.source.join(FINAL),
        "证实降低给定条件下的阻抗 [@source2026].\n",
    )
    .unwrap();
    fs::write(
        scope.source.join(BIB),
        "@article{source2026,\n title={Test source}}\n",
    )
    .unwrap();
    fs::write(
        scope.source.join(INCLUDED),
        r#"{"items":[{"id":"paper-a","decision":"include","pdf":"papers/source.pdf"}]}"#,
    )
    .unwrap();
    fs::write(
        scope.source.join("papers/source.pdf"),
        b"%PDF-synthetic source",
    )
    .unwrap();
    fs::write(
        scope.source.join(NOTES),
        r#"{"papers":[{"id":"paper-a","bibKey":"source2026","fulltextStatus":"full-text"}]}"#,
    )
    .unwrap();
    fs::write(scope.source.join(EVIDENCE), r#"{"quotes":[{"id":"Q001","location":"manuscript/review-final.md:1","key":"source2026","quote":"Raw source quote","page":2}]}"#).unwrap();
    let initial = scope.snapshot().unwrap();
    let rev = initial.revision.clone();
    let none = evaluate(&scope, initial).unwrap();
    assert_eq!(none.status, "missing");
    assert_eq!(
        none.affected_locations,
        vec!["manuscript/review-final.md:1"]
    );
    assert!(none.blockers.iter().any(|line| line.contains("K12")));
    assert!(none.blockers.iter().any(|line| line.contains("作者声明")));
    assert!(none.blockers.iter().any(|line| line.contains("导出缺失")));
    assert_eq!(evidence_locations(&scope.snapshot().unwrap()).len(), 1);
    assert!(none.blockers.iter().any(|line| line.contains("核心证据")));

    scope
        .update_round(&scope.snapshot().unwrap(), |round| {
            round.reports.insert(
                SubmissionSeat::Argument,
                completed(SubmissionSeat::Argument, "model-a", &rev),
            );
            Ok(())
        })
        .unwrap();
    assert_eq!(
        evaluate(&scope, scope.snapshot().unwrap()).unwrap().status,
        "partial"
    );
    scope
        .update_round(&scope.snapshot().unwrap(), |round| {
            round.reports.insert(
                SubmissionSeat::Evidence,
                completed(SubmissionSeat::Evidence, "MODEL-A", &rev),
            );
            let finding_id = "finding-Argument".to_string();
            round.decisions.insert(
                finding_id.clone(),
                SubmissionDecision {
                    finding_id,
                    action: SubmissionAction::Retain,
                    note: "理由".into(),
                    at: now_iso(),
                },
            );
            Ok(())
        })
        .unwrap();
    let both = evaluate(&scope, scope.snapshot().unwrap()).unwrap();
    assert_eq!(both.status, "self_check");
    assert_eq!(both.decisions.len(), 1);
    fs::write(
        scope.source.join("papers/source.pdf"),
        b"%PDF-synthetic changed",
    )
    .unwrap();
    let changed = evaluate(&scope, scope.snapshot().unwrap()).unwrap();
    assert_ne!(changed.revision, rev);
    assert!(changed.decisions.is_empty());
    assert_eq!(scope.read_round(&rev).unwrap().decisions.len(), 1);
}

#[test]
fn submission_claims_ignore_unchanged_or_explicitly_negated_strength() {
    let before = "该条件下可能降低电极的界面阻抗 [@source]。\n另一数据证实背景现象。";
    let after = "该条件下证实降低电极的界面阻抗 [@source]。\n另一数据证实背景现象。\n这些研究仍不足以证明降低电极的界面阻抗 [@source]。";
    assert_eq!(
        strengthened_locations(before, after),
        vec!["manuscript/review-final.md:1"]
    );
    assert_eq!(
        strengthened_locations(before, "证实回答另一实验问题 [@other]。"),
        Vec::<String>::new()
    );
    assert!(!declarations_complete("## Authors\n待填\n## Funding\n无\n## Conflicts of interest\n无\n## Author contributions (CRediT)\n甲\n## AI use declaration\n无"));
}

#[test]
fn added_c_only_targets_its_claim_and_preserves_old_decision_location() {
    let (_temp, scope) = TempScope::new();
    fs::write(
        scope.source.join(FINAL),
        "# 方法\n原来方法 [@source2026]。\n# 结果\n条件受限 [@source2026]。\n",
    )
    .unwrap();
    let before = scope.snapshot().unwrap();
    scope
        .update_round(&before, |round| {
            for (seat, model) in [
                (SubmissionSeat::Argument, "a"),
                (SubmissionSeat::Evidence, "b"),
            ] {
                let mut report = completed(seat, model, &before.revision);
                let finding = &mut report.findings[0];
                finding.location = Some(format!(
                    "{FINAL}:{}",
                    if seat == SubmissionSeat::Argument {
                        2
                    } else {
                        4
                    }
                ));
                round.decisions.insert(
                    finding.finding_id.clone(),
                    SubmissionDecision {
                        finding_id: finding.finding_id.clone(),
                        action: SubmissionAction::Retain,
                        note: "原证据保留".into(),
                        at: now_iso(),
                    },
                );
                round.reports.insert(seat, report);
            }
            Ok(())
        })
        .unwrap();
    fs::write(scope.source.join("papers/c.pdf"), b"%PDF-1.7 synthetic C").unwrap();
    fs::write(
        scope.source.join(INCLUDED),
        r#"[{"id":"C","bibKey":"sourceC2026","decision":"included","pdf":"papers/c.pdf"}]"#,
    )
    .unwrap();
    fs::write(
        scope.source.join(FINAL),
        "\n# 方法\n原来方法 [@source2026]。\n# 结果\n条件受限 [@source2026; @sourceC2026]。\n",
    )
    .unwrap();
    let current = evaluate(&scope, scope.snapshot().unwrap()).unwrap();
    assert_eq!(current.changed_locations, vec![format!("{FINAL}:5")]);
    assert_eq!(current.retained_sections, vec!["方法"]);
    assert_eq!(
        current.retained_reports[0].findings[0].location.as_deref(),
        Some("manuscript/review-final.md:3")
    );
    assert_eq!(current.retained_decisions.len(), 1);
    assert!(current.reports.is_empty());
    assert!(current.decisions.is_empty());
    assert_eq!(
        scope.read_round(&before.revision).unwrap().decisions.len(),
        2
    );
}

#[test]
fn modified_blocker_survives_unrelated_edits_and_requires_local_evidence() {
    let (_temp, scope) = TempScope::new();
    let write = |text: &str| {
        fs::write(scope.source.join(FINAL), text).unwrap();
        scope.snapshot().unwrap()
    };
    let add_reports = |snapshot: &SubmissionSnapshot, action: Option<SubmissionAction>| {
        scope.update_round(snapshot, |round| {
            for (seat, model) in [(SubmissionSeat::Argument, "a"), (SubmissionSeat::Evidence, "b")] {
                let mut report = completed(seat, model, &snapshot.revision);
                report.findings[0].location = Some(format!("{FINAL}:3"));
                if seat == SubmissionSeat::Evidence {
                    if let Some(action) = action {
                        let id = report.findings[0].finding_id.clone();
                        round.decisions.insert(id.clone(), SubmissionDecision {
                            finding_id: id, action, note: "已逐句核对来源证据".into(), at: now_iso(),
                        });
                    }
                }
                round.reports.insert(seat, report);
            }
            Ok(())
        }).unwrap();
    };

    let original = write("# 综述\n原文证据位置\n只在室温下测量。\n复核条件\n另一个章节\n");
    add_reports(&original, Some(SubmissionAction::Modify));
    assert!(evaluate(&scope, original).unwrap().blockers.iter().any(|item| item.contains("仍待裁决、补证或落实改写")));

    let unrelated = write("# 综述\n原文证据位置\n只在室温下测量!\n复核条件\n无关章节改动\n");
    add_reports(&unrelated, Some(SubmissionAction::Accept));
    assert!(evaluate(&scope, unrelated).unwrap().blockers.iter().any(|item| item.contains("历史阻塞意见")));

    let edited = write("# 综述\n原文证据位置\n样本在 20 摄氏度和固定照明下测量。\n复核条件\n无关章节改动\n");
    let before = evaluate(&scope, scope.snapshot().unwrap()).unwrap();
    assert_eq!(before.changed_locations, vec![format!("{FINAL}:3")]);
    assert!(before.blockers.iter().any(|item| item.contains("历史阻塞意见")));
    add_reports(&edited, Some(SubmissionAction::Accept));
    let after = evaluate(&scope, edited).unwrap();
    assert!(!after.blockers.iter().any(|item| item.contains("历史阻塞意见")));

    let later = write("# 综述\n原文证据位置\n样本在 20 摄氏度和固定照明下测量。\n复核条件\n附注\n");
    assert!(scope.round_with_basis(&later.revision).unwrap().0.prior_edits.is_empty());
}

#[test]
fn k12_checks_permission_rows_instead_of_example_text() {
    let permitted =
        "待申请是状态选项。\n| 图 | 来源 | 状态 |\n|---|---|---|\n| 1 | 原图 | 已获许可 |";
    assert!(evidence::permits_complete(permitted, true));
    assert!(!evidence::permits_complete(
        &permitted.replace("已获许可", "已申请"),
        true
    ));
    assert!(!evidence::permits_complete(
        "| — | 没有拼图记录 | 无需申请 |",
        true
    ));
    assert!(evidence::permits_complete(
        "| — | 没有拼图记录 | 无需申请 |",
        false
    ));
}

#[test]
fn r46_multiline_rewrite_accept_without_note_and_vanished_line_recovery() {
    let (_temp, scope) = TempScope::new();
    let write = |text: &str| {
        fs::write(scope.source.join(FINAL), text).unwrap();
        scope.snapshot().unwrap()
    };
    let add_reports = |snapshot: &SubmissionSnapshot, loc_line: usize, action: Option<SubmissionAction>, note: &str| {
        scope
            .update_round(snapshot, |round| {
                for (seat, model) in [(SubmissionSeat::Argument, "a"), (SubmissionSeat::Evidence, "b")] {
                    let mut report = completed(seat, model, &snapshot.revision);
                    report.findings[0].location = Some(format!("{FINAL}:{loc_line}"));
                    if seat == SubmissionSeat::Evidence {
                        if let Some(action) = action {
                            let id = report.findings[0].finding_id.clone();
                            round.decisions.insert(
                                id.clone(),
                                SubmissionDecision {
                                    finding_id: id,
                                    action,
                                    note: note.into(),
                                    at: now_iso(),
                                },
                            );
                        }
                    }
                    round.reports.insert(seat, report);
                }
                Ok(())
            })
            .unwrap();
    };

    // 1. 拆写成多行且原句已改写：允许空说明 Accept 清除阻塞（R46）
    let orig = write("# 综述\n前文锚点\n只在室温下测量。\n后文锚点\n");
    add_reports(&orig, 3, Some(SubmissionAction::Modify), "拆句补充条件");

    let split_unchanged = write("# 综述\n前文锚点\n只在室温下测量。\n顺带补充一句。\n后文锚点\n");
    add_reports(&split_unchanged, 3, Some(SubmissionAction::Accept), "");
    assert!(evaluate(&scope, split_unchanged)
        .unwrap()
        .blockers
        .iter()
        .any(|b| b.contains("历史阻塞意见")));

    let split_rewritten = write("# 综述\n前文锚点\n样本在 20 摄氏度下测量。\n同时控制了照明条件。\n后文锚点\n");
    add_reports(&split_rewritten, 3, Some(SubmissionAction::Accept), "");
    assert!(!evaluate(&scope, split_rewritten)
        .unwrap()
        .blockers
        .iter()
        .any(|b| b.contains("历史阻塞意见")));

    // 2. 整段重构（原句与邻行均消失）：未重审前仍阻塞，新版独立双席复核且全部 P0/P1 裁决后可解除（不永久死锁）
    let v2 = write("# 新版\n甲行\n原句乙。\n丙行\n");
    add_reports(&v2, 3, Some(SubmissionAction::Modify), "整段重写");
    let refactored = write("# 重构后\n全新段落一。\n全新段落二。\n");
    assert!(evaluate(&scope, scope.snapshot().unwrap())
        .unwrap()
        .blockers
        .iter()
        .any(|b| b.contains("历史阻塞意见")));
    add_reports(&refactored, 2, Some(SubmissionAction::Accept), "");
    assert!(!evaluate(&scope, refactored)
        .unwrap()
        .blockers
        .iter()
        .any(|b| b.contains("历史阻塞意见")));
}

#[test]
fn r46_mark_pending_unreceived_swap_argument_seat_and_range_position() {
    let (_temp, scope) = TempScope::new();
    fs::write(scope.source.join(FINAL), "# 综述\n内容 [@source2026]。\n").unwrap();
    let snap = scope.snapshot().unwrap();

    // 1. pending_verify 显式标为未收到后保留既有 findings 且允许重试
    scope
        .update_round(&snap, |round| {
            let mut ev = completed(SubmissionSeat::Evidence, "model-b", &snap.revision);
            ev.state = "pending_verify".into();
            round.reports.insert(SubmissionSeat::Evidence, ev);
            Ok(())
        })
        .unwrap();
    let after = dispatch::mark_pending_seat_unreceived_at(
        &scope,
        &snap.revision,
        SubmissionSeat::Evidence,
    )
    .unwrap();
    let ev = after
        .reports
        .iter()
        .find(|r| r.seat == SubmissionSeat::Evidence)
        .unwrap();
    assert_eq!(ev.state, "failed");
    assert_eq!(ev.findings.len(), 1);

    // 2. 同模型自查允许替换 Argument 席（不仅限 Evidence 席）
    let mut round = ReviewRound::default();
    let arg = completed(SubmissionSeat::Argument, "model-a", "r1");
    let ev_same = completed(SubmissionSeat::Evidence, "model-a", "r1");
    let next_arg = completed(SubmissionSeat::Argument, "model-b", "r1");
    round.reports.insert(SubmissionSeat::Argument, arg.clone());
    round.reports.insert(SubmissionSeat::Evidence, ev_same);
    assert!(!retry_keeps_findings(&round, &arg, &next_arg).unwrap());

    // 3. 范围行号 :12-14（含 [] 与 () 两种包裹）应归约至起始行 :12
    let mut report = completed(SubmissionSeat::Evidence, "model-b", "r1");
    report.findings.clear();
    let batch = vec![format!("{FINAL}:12"), format!("{FINAL}:18")];
    collect_submission_findings(
        &mut report,
        &batch,
        &format!("- [P1] [{FINAL}:12-14] 方括号范围行号核对\n- [P1] ({FINAL}:18-20) 圆括号范围行号核对"),
    );
    assert_eq!(report.findings.len(), 2);
    assert_eq!(
        report.findings[0].location.as_deref(),
        Some("manuscript/review-final.md:12")
    );
    assert_eq!(
        report.findings[1].location.as_deref(),
        Some("manuscript/review-final.md:18")
    );
}

#[test]
fn r43_external_zotero_pdf_satisfies_submission_bibliography_sources() {
    let (_temp, scope) = TempScope::new();
    let ext_dir = scope.record_dir.join("zotero-storage");
    fs::create_dir_all(&ext_dir).unwrap();
    let ext_pdf = ext_dir.join("paper2026.pdf");
    fs::write(&ext_pdf, b"%PDF-1.7\nZotero linked\n%%EOF\n").unwrap();
    let ext_str = ext_pdf.to_string_lossy().to_string();
    fs::write(
        scope.project.join("papers/external-links.json"),
        serde_json::json!([{ "path": ext_str }]).to_string(),
    )
    .unwrap();
    fs::write(
        scope.source.join(INCLUDED),
        serde_json::json!([{
            "id": "z1",
            "bibKey": "zotero2026",
            "decision": "included",
            "pdf": ext_str,
        }])
        .to_string(),
    )
    .unwrap();
    fs::write(
        scope.source.join(FINAL),
        "# 结果\n支持结论 [@zotero2026]。\n",
    )
    .unwrap();
    let state = evaluate(&scope, scope.snapshot().unwrap()).unwrap();
    assert!(
        !state
            .blockers
            .iter()
            .any(|b| b.contains("zotero2026")),
        "已登记的 Zotero 外链 PDF 不应被误报为缺少原文或来源：{:?}",
        state.blockers
    );
}

#[test]
fn b07_refusal_or_unstructured_zero_findings_never_count_as_independent_review() {
    let (_temp, scope) = TempScope::new();
    let text = "本文回顾了非贵金属催化剂在碱性条件下的稳定性 [@source2026]。\n";
    fs::write(scope.source.join(DRAFT), text).unwrap();
    fs::write(scope.source.join(FINAL), text).unwrap();

    // 两席均回复「无法审阅」或无法读取稿件：绝不可标记 completed / independent
    let after_arg = run_at(
        &scope,
        scope.snapshot().unwrap(),
        SubmissionSeat::Argument,
        "model-a".into(),
        "family-a".into(),
        &mut |_| (Ok("无法审阅".into()), true),
    )
    .unwrap();
    assert_eq!(after_arg.reports[0].state, "failed");
    assert!(!after_arg.reports[0].readonly_verified);

    let after_ev = run_at(
        &scope,
        scope.snapshot().unwrap(),
        SubmissionSeat::Evidence,
        "model-b".into(),
        "family-b".into(),
        &mut |_| {
            (
                Ok("抱歉，当前没有访问权限，无法读取 manuscript/review-final.md，无法审阅。".into()),
                true,
            )
        },
    )
    .unwrap();
    assert_eq!(after_ev.status, "missing", "两席拒审不得显示已有两席独立意见");
    assert!(after_ev
        .reports
        .iter()
        .all(|r| r.state == "failed" && r.findings.is_empty()));

    // 无结构化意见且无明确无问题确认的敷衍回复记为 incomplete，仍允许重试
    let after_filler = run_at(
        &scope,
        scope.snapshot().unwrap(),
        SubmissionSeat::Argument,
        "model-a".into(),
        "family-a".into(),
        &mut |_| (Ok("好的，已收到你的请求。".into()), true),
    )
    .unwrap();
    let arg_rep = after_filler
        .reports
        .iter()
        .find(|r| r.seat == SubmissionSeat::Argument)
        .unwrap();
    assert_eq!(arg_rep.state, "incomplete");
    assert_eq!(after_filler.status, "missing");

    // 明确的「已核对全文，未发现问题」回执才允许计入有效无意见完成
    let after_clean_arg = run_at(
        &scope,
        scope.snapshot().unwrap(),
        SubmissionSeat::Argument,
        "model-a".into(),
        "family-a".into(),
        &mut |_| (Ok("已核对全文，未发现问题。".into()), true),
    )
    .unwrap();
    let after_clean_ev = run_at(
        &scope,
        scope.snapshot().unwrap(),
        SubmissionSeat::Evidence,
        "model-b".into(),
        "family-b".into(),
        &mut |_| (Ok("已核对全文，未发现问题。".into()), true),
    )
    .unwrap();
    assert_eq!(after_clean_arg.status, "partial");
    assert_eq!(after_clean_ev.status, "independent");
}

#[test]
fn b08_first_round_reviews_full_manuscript_and_preserves_out_of_batch_p0_p1_findings() {
    let (_temp, scope) = TempScope::new();
    fs::write(
        scope.source.join(DRAFT),
        "可能降低给定条件下的阻抗 [@source2026]。\n第二行原始数据声称提升 10 倍 [@source2026]。\n",
    )
    .unwrap();
    fs::write(
        scope.source.join(FINAL),
        "证实降低给定条件下的阻抗 [@source2026]。\n第二行原始数据声称提升 10 倍 [@source2026]。\n",
    )
    .unwrap();

    let mut seen_prompt = String::new();
    let status = run_at(
        &scope,
        scope.snapshot().unwrap(),
        SubmissionSeat::Evidence,
        "model-a".into(),
        "family-a".into(),
        &mut |prompt| {
            seen_prompt = prompt;
            (
                Ok(format!(
                    "[P2] [{FINAL}:1] 已核对第一行加强表述。\n[P0] [{FINAL}:2] 第二行 10 倍数据与原文表 2 严重矛盾，必须修正。"
                )),
                true,
            )
        },
    )
    .unwrap();

    assert!(
        seen_prompt.contains("首轮全稿审阅") && !seen_prompt.contains("只返回本批位置"),
        "无完整基线的首轮不得要求只返回本批位置：{seen_prompt}"
    );
    let report = &status.reports[0];
    assert_eq!(report.state, "completed");
    assert_eq!(report.findings.len(), 2, "批外 [P0] 意见绝不可被静默过滤");
    assert!(report.findings.iter().any(|f| {
        f.priority.as_deref() == Some("P0")
            && f.location.as_deref() == Some("manuscript/review-final.md:2")
    }));
}
