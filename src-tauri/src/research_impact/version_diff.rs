//! 项目级文献清单只读数据源读取、候选副本识别与 Git 历史上一正式版提取（T17a，自 `research_impact.rs` 拆出）。

use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::lit_watch::{match_papers_pdfs_readonly, ToFetchProbe};
use crate::projects::{AcceptanceLogEntry, StepDto};
use crate::sessions;

use super::{
    compare_included_records, extract_records_array, locate_record_line, normalize_bib_key,
    parse_included_records_from_text, pdf_basename_lower, redact, str_field, NoteIndexRow,
    NormalizedRecord, RecordComparisonResult, ResearchVersionDiffDto,
};

const GIT_READ_TIMEOUT: Duration = Duration::from_secs(15);

pub(super) fn canonical_project_root(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("项目路径不能为空".into());
    }
    let root = crate::paths::canonicalize_plain(Path::new(&sessions::expand_tilde(trimmed)))
        .map_err(|e| format!("项目路径无效：{e}"))?;
    if !root.is_dir() {
        return Err("项目路径不是目录".into());
    }
    Ok(root)
}

fn is_pending_or_paywall_title(title: &str) -> bool {
    let t = title.trim();
    t.contains("待确认") || t.contains("待获取") || t.contains("付费墙") || t.contains("缺全文")
}

pub(super) fn resolve_literature_step<'a>(
    steps: &'a [StepDto],
    requested: Option<&str>,
) -> Option<(usize, &'a StepDto)> {
    if let Some(req) = requested.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some((i, st)) = steps.iter().enumerate().find(|(_, s)| {
            s.name == req || (!s.workspace_name.is_empty() && s.workspace_name == req)
        }) {
            return Some((i, st));
        }
    }
    steps
        .iter()
        .enumerate()
        .find(|(_, s)| {
            s.human_tasks
                .iter()
                .any(|h| is_pending_or_paywall_title(&h.title))
        })
        .or_else(|| {
            steps.iter().enumerate().find(|(_, s)| {
                s.skills.iter().any(|sk| sk == "lit-search")
                    || s.expected_artifacts
                        .iter()
                        .any(|a| a.replace('\\', "/") == "papers/included.json")
            })
        })
}

fn valid_git_hex_sha(sha: &str) -> bool {
    let s = sha.trim();
    (7..=64).contains(&s.len()) && s.chars().all(|c| c.is_ascii_hexdigit())
}

fn git_readonly_stdout(root: &Path, args: &[&str]) -> Result<String, String> {
    let out = crate::git_exec::run_timed(root, args, GIT_READ_TIMEOUT)?;
    if out.timed_out {
        return Err("读取 Git 历史超时".into());
    }
    if !out.status.is_some_and(|s| s.success()) {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "Git 历史对象不存在".into()
        } else {
            stderr
        });
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn git_object_type(root: &Path, spec: &str) -> Option<String> {
    git_readonly_stdout(root, &["cat-file", "-t", spec])
        .ok()
        .map(|s| s.trim().to_string())
}

pub(super) fn parse_notes_index_at(root: &Path) -> (Option<String>, Vec<NoteIndexRow>) {
    let path = root.join("notes").join("index.json");
    let Ok(raw) = fs::read_to_string(&path) else {
        return (None, Vec::new());
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return (Some(raw), Vec::new());
    };
    let Some(arr) = extract_records_array(&parsed) else {
        return (Some(raw), Vec::new());
    };
    let mut rows = Vec::new();
    for item in arr {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let id = str_field(obj, &["id"]).to_string();
        let bib_key = normalize_bib_key(str_field(obj, &["bibKey", "bib_key"]));
        let fulltext_status =
            str_field(obj, &["fulltextStatus", "fulltext_status"]).to_ascii_lowercase();
        let note_path = str_field(obj, &["notePath", "note_path"]).replace('\\', "/");
        let supporting_info_only = obj
            .get("supportingInfoOnly")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let supporting_info_file =
            pdf_basename_lower(str_field(obj, &["supportingInfoFile", "supportingInfoPdf"]));
        let line = locate_record_line(&raw, &id, "", &bib_key, "");
        rows.push(NoteIndexRow {
            id,
            bib_key,
            fulltext_status,
            note_path,
            supporting_info_only,
            supporting_info_file,
            line,
        });
    }
    (Some(raw), rows)
}

pub(super) fn find_note_index_row<'a>(
    rows: &'a [NoteIndexRow],
    id: &str,
    bib_key: &str,
) -> Option<&'a NoteIndexRow> {
    if !id.is_empty() {
        if let Some(hit) = rows.iter().find(|r| r.id == id) {
            return Some(hit);
        }
    }
    if !bib_key.is_empty() {
        if let Some(hit) = rows
            .iter()
            .find(|r| !r.bib_key.is_empty() && r.bib_key == bib_key)
        {
            return Some(hit);
        }
    }
    None
}

/// 结合项目根 `papers/` 只读探测结果补齐目标记录的 `has_fulltext`（排除已核实为仅 SI 的同一文件）。
fn enrich_live_records_fulltext(
    root: &Path,
    records: &mut [NormalizedRecord],
    note_rows: &[NoteIndexRow],
) {
    let mut probe_indices = Vec::new();
    let mut probes = Vec::new();
    for (idx, rec) in records.iter().enumerate() {
        if rec.has_fulltext {
            continue;
        }
        probe_indices.push(idx);
        probes.push(ToFetchProbe {
            title: rec.title.clone(),
            url: if !rec.doi.is_empty() {
                format!("https://doi.org/{}", rec.doi)
            } else {
                String::new()
            },
        });
    }
    if probes.is_empty() {
        return;
    }
    let matched = match_papers_pdfs_readonly(root, &probes);
    for (probe_pos, rec_idx) in probe_indices.into_iter().enumerate() {
        let Some(Some(pdf_file)) = matched.get(probe_pos) else {
            continue;
        };
        let rec = &mut records[rec_idx];
        let matched_base = pdf_basename_lower(pdf_file);
        if let Some(idx_row) = find_note_index_row(note_rows, &rec.id, &rec.bib_key) {
            if idx_row.supporting_info_only
                && (idx_row.supporting_info_file.is_empty()
                    || idx_row.supporting_info_file == matched_base)
            {
                continue;
            }
        }
        rec.has_fulltext = true;
        if rec.pdf.is_empty() {
            rec.pdf = format!("papers/{pdf_file}");
            rec.pdf_base = matched_base;
        }
    }
}

/// 结合 `notes/index.json` 的历史精读状态校准上一版正式清单记录的 `has_fulltext`：
/// 若上一轮精读索引已记为 `fulltext`，不重复判为「补齐」；若索引记为 `abstract-only` / `unavailable` 且旧清单无 `pdf`，则保持 `false`。
fn calibrate_previous_records_fulltext(
    prev_records: &mut [NormalizedRecord],
    note_rows: &[NoteIndexRow],
) {
    for rec in prev_records.iter_mut() {
        if rec.has_fulltext {
            continue;
        }
        if let Some(idx_row) = find_note_index_row(note_rows, &rec.id, &rec.bib_key) {
            if idx_row.fulltext_status == "fulltext" {
                rec.has_fulltext = true;
            }
        }
    }
}

fn resolve_active_candidate_worktree(
    root: &Path,
    workspace_name: Option<&str>,
    explicit_worktree: Option<&str>,
) -> Option<(Option<String>, PathBuf)> {
    let root_str = root.to_string_lossy();
    if let Some(wt_raw) = explicit_worktree.map(str::trim).filter(|s| !s.is_empty()) {
        let wt = PathBuf::from(sessions::expand_tilde(wt_raw));
        if !crate::paths::same_path(&wt.to_string_lossy(), &root_str)
            && wt.join("papers").join("included.json").is_file()
        {
            return Some((None, wt));
        }
    }
    let ws_name = workspace_name?.trim();
    if ws_name.is_empty() {
        return None;
    }
    let conn = crate::workspaces::db().ok()?;
    let list = crate::workspaces::workspaces_of_repo(&conn, root).ok()?;
    let active = list
        .into_iter()
        .find(|w| w.name == ws_name && w.status == "active")?;
    let wt_path = PathBuf::from(&active.worktree_path);
    if crate::paths::same_path(&active.worktree_path, &root_str)
        || !wt_path.join("papers").join("included.json").is_file()
    {
        return None;
    }
    if active.merged_at.is_none() {
        return Some((Some(active.id), wt_path));
    }
    // 合并后未归档的保留副本：仅当分支相对基准存在新提交时才算新一轮候选
    if crate::workspaces::git_is_ancestor(&wt_path, "HEAD", &active.base_branch) == Ok(false) {
        return Some((Some(active.id), wt_path));
    }
    None
}

fn matching_step_saves(
    entries: &[AcceptanceLogEntry],
    workspace_id: Option<&str>,
    workspace_name: Option<&str>,
) -> Vec<AcceptanceLogEntry> {
    let ws_prefix = workspace_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|n| format!("{n} / "));
    let mut out: Vec<AcceptanceLogEntry> = entries
        .iter()
        .filter(|e| {
            if e.kind != crate::review_contract::KIND_PIPELINE_MERGE {
                return false;
            }
            if let Some(id) = workspace_id {
                if e.scene_ref.as_deref() == Some(id) {
                    return true;
                }
            }
            if let Some(prefix) = &ws_prefix {
                if e.goal_name.starts_with(prefix) {
                    return true;
                }
            }
            e.paths
                .iter()
                .any(|p| p.replace('\\', "/") == "papers/included.json")
        })
        .cloned()
        .collect();
    out.sort_by(|a, b| a.decided_at.cmp(&b.decided_at));
    out
}

fn pick_entry_commit_sha(entry: &AcceptanceLogEntry) -> Option<String> {
    if valid_git_hex_sha(&entry.version_id) {
        return Some(entry.version_id.trim().to_string());
    }
    entry
        .reviewed_sha
        .as_deref()
        .filter(|s| valid_git_hex_sha(s))
        .map(|s| s.trim().to_string())
}

fn format_candidate_headline(
    formal_count: usize,
    cand_count: usize,
    cmp: &RecordComparisonResult,
) -> String {
    let has_any = !cmp.added.is_empty()
        || !cmp.completed.is_empty()
        || !cmp.removed.is_empty()
        || !cmp.ambiguous.is_empty();
    if !has_any {
        return format!("当前正式清单 {formal_count} 篇（候选副本尚无清单差异）");
    }
    if !cmp.added.is_empty()
        && cmp.completed.is_empty()
        && cmp.removed.is_empty()
        && cmp.ambiguous.is_empty()
        && cand_count >= formal_count
    {
        return format!("候选比正式多 {} 篇，待审", cmp.added.len());
    }
    let mut parts = vec![
        format!("新增 {}", cmp.added.len()),
        format!("补齐 {}", cmp.completed.len()),
        format!("删除 {}", cmp.removed.len()),
    ];
    if !cmp.ambiguous.is_empty() {
        parts.push(format!("需你确认 {}", cmp.ambiguous.len()));
    }
    format!(
        "候选待审（正式 {formal_count} 篇，候选 {cand_count} 篇）：{}",
        parts.join("、")
    )
}

fn format_post_adoption_headline(
    prev_count: usize,
    formal_count: usize,
    cmp: &RecordComparisonResult,
) -> String {
    let mut parts = vec![
        format!("新增 {}", cmp.added.len()),
        format!("补齐 {}", cmp.completed.len()),
        format!("删除 {}", cmp.removed.len()),
    ];
    if !cmp.ambiguous.is_empty() {
        parts.push(format!("需你确认 {}", cmp.ambiguous.len()));
    }
    format!(
        "正式清单 {prev_count} → {formal_count}：{}",
        parts.join("、")
    )
}

pub(crate) fn compute_version_diff_at(
    root: &Path,
    requested_step: Option<&str>,
    explicit_candidate_worktree: Option<&str>,
) -> Result<ResearchVersionDiffDto, String> {
    let cfg = crate::projects::read_config_at(root).config;
    let step_match = resolve_literature_step(&cfg.steps, requested_step);
    let step_name = step_match.map(|(_, s)| s.name.clone());
    let workspace_name = step_match
        .map(|(_, s)| s.workspace_name.clone())
        .filter(|s| !s.is_empty());

    let (_, note_rows) = parse_notes_index_at(root);

    let candidate_wt = resolve_active_candidate_worktree(
        root,
        workspace_name.as_deref(),
        explicit_candidate_worktree,
    );

    let formal_inc_path = root.join("papers").join("included.json");
    let formal_raw = if formal_inc_path.is_file() {
        Some(
            fs::read_to_string(&formal_inc_path)
                .map_err(|e| format!("读取正式清单 papers/included.json 失败：{e}"))?,
        )
    } else {
        None
    };

    // 采纳前：存在活跃未合入候选副本
    if let Some((_, wt_path)) = candidate_wt {
        let cand_inc_path = wt_path.join("papers").join("included.json");
        let cand_raw = fs::read_to_string(&cand_inc_path)
            .map_err(|e| format!("读取候选副本 papers/included.json 失败：{e}"))?;
        let mut cand_records = parse_included_records_from_text(&cand_raw, true)?;
        enrich_live_records_fulltext(root, &mut cand_records, &note_rows);
        let wt_display = crate::paths::strip_verbatim(wt_path)
            .to_string_lossy()
            .into_owned();

        let Some(formal_text) = formal_raw else {
            return Ok(ResearchVersionDiffDto {
                mode: "no_formal_baseline".into(),
                freshness: "no_baseline".into(),
                freshness_label: "尚无正式版本".into(),
                freshness_reason: None,
                step_name,
                workspace_name,
                candidate_worktree_path: Some(wt_display),
                formal_count: 0,
                previous_formal_count: None,
                candidate_count: Some(cand_records.len()),
                current_version_id: None,
                previous_version_id: None,
                added: Vec::new(),
                completed: Vec::new(),
                removed: Vec::new(),
                unchanged_count: 0,
                ambiguous: Vec::new(),
                has_changes: false,
                headline: format!(
                    "首轮候选 {} 篇待审，尚无已保存正式清单",
                    cand_records.len()
                ),
            });
        };

        let mut formal_records = parse_included_records_from_text(&formal_text, true)?;
        calibrate_previous_records_fulltext(&mut formal_records, &note_rows);
        let cmp = compare_included_records(&formal_records, &cand_records);
        let formal_count = cmp.base_count;
        let cand_count = cmp.target_count;
        let has_changes = !cmp.added.is_empty()
            || !cmp.completed.is_empty()
            || !cmp.removed.is_empty()
            || !cmp.ambiguous.is_empty();
        let headline = format_candidate_headline(formal_count, cand_count, &cmp);

        return Ok(ResearchVersionDiffDto {
            mode: "candidate_vs_formal".into(),
            freshness: "candidate_pending".into(),
            freshness_label: "候选待审（下游仍用正式版本）".into(),
            freshness_reason: None,
            step_name,
            workspace_name,
            candidate_worktree_path: Some(wt_display),
            formal_count,
            previous_formal_count: None,
            candidate_count: Some(cand_count),
            current_version_id: None,
            previous_version_id: None,
            added: cmp.added,
            completed: cmp.completed,
            removed: cmp.removed,
            unchanged_count: cmp.unchanged_count,
            ambiguous: cmp.ambiguous,
            has_changes,
            headline,
        });
    }

    // 采纳后（或无候选）：核对项目根正式清单与上一版正式清单
    let Some(formal_text) = formal_raw else {
        return Ok(ResearchVersionDiffDto {
            mode: "no_formal_baseline".into(),
            freshness: "no_baseline".into(),
            freshness_label: "尚无正式版本".into(),
            freshness_reason: None,
            step_name,
            workspace_name,
            candidate_worktree_path: None,
            formal_count: 0,
            previous_formal_count: None,
            candidate_count: None,
            current_version_id: None,
            previous_version_id: None,
            added: Vec::new(),
            completed: Vec::new(),
            removed: Vec::new(),
            unchanged_count: 0,
            ambiguous: Vec::new(),
            has_changes: false,
            headline: "尚无已保存的正式文献清单".into(),
        });
    };

    let mut current_records = parse_included_records_from_text(&formal_text, true)?;
    enrich_live_records_fulltext(root, &mut current_records, &note_rows);
    let formal_count = current_records.len();

    // 查询工作区表拿历史 workspace_id（若存在），用于在验收账本中精确匹配 scene_ref
    let known_ws_id = workspace_name.as_deref().and_then(|ws_name| {
        let conn = crate::workspaces::db().ok()?;
        let list = crate::workspaces::workspaces_of_repo(&conn, root).ok()?;
        list.into_iter().find(|w| w.name == ws_name).map(|w| w.id)
    });

    let all_logs = crate::projects::read_acceptance_log_at(root);
    let saves = matching_step_saves(&all_logs, known_ws_id.as_deref(), workspace_name.as_deref());

    let make_unknown = |reason: String, cur_ver: Option<String>| ResearchVersionDiffDto {
        mode: "formal_vs_previous".into(),
        freshness: "unknown".into(),
        freshness_label: "无法判断是否最新".into(),
        freshness_reason: Some(redact(&reason)),
        step_name: step_name.clone(),
        workspace_name: workspace_name.clone(),
        candidate_worktree_path: None,
        formal_count,
        previous_formal_count: None,
        candidate_count: None,
        current_version_id: cur_ver,
        previous_version_id: None,
        added: Vec::new(),
        completed: Vec::new(),
        removed: Vec::new(),
        unchanged_count: 0,
        ambiguous: Vec::new(),
        has_changes: false,
        headline: "无法判断是否最新".into(),
    };

    if saves.is_empty() {
        return Ok(make_unknown(
            "未找到验收保存记录（.ccode/acceptance-log.jsonl 中无该步骤的合并记录），无法读取上一版正式清单"
                .into(),
            None,
        ));
    }

    if git_readonly_stdout(root, &["rev-parse", "--git-dir"]).is_err() {
        let cur_ver = saves.last().and_then(pick_entry_commit_sha);
        return Ok(make_unknown(
            "当前项目目录缺少 Git 历史库，无法读取上一版正式清单".into(),
            cur_ver,
        ));
    }

    let latest_save = saves.last().unwrap();
    let Some(latest_sha) = pick_entry_commit_sha(latest_save) else {
        return Ok(make_unknown(
            "最新一条验收保存记录缺少有效的 Git 提交号，无法定位上一版正式清单".into(),
            None,
        ));
    };

    if git_object_type(root, &latest_sha).as_deref() != Some("commit") {
        let short_sha: String = latest_sha.chars().take(8).collect();
        return Ok(make_unknown(
            format!("Git 历史中找不到验收记录指向的提交 {short_sha}，无法读取上一版正式清单"),
            Some(latest_sha),
        ));
    }

    let parent_spec = format!("{latest_sha}^1");
    let parent_is_commit = git_object_type(root, &parent_spec).as_deref() == Some("commit");

    if saves.len() == 1 {
        if !parent_is_commit {
            return Ok(ResearchVersionDiffDto {
                mode: "initial_formal".into(),
                freshness: "initial".into(),
                freshness_label: "首个正式版本".into(),
                freshness_reason: None,
                step_name,
                workspace_name,
                candidate_worktree_path: None,
                formal_count,
                previous_formal_count: None,
                candidate_count: None,
                current_version_id: Some(latest_sha),
                previous_version_id: None,
                added: Vec::new(),
                completed: Vec::new(),
                removed: Vec::new(),
                unchanged_count: formal_count,
                ambiguous: Vec::new(),
                has_changes: false,
                headline: format!("首个正式清单已保存（共 {formal_count} 篇）"),
            });
        }
        let parent_blob_spec = format!("{parent_spec}:papers/included.json");
        if git_object_type(root, &parent_blob_spec).as_deref() != Some("blob") {
            return Ok(ResearchVersionDiffDto {
                mode: "initial_formal".into(),
                freshness: "initial".into(),
                freshness_label: "首个正式版本".into(),
                freshness_reason: None,
                step_name,
                workspace_name,
                candidate_worktree_path: None,
                formal_count,
                previous_formal_count: None,
                candidate_count: None,
                current_version_id: Some(latest_sha),
                previous_version_id: None,
                added: Vec::new(),
                completed: Vec::new(),
                removed: Vec::new(),
                unchanged_count: formal_count,
                ambiguous: Vec::new(),
                has_changes: false,
                headline: format!("首个正式清单已保存（共 {formal_count} 篇）"),
            });
        }
    }

    // 读取上一版正式清单：优先取合并提交第一父 `<latest_sha>^1:papers/included.json`，否则回退上一条保存记录提交号
    let mut candidate_prev_refs: Vec<String> = Vec::new();
    if valid_git_hex_sha(&latest_save.version_id) && parent_is_commit {
        candidate_prev_refs.push(parent_spec);
    }
    if saves.len() >= 2 {
        let prev_save = &saves[saves.len() - 2];
        if let Some(prev_sha) = pick_entry_commit_sha(prev_save) {
            if !candidate_prev_refs.iter().any(|r| r == &prev_sha) {
                candidate_prev_refs.push(prev_sha);
            }
        }
    }

    if candidate_prev_refs.is_empty() {
        return Ok(make_unknown(
            "上一轮验收保存记录缺少有效的 Git 提交号，无法读取上一版正式清单".into(),
            Some(latest_sha),
        ));
    }

    let mut loaded_prev: Option<(String, String)> = None;
    let mut last_err = String::new();
    for git_ref in &candidate_prev_refs {
        let show_spec = format!("{git_ref}:papers/included.json");
        match git_readonly_stdout(root, &["show", &show_spec]) {
            Ok(text) => {
                loaded_prev = Some((git_ref.clone(), text));
                break;
            }
            Err(e) => {
                last_err = e;
            }
        }
    }

    let Some((prev_ref, prev_raw)) = loaded_prev else {
        return Ok(make_unknown(
            format!("无法从 Git 历史读取上一版 papers/included.json：{last_err}"),
            Some(latest_sha),
        ));
    };

    let mut prev_records = match parse_included_records_from_text(&prev_raw, true) {
        Ok(list) => list,
        Err(e) => {
            return Ok(make_unknown(
                format!("上一版正式清单无法解析：{e}"),
                Some(latest_sha),
            ));
        }
    };
    calibrate_previous_records_fulltext(&mut prev_records, &note_rows);

    let cmp = compare_included_records(&prev_records, &current_records);
    let prev_count = cmp.base_count;
    let has_changes = !cmp.added.is_empty()
        || !cmp.completed.is_empty()
        || !cmp.removed.is_empty()
        || !cmp.ambiguous.is_empty();
    let headline = format_post_adoption_headline(prev_count, formal_count, &cmp);

    Ok(ResearchVersionDiffDto {
        mode: "formal_vs_previous".into(),
        freshness: "compared".into(),
        freshness_label: "已对比上一正式版本".into(),
        freshness_reason: None,
        step_name,
        workspace_name,
        candidate_worktree_path: None,
        formal_count,
        previous_formal_count: Some(prev_count),
        candidate_count: None,
        current_version_id: Some(latest_sha),
        previous_version_id: Some(prev_ref),
        added: cmp.added,
        completed: cmp.completed,
        removed: cmp.removed,
        unchanged_count: cmp.unchanged_count,
        ambiguous: cmp.ambiguous,
        has_changes,
        headline,
    })
}
