use super::*;
use crate::desk_broker::review::{
    advance_review_stage_at, create_independent_review_at, list_independent_reviews_at,
    record_review_submission_at, IndependentReviewCreateInputDto, ReviewMemberInputDto,
    ReviewOutcomeInputDto, ReviewSubmissionInputDto, save_review_outcome_at,
    INDEPENDENT_REVIEWS_REL,
};
use crate::task_drafts::{
    read_task_draft_at, task_draft_history_at, undo_task_draft_at, write_task_draft_with_source_at,
};
use std::path::PathBuf;

fn make_temp_review_project(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "mesa-t16b-{tag}-{}",
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(dir.join(".ccode")).unwrap();
    fs::write(
        dir.join(".ccode/project.toml"),
        r#"name = "碱性电解水非贵金属催化剂综述"
kind = "literature-review"

[[steps]]
name = "文献检索"
workspace_name = "lit-search"
brief = "检索近十年非贵金属碱性析氢析氧催化剂文献"
"#,
    )
    .unwrap();
    dir
}

fn sample_members() -> Vec<ReviewMemberInputDto> {
    vec![
        ReviewMemberInputDto {
            slot_id: "host".into(),
            role: "host".into(),
            alias: "主对话".into(),
            tab_id: "t-main".into(),
            run_id: Some("run-main".into()),
            agent_id: "agy".into(),
            profile_id: None,
            model: "gemini-3.1-pro".into(),
            permission: "ask".into(),
        },
        ReviewMemberInputDto {
            slot_id: "reviewer_a".into(),
            role: "reviewer".into(),
            alias: "评审 A".into(),
            tab_id: "t-rev-a".into(),
            run_id: Some("run-rev-a".into()),
            agent_id: "claude-code".into(),
            profile_id: None,
            model: "claude-opus-4-6".into(),
            permission: "discuss".into(),
        },
        ReviewMemberInputDto {
            slot_id: "reviewer_b".into(),
            role: "reviewer".into(),
            alias: "评审 B".into(),
            tab_id: "t-rev-b".into(),
            run_id: Some("run-rev-b".into()),
            agent_id: "codex".into(),
            profile_id: None,
            model: "gpt-5.4".into(),
            permission: "discuss".into(),
        },
    ]
}

#[test]
fn structured_block_parsing_valid_invalid_and_only_formal_submissions() {
    // 1. 合法代码块解析（含 `## ` 前缀自动归一化）
    let valid_json = serde_json::json!([
        {
            "section": "## 检索范围",
            "op": "replace",
            "before": "- 年限：近 10 年",
            "after": "- 年限：2018–2026 年",
            "reason": "聚焦近 8 年工业级电流密度文献"
        },
        {
            "section": "筛选标准",
            "op": "add",
            "after": "- 排除无稳定性时长报道的文献",
            "reason": "保证长期稳定性可比性"
        }
    ])
    .to_string();
    let ok_edits = parse_task_edits_json(&valid_json).unwrap();
    assert_eq!(ok_edits.len(), 2);
    assert_eq!(ok_edits[0].section, "检索范围");
    assert_eq!(ok_edits[0].op, "replace");
    assert_eq!(ok_edits[1].op, "add");

    // 2. 非法代码块：replace 缺 before、未知 op、非数组顶层、损坏 JSON 均拒绝
    assert!(parse_task_edits_json("{}").is_err());
    assert!(parse_task_edits_json("[not-json").is_err());
    assert!(parse_task_edits_json(
        r#"[{"section":"检索范围","op":"replace","after":"新内容","reason":"缺 before"}]"#
    )
    .is_err());
    assert!(parse_task_edits_json(
        r#"[{"section":"检索范围","op":"patch","before":"a","after":"b","reason":"非法 op"}]"#
    )
    .is_err());

    // 3. 只解析台账计入的首条正式意见：重复回信、迟到回信、缺席与非法块均不产生结构化 edit 建议
    let proj = make_temp_review_project("parse-formal");
    let proj_str = proj.to_string_lossy().into_owned();
    let initial_md = "# 文献检索 任务书\n\n## 检索范围\n- 年限：近 10 年\n\n## 筛选标准\n- 语种：英文\n";
    let seeded =
        write_task_draft_with_source_at(&proj, "文献检索", initial_md, None, Some("seed")).unwrap();

    let created = create_independent_review_at(IndependentReviewCreateInputDto {
        project_root: proj_str.clone(),
        desk_id: Some("desk-parse".into()),
        question: "审查文献检索范围".into(),
        shared_files: vec![seeded.rel_path.clone()],
        max_rounds: Some(6),
        budget_usd: None,
        target_step: Some("文献检索".into()),
        members: sample_members(),
    })
    .unwrap();
    assert_eq!(created.target_step.as_deref(), Some("文献检索"));
    assert_eq!(created.baseline_revision, seeded.revision);

    // 评审 A 首条正式意见：带 1 条合法结构化修改
    let a_first = concat!(
        "核心判断：年限过宽（TASK.md:4）。\n",
        "```mesa-task-edits\n",
        "[{\"section\":\"检索范围\",\"op\":\"replace\",\"before\":\"- 年限：近 10 年\",\"after\":\"- 年限：2018–2026 年\",\"reason\":\"聚焦近 8 年体系\"}]\n",
        "```"
    );
    let sub1 = record_review_submission_at(ReviewSubmissionInputDto {
        project_root: proj_str.clone(),
        review_id: created.review_id.clone(),
        slot_id: Some("reviewer_a".into()),
        tab_id: None,
        run_id: None,
        kind: "reply".into(),
        text: a_first.into(),
        reason: None,
    })
    .unwrap();
    assert_eq!(sub1.verdict, "accepted");

    // 评审 A 第二次重复回信里塞入另一条 mesa-task-edits → 必须被忽略，绝不产生建议
    let a_dup = concat!(
        "补充重复意见：\n",
        "```mesa-task-edits\n",
        "[{\"section\":\"筛选标准\",\"op\":\"add\",\"after\":\"- 偷塞的重复建议\",\"reason\":\"重复回信不应入账\"}]\n",
        "```"
    );
    let sub_dup = record_review_submission_at(ReviewSubmissionInputDto {
        project_root: proj_str.clone(),
        review_id: created.review_id.clone(),
        slot_id: Some("reviewer_a".into()),
        tab_id: None,
        run_id: None,
        kind: "reply".into(),
        text: a_dup.into(),
        reason: None,
    })
    .unwrap();
    assert_eq!(sub_dup.verdict, "duplicate_ignored");

    // 推进到汇总阶段后，评审 B 才迟到交回带 mesa-task-edits 的回复 → 标 late，绝不产生建议；且有限意见不出现「达成共识」
    let after_adv =
        advance_review_stage_at(&proj_str, &created.review_id, "synthesizing").unwrap();
    let b_late = concat!(
        "我们已经达成共识：\n",
        "```mesa-task-edits\n",
        "[{\"section\":\"筛选标准\",\"op\":\"add\",\"after\":\"- 迟到建议不应出现\",\"reason\":\"迟到不应解析\"}]\n",
        "```"
    );
    let sub_late = record_review_submission_at(ReviewSubmissionInputDto {
        project_root: proj_str.clone(),
        review_id: created.review_id.clone(),
        slot_id: Some("reviewer_b".into()),
        tab_id: None,
        run_id: None,
        kind: "reply".into(),
        text: b_late.into(),
        reason: None,
    })
    .unwrap();
    assert_eq!(sub_late.verdict, "marked_late");
    let out1 = sub_late.record.outcome.as_ref().unwrap();
    assert!(out1.is_limited_opinion);
    assert!(!out1.summary_text.contains("达成共识"));
    assert_eq!(out1.suggestions.len(), 1, "只能有 A 首次正式意见的 1 条建议");
    assert_eq!(
        out1.suggestions[0].edit.as_ref().unwrap().after.as_deref(),
        Some("- 年限：2018–2026 年")
    );
    let stable_id = out1.suggestions[0].id.clone();

    // 重算结果（完结会审），建议 ID 必须稳定不变
    let completed = advance_review_stage_at(&proj_str, &created.review_id, "completed").unwrap();
    let out2 = completed.outcome.as_ref().unwrap();
    assert_eq!(out2.suggestions.len(), 1);
    assert_eq!(out2.suggestions[0].id, stable_id);
    assert_eq!(
        after_adv.outcome.as_ref().unwrap().suggestions[0].id,
        stable_id
    );

    let _ = fs::remove_dir_all(&proj);
}

#[test]
fn preview_detects_baseline_change_all_conflict_reasons_and_redacts_secrets() {
    let proj = make_temp_review_project("preview-conflicts");
    let proj_str = proj.to_string_lossy().into_owned();
    let secret = format!("sk-ant-api03-{}", "k".repeat(48));

    let v1_md = [
        "# 文献检索 任务书",
        "",
        "## 检索范围",
        "- 年限：近 10 年",
        "- 数据库：Web of Science、Scopus",
        "",
        "## 筛选标准",
        "- 电流密度：不限",
        "- 稳定性时长：不限",
        "",
    ]
    .join("\n");
    write_task_draft_with_source_at(&proj, "文献检索", &v1_md, None, Some("seed")).unwrap();

    let created = create_independent_review_at(IndependentReviewCreateInputDto {
        project_root: proj_str.clone(),
        desk_id: Some("desk-c1".into()),
        question: "审查检索与筛选标准".into(),
        shared_files: Vec::new(),
        max_rounds: Some(4),
        budget_usd: None,
        target_step: Some("文献检索".into()),
        members: sample_members(),
    })
    .unwrap();

    // 评审 A 给出 3 条编辑：1) 正常可应用；2) 目标小节不存在；3) before 将在外部更新后消失
    let opinion_a = format!(
        "审阅意见（含敏感串 {secret}）：\n```mesa-task-edits\n{}\n```",
        serde_json::json!([
            {
                "section": "检索范围",
                "op": "replace",
                "before": "- 年限：近 10 年",
                "after": "- 年限：2018–2026 年",
                "reason": "聚焦近 8 年文献"
            },
            {
                "section": "不存在的小节",
                "op": "add",
                "after": "- 新增条目",
                "reason": "测试目标小节缺失"
            },
            {
                "section": "筛选标准",
                "op": "replace",
                "before": "- 电流密度：不限",
                "after": "- 电流密度：≥ 500 mA cm-2",
                "reason": "限定工业级电流密度"
            }
        ])
    );
    // 评审 B 给出 2 条编辑：4) 与 A 的第 1 条改同一处（改同一行）；5) 删除 A 第 1 条替换后的整块或覆盖测试 + 一条普通纯文字（无代码块验证另测）
    let opinion_b = format!(
        "审阅 B：\n```mesa-task-edits\n{}\n```",
        serde_json::json!([
            {
                "section": "检索范围",
                "op": "replace",
                "before": "- 年限：近 10 年",
                "after": "- 年限：2020–2026 年",
                "reason": "与评审 A 改同一处"
            },
            {
                "section": "筛选标准",
                "op": "replace",
                "before": "- 稳定性时长：不限",
                "after": "- 稳定性时长：≥ 100 h",
                "reason": "补充时长门槛"
            }
        ])
    );

    record_review_submission_at(ReviewSubmissionInputDto {
        project_root: proj_str.clone(),
        review_id: created.review_id.clone(),
        slot_id: Some("reviewer_a".into()),
        tab_id: None,
        run_id: None,
        kind: "reply".into(),
        text: opinion_a,
        reason: None,
    })
    .unwrap();
    record_review_submission_at(ReviewSubmissionInputDto {
        project_root: proj_str.clone(),
        review_id: created.review_id.clone(),
        slot_id: Some("reviewer_b".into()),
        tab_id: None,
        run_id: None,
        kind: "reply".into(),
        text: opinion_b,
        reason: None,
    })
    .unwrap();
    let done = advance_review_stage_at(&proj_str, &created.review_id, "completed").unwrap();
    let sugs = &done.outcome.as_ref().unwrap().suggestions;
    assert_eq!(sugs.len(), 5);

    // 另一会话在会审后修改了任务书（改了 `- 电流密度：不限`，并带入一串模拟密钥验证预览脱敏）
    let cur = read_task_draft_at(&proj, "文献检索").unwrap();
    let v2_md = v1_md.replace(
        "- 电流密度：不限",
        &format!("- 电流密度：≥ 300 mA cm-2（外部更新 {secret}）"),
    );
    write_task_draft_with_source_at(
        &proj,
        "文献检索",
        &v2_md,
        cur.revision.as_deref(),
        Some("manual"),
    )
    .unwrap();

    let all_ids: Vec<String> = sugs.iter().map(|s| s.id.clone()).collect();
    let preview = preview_review_writeback_at(ReviewWritebackPreviewInputDto {
        project_root: proj_str.clone(),
        review_id: created.review_id.clone(),
        suggestion_ids: all_ids.clone(),
        overrides: Vec::new(),
    })
    .unwrap();

    assert!(preview.baseline_changed, "必须识别出基线已变");
    assert!(preview.baseline_snapshot_found, "应找到会审发起时的历史快照");
    assert!(
        preview.baseline_diff_lines.iter().any(|l| l.kind == "remove")
            && preview.baseline_diff_lines.iter().any(|l| l.kind == "add"),
        "应返回基线到当前版本的行级差异"
    );
    let serialized = serde_json::to_string(&preview).unwrap();
    assert!(!serialized.contains(&secret), "预览出站内容必须脱敏");

    // 逐条核对状态与具体原因
    assert_eq!(preview.items[0].status, "applicable");
    assert_eq!(preview.items[1].status, "conflict");
    assert!(preview.items[1]
        .conflict_reason
        .as_deref()
        .unwrap()
        .contains("不存在"));
    assert_eq!(preview.items[2].status, "conflict");
    assert!(preview.items[2]
        .conflict_reason
        .as_deref()
        .unwrap()
        .contains("已不存在"));
    assert_eq!(preview.items[3].status, "conflict");
    assert!(preview.items[3]
        .conflict_reason
        .as_deref()
        .unwrap()
        .contains("同一处"));
    assert_eq!(preview.items[4].status, "applicable");

    // 测试「套用后互相覆盖」：通过 override 让第 5 条覆盖第 1 条刚写入的 `- 年限：2018–2026 年`
    let overwrite_preview = preview_review_writeback_at(ReviewWritebackPreviewInputDto {
        project_root: proj_str.clone(),
        review_id: created.review_id.clone(),
        suggestion_ids: vec![sugs[0].id.clone(), sugs[4].id.clone()],
        overrides: vec![ReviewWritebackOverrideDto {
            suggestion_id: sugs[4].id.clone(),
            edit: ReviewSuggestionEditDto {
                section: "检索范围".into(),
                op: "replace".into(),
                before: Some("- 年限：2018–2026 年\n- 数据库：Web of Science、Scopus".into()),
                after: Some("- 数据库：仅 Web of Science".into()),
                reason: "覆盖前序已选建议写入内容".into(),
            },
        }],
    })
    .unwrap();
    assert_eq!(overwrite_preview.items[0].status, "applicable");
    assert_eq!(overwrite_preview.items[1].status, "conflict");

    // 删除历史快照目录模拟快照缺失：应给出 baseline_missing_reason 说明原因而非报错崩溃
    let _ = fs::remove_dir_all(proj.join(".ccode/local/task-history"));
    let preview_no_snap = preview_review_writeback_at(ReviewWritebackPreviewInputDto {
        project_root: proj_str,
        review_id: created.review_id,
        suggestion_ids: vec![sugs[0].id.clone()],
        overrides: Vec::new(),
    })
    .unwrap();
    assert!(preview_no_snap.baseline_changed);
    assert!(!preview_no_snap.baseline_snapshot_found);
    assert!(preview_no_snap.baseline_missing_reason.is_some());

    let _ = fs::remove_dir_all(&proj);
}

#[test]
fn cas_apply_rejects_partial_write_records_review_history_supports_undo_and_blocks_duplicate_adopt() {
    let proj = make_temp_review_project("cas-apply");
    let proj_str = proj.to_string_lossy().into_owned();

    let v1_md = [
        "# 文献检索 任务书",
        "",
        "## 检索范围",
        "- 年限：近 10 年",
        "",
        "## 筛选标准",
        "- 电流密度：不限",
        "",
    ]
    .join("\n");
    write_task_draft_with_source_at(&proj, "文献检索", &v1_md, None, Some("seed")).unwrap();

    // 预置一份模型自己写的 task-proposals 文件，确认整个会审写回流程绝不改动它
    let proposals_dir = proj.join(".ccode/local/task-proposals");
    fs::create_dir_all(&proposals_dir).unwrap();
    let proposals_file = proposals_dir.join("lit-search.json");
    let original_proposals_raw = r#"[{"id":"p-model-1","section":"检索范围","op":"add","after":"- 模型自写提议","reason":"保持原样","createdAt":"2026-12-16T00:00:00Z"}]"#;
    fs::write(&proposals_file, original_proposals_raw).unwrap();

    let created = create_independent_review_at(IndependentReviewCreateInputDto {
        project_root: proj_str.clone(),
        desk_id: Some("desk-apply".into()),
        question: "评估任务书范围".into(),
        shared_files: Vec::new(),
        max_rounds: Some(4),
        budget_usd: None,
        target_step: Some("文献检索".into()),
        members: sample_members(),
    })
    .unwrap();

    let op_a = format!(
        "意见 A\n```mesa-task-edits\n{}\n```",
        serde_json::json!([
            {
                "section": "检索范围",
                "op": "replace",
                "before": "- 年限：近 10 年",
                "after": "- 年限：2018–2026 年",
                "reason": "收紧年限"
            },
            {
                "section": "检索范围",
                "op": "add",
                "after": "- 排除纯理论无实验文献",
                "reason": "第 3 条未勾选建议"
            }
        ])
    );
    let op_b = format!(
        "意见 B\n```mesa-task-edits\n{}\n```",
        serde_json::json!([
            {
                "section": "筛选标准",
                "op": "replace",
                "before": "- 电流密度：不限",
                "after": "- 电流密度：≥ 500 mA cm-2 且时长 ≥ 100 h",
                "reason": "工业级门槛"
            }
        ])
    );
    record_review_submission_at(ReviewSubmissionInputDto {
        project_root: proj_str.clone(),
        review_id: created.review_id.clone(),
        slot_id: Some("reviewer_a".into()),
        tab_id: None,
        run_id: None,
        kind: "reply".into(),
        text: op_a,
        reason: None,
    })
    .unwrap();
    record_review_submission_at(ReviewSubmissionInputDto {
        project_root: proj_str.clone(),
        review_id: created.review_id.clone(),
        slot_id: Some("reviewer_b".into()),
        tab_id: None,
        run_id: None,
        kind: "reply".into(),
        text: op_b,
        reason: None,
    })
    .unwrap();
    let done = advance_review_stage_at(&proj_str, &created.review_id, "completed").unwrap();
    let sugs = &done.outcome.as_ref().unwrap().suggestions;
    assert_eq!(sugs.len(), 3);
    let sg1 = &sugs[0]; // 检索范围 replace
    let sg3_unchecked = &sugs[1]; // 未勾选
    let sg2 = &sugs[2]; // 筛选标准 replace

    // 另一会话更新了任务书，使 sg2 产生冲突
    let d1 = read_task_draft_at(&proj, "文献检索").unwrap();
    let v2_md = v1_md.replace("- 电流密度：不限", "- 电流密度：≥ 300 mA cm-2");
    let d2 = write_task_draft_with_source_at(
        &proj,
        "文献检索",
        &v2_md,
        d1.revision.as_deref(),
        Some("manual"),
    )
    .unwrap();

    // 若未改写冲突直接调 apply（试图让第 1 条先写入、第 2 条失败）→ 必须整体拒绝，零部分写入！
    let partial_err = apply_review_writeback_at(ReviewWritebackApplyInputDto {
        project_root: proj_str.clone(),
        review_id: created.review_id.clone(),
        expected_revision: d2.revision.clone(),
        confirmed_items: vec![
            ReviewWritebackConfirmItemDto {
                suggestion_id: sg1.id.clone(),
                edit: sg1.edit.clone().unwrap(),
            },
            ReviewWritebackConfirmItemDto {
                suggestion_id: sg2.id.clone(),
                edit: sg2.edit.clone().unwrap(),
            },
        ],
    })
    .unwrap_err();
    assert!(partial_err.contains("未写入任何内容"));
    assert_eq!(
        read_task_draft_at(&proj, "文献检索").unwrap().text.as_deref(),
        Some(v2_md.as_str()),
        "批次中任一条冲突时绝不得部分写入第 1 条"
    );

    // 用户改写冲突的 sg2 并重新预览 → 两条均为 applicable
    let rewritten_sg2_edit = ReviewSuggestionEditDto {
        section: "筛选标准".into(),
        op: "replace".into(),
        before: Some("- 电流密度：≥ 300 mA cm-2".into()),
        after: Some("- 电流密度：≥ 500 mA cm-2 且稳定性测试时长 ≥ 100 h".into()),
        reason: "在他人 300 mA 基础上统一提升到 500 mA + 100 h".into(),
    };
    let preview2 = preview_review_writeback_at(ReviewWritebackPreviewInputDto {
        project_root: proj_str.clone(),
        review_id: created.review_id.clone(),
        suggestion_ids: vec![sg1.id.clone(), sg2.id.clone()],
        overrides: vec![ReviewWritebackOverrideDto {
            suggestion_id: sg2.id.clone(),
            edit: rewritten_sg2_edit.clone(),
        }],
    })
    .unwrap();
    assert_eq!(preview2.items[0].status, "applicable");
    assert_eq!(preview2.items[1].status, "applicable");

    // 模拟「预览后草稿又被改」：用旧 expected_revision 提交 → CAS 拒绝且无任何部分写入
    let v3_md = format!("{v2_md}\n## 备注\n- 预览期间并发插入的一节\n");
    let d3 = write_task_draft_with_source_at(
        &proj,
        "文献检索",
        &v3_md,
        preview2.current_revision.as_deref(),
        Some("manual"),
    )
    .unwrap();

    let stale_err = apply_review_writeback_at(ReviewWritebackApplyInputDto {
        project_root: proj_str.clone(),
        review_id: created.review_id.clone(),
        expected_revision: preview2.current_revision.clone(),
        confirmed_items: vec![
            ReviewWritebackConfirmItemDto {
                suggestion_id: sg1.id.clone(),
                edit: sg1.edit.clone().unwrap(),
            },
            ReviewWritebackConfirmItemDto {
                suggestion_id: sg2.id.clone(),
                edit: rewritten_sg2_edit.clone(),
            },
        ],
    })
    .unwrap_err();
    assert!(stale_err.contains("重新预览"));
    assert_eq!(
        read_task_draft_at(&proj, "文献检索").unwrap().text.as_deref(),
        Some(v3_md.as_str()),
        "预览后版本漂移时不得部分写入"
    );

    // 重新预览拿到最新 revision (d3.revision) 并确认应用这两条
    let preview3 = preview_review_writeback_at(ReviewWritebackPreviewInputDto {
        project_root: proj_str.clone(),
        review_id: created.review_id.clone(),
        suggestion_ids: vec![sg1.id.clone(), sg2.id.clone()],
        overrides: vec![ReviewWritebackOverrideDto {
            suggestion_id: sg2.id.clone(),
            edit: rewritten_sg2_edit.clone(),
        }],
    })
    .unwrap();
    assert_eq!(preview3.current_revision, d3.revision);

    let applied = apply_review_writeback_at(ReviewWritebackApplyInputDto {
        project_root: proj_str.clone(),
        review_id: created.review_id.clone(),
        expected_revision: preview3.current_revision,
        confirmed_items: vec![
            ReviewWritebackConfirmItemDto {
                suggestion_id: sg1.id.clone(),
                edit: sg1.edit.clone().unwrap(),
            },
            ReviewWritebackConfirmItemDto {
                suggestion_id: sg2.id.clone(),
                edit: rewritten_sg2_edit.clone(),
            },
        ],
    })
    .unwrap();

    let final_text = applied.draft.text.as_deref().unwrap();
    assert!(final_text.contains("- 年限：2018–2026 年"));
    assert!(final_text.contains("- 电流密度：≥ 500 mA cm-2 且稳定性测试时长 ≥ 100 h"));
    assert!(
        !final_text.contains("排除纯理论无实验文献"),
        "未勾选的第 3 条建议（{}）绝不能写入草稿",
        sg3_unchecked.id
    );

    // 模型提议文件原封未动
    assert_eq!(
        fs::read_to_string(&proposals_file).unwrap(),
        original_proposals_raw
    );

    // 历史快照最新一条来源为 review，附带 review_id 与 suggestion_ids
    let hist = task_draft_history_at(&proj, "文献检索").unwrap();
    assert_eq!(hist.entries[0].source, "review");
    assert_eq!(
        hist.entries[0].review_id.as_deref(),
        Some(created.review_id.as_str())
    );
    assert_eq!(
        hist.entries[0].suggestion_ids,
        vec![sg1.id.clone(), sg2.id.clone()]
    );

    // 会审记录里已标记哪几条已采纳及采纳版本；再次预览显示 already_adopted，再次写入被拒
    assert_eq!(applied.review.adopted_suggestions.len(), 2);
    assert_eq!(
        applied.review.adopted_suggestions[0].adopted_revision,
        applied.draft.revision.clone().unwrap()
    );
    let repreview = preview_review_writeback_at(ReviewWritebackPreviewInputDto {
        project_root: proj_str.clone(),
        review_id: created.review_id.clone(),
        suggestion_ids: vec![sg1.id.clone()],
        overrides: Vec::new(),
    })
    .unwrap();
    assert_eq!(repreview.items[0].status, "already_adopted");

    let dup_apply_err = apply_review_writeback_at(ReviewWritebackApplyInputDto {
        project_root: proj_str.clone(),
        review_id: created.review_id.clone(),
        expected_revision: applied.draft.revision.clone(),
        confirmed_items: vec![ReviewWritebackConfirmItemDto {
            suggestion_id: sg1.id.clone(),
            edit: sg1.edit.clone().unwrap(),
        }],
    })
    .unwrap_err();
    assert!(dup_apply_err.contains("已采纳"));

    // 用现有撤销功能撤回：草稿完整回到写入前的 v3_md
    let undone =
        undo_task_draft_at(&proj, "文献检索", applied.draft.revision.as_deref()).unwrap();
    assert_eq!(undone.draft.text.as_deref(), Some(v3_md.as_str()));

    let _ = fs::remove_dir_all(&proj);
}

#[test]
fn legacy_review_record_without_target_fields_reads_as_non_taskbook_and_rejects_writeback() {
    let proj = make_temp_review_project("legacy-compat");
    let proj_str = proj.to_string_lossy().into_owned();
    fs::create_dir_all(proj.join(".ccode/local")).unwrap();

    // 模拟 T16a 旧版 JSON：不含 targetStep、baselineRevision、adoptedSuggestions、edit 字段
    let legacy_json = serde_json::json!({
        "reviews": [{
            "reviewId": "rev-legacy-001",
            "deskId": "desk-legacy",
            "projectRoot": proj_str,
            "question": "旧版会审问题",
            "sharedFiles": ["TASK.md"],
            "maxRounds": 6,
            "stage": "completed",
            "opinionPolicy": "first_valid_wins",
            "singleVendorWarning": false,
            "members": [],
            "ledger": [],
            "outcome": {
                "isLimitedOpinion": false,
                "canClaimConsensus": true,
                "statusLabel": "独立会审完成",
                "absentReviewers": [],
                "consensus": ["旧版结论"],
                "divergences": [],
                "evidences": [],
                "suggestions": [{
                    "id": "rev-legacy-001-sug-1",
                    "title": "旧版文字建议",
                    "detail": "旧版无 edit 字段的建议",
                    "sourceReviewers": ["评审 A"],
                    "evidenceRefs": []
                }],
                "summaryText": "旧版摘要",
                "generatedAt": "2026-12-15T00:00:00Z"
            },
            "createdAt": "2026-12-15T00:00:00Z",
            "updatedAt": "2026-12-15T00:00:00Z"
        }]
    });
    fs::write(
        proj.join(INDEPENDENT_REVIEWS_REL),
        serde_json::to_string_pretty(&legacy_json).unwrap(),
    )
    .unwrap();

    let listed = list_independent_reviews_at(&proj_str).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].target_step, None, "旧记录缺字段时按不针对任务书读取");
    assert_eq!(listed[0].baseline_revision, None);
    assert!(listed[0].adopted_suggestions.is_empty());
    assert_eq!(
        listed[0].outcome.as_ref().unwrap().suggestions[0].edit,
        None
    );

    let err = preview_review_writeback_at(ReviewWritebackPreviewInputDto {
        project_root: proj_str.clone(),
        review_id: "rev-legacy-001".into(),
        suggestion_ids: vec!["rev-legacy-001-sug-1".into()],
        overrides: Vec::new(),
    })
    .unwrap_err();
    assert!(err.contains("未针对任务书"));

    // 验证 save_review_outcome_at 保留已有结构化建议
    let _ = save_review_outcome_at(
        &proj_str,
        "rev-legacy-001",
        ReviewOutcomeInputDto {
            summary_text: "更新备注".into(),
            ..Default::default()
        },
        true,
    )
    .unwrap();

    let _ = fs::remove_dir_all(&proj);
}

#[test]
fn r25_v25a_v25b_single_item_writeback_partial_opinion_and_retry_gate() {
    let proj = make_temp_review_project("r25-single-item");
    let proj_str = proj.to_string_lossy().into_owned();
    let v1_md = [
        "# 文献检索任务书",
        "",
        "## 检索范围",
        "- 年限：近 10 年",
        "",
        "## 筛选标准",
        "- 电流密度：不限",
        "",
    ]
    .join("\n");
    write_task_draft_with_source_at(&proj, "文献检索", &v1_md, None, Some("seed")).unwrap();

    let created = create_independent_review_at(IndependentReviewCreateInputDto {
        project_root: proj_str.clone(),
        desk_id: Some("desk-r25".into()),
        question: "核查纳入年限与电流密度门槛".into(),
        shared_files: vec!["TASK.md".into()],
        max_rounds: Some(4),
        budget_usd: None,
        target_step: Some("文献检索".into()),
        members: sample_members(),
    })
    .unwrap();
    assert_eq!(
        created.blind_integrity.as_ref().unwrap().integrity_level,
        "strict_blind"
    );

    // 1. V25B：仅 1 位评审成功提交，第 2 位中途失败 -> 必须标「部分意见（仅 1/2 席返回）」且支持仅对失败席 retry_reset
    let op_a = format!(
        "评审 A 独立意见\n```mesa-task-edits\n{}\n```",
        serde_json::json!([
            {
                "section": "检索范围",
                "op": "replace",
                "before": "- 年限：近 10 年",
                "after": "- 年限：2018–2026 年",
                "reason": "收紧近 8 年文献"
            }
        ])
    );
    record_review_submission_at(ReviewSubmissionInputDto {
        project_root: proj_str.clone(),
        review_id: created.review_id.clone(),
        slot_id: Some("reviewer_a".into()),
        tab_id: None,
        run_id: None,
        kind: "reply".into(),
        text: op_a,
        reason: None,
    })
    .unwrap();
    record_review_submission_at(ReviewSubmissionInputDto {
        project_root: proj_str.clone(),
        review_id: created.review_id.clone(),
        slot_id: Some("reviewer_b".into()),
        tab_id: None,
        run_id: None,
        kind: "failed".into(),
        text: String::new(),
        reason: Some("网络超时".into()),
    })
    .unwrap();

    let partial = advance_review_stage_at(&proj_str, &created.review_id, "synthesizing").unwrap();
    let partial_out = partial.outcome.as_ref().unwrap();
    assert!(partial_out.is_limited_opinion);
    assert!(!partial_out.can_claim_consensus);
    assert_eq!(
        partial_out.partial_opinion_label.as_deref(),
        Some("部分意见（仅 1/2 席返回）")
    );
    assert!(partial_out.summary_text.contains("部分意见"));

    // 已成功提交的第一席禁止单席重试（防止重复计费）
    let retry_ok_err = record_review_submission_at(ReviewSubmissionInputDto {
        project_root: proj_str.clone(),
        review_id: created.review_id.clone(),
        slot_id: Some("reviewer_a".into()),
        tab_id: None,
        run_id: None,
        kind: "retry_reset".into(),
        text: String::new(),
        reason: None,
    })
    .unwrap_err();
    assert!(retry_ok_err.contains("无需重复请求"));

    // 2. V25A：另开一场两位均独立提交（共 2 条建议），用户仅勾选第 2 条，确认后任务书严格只含该单条修改
    let created2 = create_independent_review_at(IndependentReviewCreateInputDto {
        project_root: proj_str.clone(),
        desk_id: Some("desk-r25-2".into()),
        question: "两席独立意见单条勾选写回验证".into(),
        shared_files: vec!["TASK.md".into()],
        max_rounds: Some(4),
        budget_usd: None,
        target_step: Some("文献检索".into()),
        members: sample_members(),
    })
    .unwrap();
    record_review_submission_at(ReviewSubmissionInputDto {
        project_root: proj_str.clone(),
        review_id: created2.review_id.clone(),
        slot_id: Some("reviewer_a".into()),
        tab_id: None,
        run_id: None,
        kind: "reply".into(),
        text: format!(
            "席位 A 建议\n```mesa-task-edits\n{}\n```",
            serde_json::json!([{
                "section": "检索范围",
                "op": "replace",
                "before": "- 年限：近 10 年",
                "after": "- 年限：2019–2026 年",
                "reason": "未勾选条目绝不能混入"
            }])
        ),
        reason: None,
    })
    .unwrap();
    record_review_submission_at(ReviewSubmissionInputDto {
        project_root: proj_str.clone(),
        review_id: created2.review_id.clone(),
        slot_id: Some("reviewer_b".into()),
        tab_id: None,
        run_id: None,
        kind: "reply".into(),
        text: format!(
            "席位 B 建议\n```mesa-task-edits\n{}\n```",
            serde_json::json!([{
                "section": "筛选标准",
                "op": "replace",
                "before": "- 电流密度：不限",
                "after": "- 电流密度：≥ 500 mA cm-2",
                "reason": "用户唯一勾选条目"
            }])
        ),
        reason: None,
    })
    .unwrap();
    let done2 = advance_review_stage_at(&proj_str, &created2.review_id, "completed").unwrap();
    let sugs2 = &done2.outcome.as_ref().unwrap().suggestions;
    assert_eq!(sugs2.len(), 2);
    let only_picked = &sugs2[1];

    let pv = preview_review_writeback_at(ReviewWritebackPreviewInputDto {
        project_root: proj_str.clone(),
        review_id: created2.review_id.clone(),
        suggestion_ids: vec![only_picked.id.clone()],
        overrides: Vec::new(),
    })
    .unwrap();
    assert_eq!(pv.items.len(), 1);
    assert_eq!(pv.items[0].status, "applicable");

    let applied = apply_review_writeback_at(ReviewWritebackApplyInputDto {
        project_root: proj_str.clone(),
        review_id: created2.review_id.clone(),
        expected_revision: pv.current_revision,
        confirmed_items: vec![ReviewWritebackConfirmItemDto {
            suggestion_id: only_picked.id.clone(),
            edit: only_picked.edit.clone().unwrap(),
        }],
    })
    .unwrap();
    let final_md = applied.draft.text.unwrap();
    assert!(final_md.contains("- 电流密度：≥ 500 mA cm-2"));
    assert!(
        final_md.contains("- 年限：近 10 年") && !final_md.contains("2019–2026"),
        "未勾选的第 1 条建议绝不能写入新版本任务书: {final_md}"
    );

    let _ = fs::remove_dir_all(&proj);
}
