//! 「只改受影响段落」：授权落到具体段落，开工前核对底稿，进行中逐段比对越界改动。
//! 只报告，不拦也不回退；改完照常走正式审阅，由用户决定要不要保存。

use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

use crate::research_impact::{first_out_of_scope_change, missing_passages, AffectedPassageDto};

use super::snapshot::{path_allowed_by_prefixes, redact, snapshot_worktree_protected_hashes};
use super::FollowupAuthorizedStepPlan;

pub(super) const SCOPE: &str = "draft_local_revision";
pub(super) const OPTION: &str = "revise_affected_passages";

fn target_files(passages: &[AffectedPassageDto]) -> BTreeSet<&str> {
    passages.iter().map(|p| p.file.as_str()).collect()
}

/// 稿件本身、数字登记（正文改了数字要跟着改）
pub(super) fn write_prefixes(passages: &[AffectedPassageDto], with_check: bool) -> Vec<String> {
    let mut out: Vec<String> = target_files(passages).into_iter().map(String::from).collect();
    out.push("manuscript/numbers.json".into());
    if with_check {
        out.push("manuscript/citation-check.md".into());
    }
    out.push("TASK.md".into());
    out
}

fn same_text(a: &str, b: &str) -> bool {
    a.lines().map(str::trim_end).eq(b.lines().map(str::trim_end))
}

/// 开工（或按新版重开）前的核对。`fresh` 为首次开工：工作区底稿必须和项目里的是同一份
pub(super) fn start_problem(
    root: &Path,
    step: &FollowupAuthorizedStepPlan,
    worktree: Option<&Path>,
    fresh: bool,
) -> Option<String> {
    if step.scope_mode != SCOPE {
        return None;
    }
    let Some(wt) = worktree.filter(|p| p.is_dir()) else {
        return Some("这一项要在工作区里改，没有找到工作区".into());
    };
    for file in target_files(&step.revision_passages) {
        let Ok(formal) = fs::read_to_string(root.join(file)) else {
            return Some(format!("项目里读不到稿件 {file}"));
        };
        let wanted = step.revision_passages.iter().filter(|p| p.file == file);
        let gone = missing_passages(&formal, wanted);
        if !gone.is_empty() {
            let lines: Vec<String> = gone.iter().map(usize::to_string).collect();
            return Some(format!(
                "{file} 里选定的段落已经变了（原第 {} 行）。请停止这条跟进链，再从影响清单重新选",
                lines.join("、")
            ));
        }
        let draft = fs::read_to_string(wt.join(file)).unwrap_or_default();
        if fresh && !same_text(&draft, &formal) {
            return Some(format!(
                "工作区「{}」里的 {file} 和项目里的不是同一版。请先保存或放弃工作区里的改动并更新到最新，再开始",
                step.workspace_name
            ));
        }
    }
    None
}

/// 进行中的越界改动，每条一句；没有底稿可比时如实说明
pub(super) fn scope_violations(
    root: &Path,
    rework_id: &str,
    step: &FollowupAuthorizedStepPlan,
) -> Vec<String> {
    if step.scope_mode != SCOPE || step.current_attempt == 0 {
        return Vec::new();
    }
    let Some(wt) = step.bound_worktree_path.as_deref().map(Path::new).filter(|p| p.is_dir()) else {
        return vec!["找不到这一项的工作区，没法核对有没有改到别处".into()];
    };
    let base_dir = super::snapshot::snapshot_files_dir(
        root,
        rework_id,
        &step.workspace_name,
        step.current_attempt,
    );
    let mut out = Vec::new();
    for file in target_files(&step.revision_passages) {
        let Ok(baseline) = fs::read_to_string(base_dir.join(file)) else {
            out.push(format!("{file} 没有开工时的底稿，没法核对"));
            continue;
        };
        let Ok(now) = fs::read_to_string(wt.join(file)) else {
            out.push(format!("{file} 在工作区里不见了"));
            continue;
        };
        let approved: Vec<_> = step.revision_passages.iter().filter(|p| p.file == file).collect();
        if let Some(line) = first_out_of_scope_change(&baseline, &now, &approved) {
            out.push(format!("{file} 改到了选定段落之外，从原稿第 {line} 行附近开始"));
        }
    }
    if let Some(before) = &step.baseline_file_hashes {
        let now = snapshot_worktree_protected_hashes(wt);
        let names: BTreeSet<&String> = before.keys().chain(now.keys()).collect();
        for name in names {
            if before.get(name) != now.get(name)
                && !path_allowed_by_prefixes(name, &step.allowed_write_prefixes)
            {
                out.push(format!("{name} 不在这一项的范围里，但有改动"));
            }
        }
    }
    out.iter().map(|s| redact(s)).collect()
}
