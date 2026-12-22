//! 按用户在补料影响清单勾选的范围拼装逐项授权步骤与幂等建立跟进链（自 `research_followup.rs` 拆出，T17b / A39）。

use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

use crate::projects::StepDto;
use crate::research_impact::{affected_passages, compute_downstream_impact_at};
use crate::step_loop::{create_rework_at, list_reworks_at, ReworkDraft};

use super::snapshot::{is_valid_safe_rel_path, normalize_rel_path, redact};
use super::{
    assemble_chain_status, chains_dir, collect_step_saved_map, list_plans_at, local_revision,
    write_plan_at,
    FollowupAuthorizedStepPlan, FollowupChainPlan, FollowupChainStatusDto,
};

fn resolve_step_dto<'a>(steps: &'a [StepDto], name_or_ws: &str) -> Option<&'a StepDto> {
    let needle = name_or_ws.trim();
    if needle.is_empty() {
        return None;
    }
    steps
        .iter()
        .find(|s| s.name == needle || (!s.workspace_name.is_empty() && s.workspace_name == needle))
}

fn build_watched_inputs_for_step(
    default_paths: &[&str],
    step_dto: Option<&StepDto>,
) -> Vec<String> {
    let mut set = BTreeSet::new();
    for p in default_paths {
        set.insert((*p).to_string());
    }
    if let Some(st) = step_dto {
        for inp in st
            .inputs
            .iter()
            .chain(st.optional_inputs.iter())
            .chain(st.any_of_inputs.iter().flatten())
        {
            let norm = normalize_rel_path(inp);
            if is_valid_safe_rel_path(&norm) && !norm.ends_with('/') && !norm.contains('*') {
                set.insert(norm);
            }
        }
    }
    set.into_iter().collect()
}

pub(crate) fn create_followup_chain_at(
    root: &Path,
    selected_option_ids: Vec<String>,
    explicit_source_version: Option<String>,
) -> Result<FollowupChainStatusDto, String> {
    let valid_order = [
        "read_added",
        "reread_completed",
        "check_outline",
        "check_draft_citations",
        local_revision::OPTION,
    ];
    let mut normalized_selected = Vec::new();
    for raw in &selected_option_ids {
        let t = raw.trim();
        if t.is_empty() {
            continue;
        }
        if !valid_order.contains(&t) {
            return Err(format!("不支持的补料跟进项：{t}"));
        }
        if !normalized_selected.iter().any(|x| x == t) {
            normalized_selected.push(t.to_string());
        }
    }
    if normalized_selected.is_empty() {
        return Err("请至少勾选一项要建立跟进链的范围".into());
    }

    let impact = compute_downstream_impact_at(root, None, None)?;
    if impact.diff.mode != "formal_vs_previous" || impact.diff.freshness != "compared" {
        return Err("当前尚无已采纳且可比对的补料差异，请先审阅并保存补料候选".into());
    }

    let source_version_id = explicit_source_version
        .filter(|s| !s.trim().is_empty())
        .or_else(|| impact.diff.current_version_id.clone());

    let dir = chains_dir(root);
    fs::create_dir_all(&dir).map_err(|e| format!("创建跟进链目录失败：{e}"))?;
    let _lock = crate::storage::lock_at(&dir.join(".lock"))?;

    // 幂等保护：同一正式版本 + 同一勾选集合已有未停止、未完结的跟进链时直接返回原链，防连点重复建单
    let existing_reworks = list_reworks_at(root);
    for existing_plan in list_plans_at(root) {
        let same_ver = existing_plan.source_version_id == source_version_id;
        let mut a = existing_plan.selected_option_ids.clone();
        let mut b = normalized_selected.clone();
        a.sort();
        b.sort();
        if same_ver && a == b {
            if let Some(rw) = existing_reworks
                .iter()
                .find(|r| r.id == existing_plan.rework_id)
                .cloned()
            {
                let status = assemble_chain_status(root, &existing_plan, rw);
                if status.chain_status == "active" {
                    return Ok(status);
                }
            }
        }
    }

    let cfg = crate::projects::read_config_at(root).config;
    let logs = crate::projects::read_acceptance_log_at(root);
    let step_saved_map = collect_step_saved_map(root, &cfg.steps, &logs, &[]);

    let source_step_name = impact
        .diff
        .step_name
        .clone()
        .or_else(|| cfg.steps.first().map(|s| s.name.clone()))
        .unwrap_or_else(|| "文献检索与筛选".into());
    let source_ws_name = impact
        .diff
        .workspace_name
        .clone()
        .or_else(|| {
            resolve_step_dto(&cfg.steps, &source_step_name)
                .map(|s| s.workspace_name.clone())
                .filter(|w| !w.is_empty())
        })
        .unwrap_or_else(|| "lit-search".into());
    let source_ws_id = crate::workspaces::db()
        .ok()
        .and_then(|conn| crate::workspaces::workspaces_of_repo(&conn, root).ok())
        .unwrap_or_default()
        .into_iter()
        .find(|w| w.name == source_ws_name)
        .map(|w| w.id)
        .unwrap_or_else(|| source_ws_name.clone());

    let anchor_saved_at = step_saved_map
        .get(&source_step_name)
        .cloned()
        .or_else(|| {
            logs.iter()
                .rev()
                .find(|e| e.kind == crate::review_contract::KIND_PIPELINE_MERGE)
                .map(|e| e.decided_at.clone())
        })
        .unwrap_or_else(|| "1970-01-01T00:00:00Z".into());

    let find_opt = |id: &str| impact.followup_options.iter().find(|o| o.id == id);

    let mut authorized_steps: Vec<FollowupAuthorizedStepPlan> = Vec::new();
    let mut all_topic_labels: Vec<String> = Vec::new();
    let mut reads_for_rework: Vec<String> = Vec::new();

    // 1) 精读笔记步（read_added / reread_completed）
    let want_added = normalized_selected.iter().any(|x| x == "read_added");
    let want_completed = normalized_selected.iter().any(|x| x == "reread_completed");
    if want_added || want_completed {
        let opt_added = find_opt("read_added");
        let opt_comp = find_opt("reread_completed");
        let step_name = opt_added
            .and_then(|o| o.target_step_name.clone())
            .or_else(|| opt_comp.and_then(|o| o.target_step_name.clone()))
            .or_else(|| {
                cfg.steps
                    .iter()
                    .find(|s| s.skills.iter().any(|k| k == "lit-notes"))
                    .map(|s| s.name.clone())
            })
            .unwrap_or_else(|| "文献精读与笔记".into());
        let step_dto = resolve_step_dto(&cfg.steps, &step_name);
        let ws_name = step_dto
            .map(|s| s.workspace_name.clone())
            .filter(|w| !w.is_empty())
            .unwrap_or_else(|| "lit-notes".into());

        let mut opt_ids = Vec::new();
        let mut labels = Vec::new();
        if want_added {
            opt_ids.push("read_added".into());
            let lbl = opt_added
                .map(|o| o.label.clone())
                .unwrap_or_else(|| format!("精读新增 {} 篇", impact.diff.added.len()));
            labels.push(lbl.clone());
            all_topic_labels.push(lbl);
        }
        if want_completed {
            opt_ids.push("reread_completed".into());
            let lbl = opt_comp
                .map(|o| o.label.clone())
                .unwrap_or_else(|| format!("补读并复核 {} 篇", impact.diff.completed.len()));
            labels.push(lbl.clone());
            all_topic_labels.push(lbl);
            for comp in &impact.diff.completed {
                let key = if !comp.target.bib_key.is_empty() {
                    format!("@{}", comp.target.bib_key)
                } else {
                    comp.target.record_key.clone()
                };
                reads_for_rework.push(key);
            }
        }

        authorized_steps.push(FollowupAuthorizedStepPlan {
            step_name,
            workspace_name: ws_name,
            scope_mode: "notes_incremental".into(),
            approved_option_ids: opt_ids,
            approved_labels: labels,
            allowed_write_prefixes: vec![
                "notes/".into(),
                "references.bib".into(),
                "TASK.md".into(),
            ],
            watched_input_paths: build_watched_inputs_for_step(
                &["papers/included.json", "papers/to-fetch.md"],
                step_dto,
            ),
            allow_full_manuscript_rewrite: false,
            allow_outbound: false,
            added_record_keys: if want_added {
                impact
                    .diff
                    .added
                    .iter()
                    .map(|r| r.record_key.clone())
                    .collect()
            } else {
                Vec::new()
            },
            completed_record_keys: if want_completed {
                impact
                    .diff
                    .completed
                    .iter()
                    .map(|c| c.target.record_key.clone())
                    .collect()
            } else {
                Vec::new()
            },
            removed_record_keys: impact
                .diff
                .removed
                .iter()
                .map(|r| r.record_key.clone())
                .collect(),
            current_attempt: 0,
            started_at: None,
            pre_start_saved_at: None,
            bound_worktree_path: None,
            keep_frozen_fingerprint: None,
            keep_verdict_fingerprint: None,
            check_completed_at: None,
            baseline_file_hashes: None,
            report_baseline: None,
            revision_passages: Vec::new(),
        });
    }

    // 2) 检查大纲步（check_outline）：仅授权产出检查结果 outline-check.md，禁止改写大纲正文或初稿全文
    if normalized_selected.iter().any(|x| x == "check_outline") {
        let opt_outline = find_opt("check_outline");
        let step_name = opt_outline
            .and_then(|o| o.target_step_name.clone())
            .or_else(|| {
                cfg.steps
                    .iter()
                    .find(|s| {
                        s.skills
                            .iter()
                            .any(|k| k == "review-framework" || k == "proposal-writer")
                            || s.expected_artifacts
                                .iter()
                                .any(|a| normalize_rel_path(a) == "outline.md")
                    })
                    .map(|s| s.name.clone())
            })
            .unwrap_or_else(|| "综述大纲".into());
        let step_dto = resolve_step_dto(&cfg.steps, &step_name);
        let ws_name = step_dto
            .map(|s| s.workspace_name.clone())
            .filter(|w| !w.is_empty())
            .unwrap_or_else(|| "outline".into());
        let lbl = opt_outline
            .map(|o| o.label.clone())
            .unwrap_or_else(|| "检查大纲".into());
        all_topic_labels.push(lbl.clone());

        authorized_steps.push(FollowupAuthorizedStepPlan {
            step_name,
            workspace_name: ws_name,
            scope_mode: "outline_check_only".into(),
            approved_option_ids: vec!["check_outline".into()],
            approved_labels: vec![lbl],
            allowed_write_prefixes: vec!["outline-check.md".into(), "TASK.md".into()],
            watched_input_paths: build_watched_inputs_for_step(
                &[
                    "papers/included.json",
                    "notes/index.json",
                    "references.bib",
                    "outline.md",
                ],
                step_dto,
            ),
            allow_full_manuscript_rewrite: false,
            allow_outbound: false,
            added_record_keys: Vec::new(),
            completed_record_keys: Vec::new(),
            removed_record_keys: impact
                .diff
                .removed
                .iter()
                .map(|r| r.record_key.clone())
                .collect(),
            current_attempt: 0,
            started_at: None,
            pre_start_saved_at: None,
            bound_worktree_path: None,
            keep_frozen_fingerprint: None,
            keep_verdict_fingerprint: None,
            check_completed_at: None,
            baseline_file_hashes: None,
            report_baseline: None,
            revision_passages: Vec::new(),
        });
    }

    // 3) 初稿步：检查引用只出报告；「只改受影响段落」只能改清单列出的段落。
    // 链上按步骤名认领，同一步只能有一项，两样都勾时并成一项
    let want_check = normalized_selected.iter().any(|x| x == "check_draft_citations");
    let want_revise = normalized_selected.iter().any(|x| x == local_revision::OPTION);
    if want_check || want_revise {
        let passages = if want_revise {
            affected_passages(root, &impact.groups)
        } else {
            Vec::new()
        };
        if want_revise && passages.is_empty() {
            return Err("影响清单里现在没有能定位到段落的稿件位置，不能只改受影响段落".into());
        }
        let opt_draft = find_opt("check_draft_citations").filter(|_| want_check);
        let opt_revise = find_opt(local_revision::OPTION).filter(|_| want_revise);
        let step_name = opt_draft
            .or(opt_revise)
            .and_then(|o| o.target_step_name.clone())
            .or_else(|| {
                cfg.steps
                    .iter()
                    .find(|s| {
                        s.skills
                            .iter()
                            .any(|k| k == "review-writing" || k == "research-writing")
                            || s.expected_artifacts
                                .iter()
                                .any(|a| normalize_rel_path(a).starts_with("manuscript/"))
                    })
                    .map(|s| s.name.clone())
            })
            .unwrap_or_else(|| "综述初稿".into());
        let step_dto = resolve_step_dto(&cfg.steps, &step_name);
        let ws_name = step_dto
            .map(|s| s.workspace_name.clone())
            .filter(|w| !w.is_empty())
            .unwrap_or_else(|| "draft".into());
        let mut opt_ids = Vec::new();
        let mut labels = Vec::new();
        if want_check {
            opt_ids.push("check_draft_citations".to_string());
            labels.push(opt_draft.map_or_else(|| "检查初稿引用".into(), |o| o.label.clone()));
        }
        if want_revise {
            opt_ids.push(local_revision::OPTION.to_string());
            labels.push(format!("只改受影响的 {} 段", passages.len()));
        }
        all_topic_labels.extend(labels.iter().cloned());
        let mut watched = vec![
            "papers/included.json",
            "notes/index.json",
            "references.bib",
            "outline.md",
            "manuscript/draft.md",
        ];
        for p in &passages {
            if !watched.contains(&p.file.as_str()) {
                watched.push(&p.file);
            }
        }

        authorized_steps.push(FollowupAuthorizedStepPlan {
            step_name,
            workspace_name: ws_name,
            scope_mode: if want_revise {
                local_revision::SCOPE
            } else {
                "draft_citation_check_only"
            }
            .into(),
            approved_option_ids: opt_ids,
            approved_labels: labels,
            allowed_write_prefixes: if want_revise {
                local_revision::write_prefixes(&passages, want_check)
            } else {
                vec!["manuscript/citation-check.md".into(), "TASK.md".into()]
            },
            watched_input_paths: build_watched_inputs_for_step(&watched, step_dto),
            allow_full_manuscript_rewrite: false,
            allow_outbound: false,
            added_record_keys: Vec::new(),
            completed_record_keys: Vec::new(),
            removed_record_keys: impact
                .diff
                .removed
                .iter()
                .map(|r| r.record_key.clone())
                .collect(),
            current_attempt: 0,
            started_at: None,
            pre_start_saved_at: None,
            bound_worktree_path: None,
            keep_frozen_fingerprint: None,
            keep_verdict_fingerprint: None,
            check_completed_at: None,
            baseline_file_hashes: None,
            report_baseline: None,
            revision_passages: passages,
        });
    }

    if authorized_steps.is_empty() {
        return Err("所选跟进范围未能匹配到有效的项目步骤".into());
    }

    let chain_names: Vec<String> = authorized_steps
        .iter()
        .map(|s| s.step_name.clone())
        .collect();
    let draft = ReworkDraft {
        from_step: source_step_name.clone(),
        to_step: source_step_name.clone(),
        to_workspace_id: source_ws_id,
        to_workspace_name: source_ws_name.clone(),
        topics: all_topic_labels,
        reason: redact(&impact.diff.headline),
        clues: String::new(),
        scale: None,
        chain: chain_names,
        reads: reads_for_rework,
        origin: Some("impact_followup".into()),
        requested_by: Some("主对话补料影响清单".into()),
        auto: false,
        anchor_saved_at: Some(anchor_saved_at.clone()),
    };

    let rework = create_rework_at(root, draft)?;
    let plan = FollowupChainPlan {
        rework_id: rework.id.clone(),
        source_step_name,
        source_workspace_name: source_ws_name,
        source_version_id,
        anchor_saved_at,
        selected_option_ids: normalized_selected,
        created_at: rework.sent_at.clone(),
        steps: authorized_steps,
    };
    write_plan_at(root, &plan)?;
    Ok(assemble_chain_status(root, &plan, rework))
}
