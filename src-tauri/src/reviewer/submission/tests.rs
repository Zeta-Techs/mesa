use super::*;
use super::dispatch::{collect_submission_findings, missing_submission_positions, retry_keeps_findings};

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
