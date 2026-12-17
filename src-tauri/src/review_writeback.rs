//! 独立会审结构化建议解析、版本与冲突核对预览及任务书单次 CAS 写回（T16b，验收 A36）。
//!
//! 核心规则：
//! - 仅从意见台账中已计入的首轮正式意见（`status == "submitted"`）里解析 ```mesa-task-edits 代码块，
//!   迟到（`late`）、重复（已忽略）、缺席（`absent`）的回复一律不解析；
//! - 字段校验与模型提议（`task_drafts::validate_task_edit_fields`）严格共用同一口径；
//! - 预览以当前任务书草稿为基准，逐条判定「可应用 / 冲突（具体原因）/ 已采纳」，并在基线 `revision` 变化时提示
//!   「任务书在会审后已被更新」及会审发起时版本与当前版本的行级差异；
//! - 写回仅应用用户最终确认的条目：同一 `project_config_lock` 内执行一次 `expected_revision` CAS 写入，
//!   任何一条冲突或版本漂移均整体拒绝（绝不部分写入），写入后记一条 `review` 来源快照并回标会审记录的已采纳列表，
//!   绝不改动模型自写的 `.ccode/local/task-proposals/<slug>.json`；
//! - 所有出站预览、结论与差异文本均经 `sessions::redact_sensitive_text` 脱敏。

use crate::desk_broker::review::{
    read_reviews_file, redact_record, resolve_project_root, sanitize_limited_opinion_text,
    write_reviews_file, AdoptedReviewSuggestionDto, IndependentReviewRecordDto,
    ReviewSuggestionDto, ReviewerEvidenceDto, ReviewerLedgerEntryDto,
};
use crate::sessions::{self, redact_sensitive_text};
use crate::task_drafts::{
    append_snapshot_with_meta_in_lock, build_history_dto, draft_revision,
    ensure_disk_baseline_in_lock, ensure_no_symlink_along, find_unique_subslice,
    locate_h2_section_bounds, read_history_index, read_snapshot_text, read_task_draft_at,
    resolve_step_paths, split_normalized_lines, validate_task_edit_fields, TaskDraftDto,
    TaskDraftHistoryDto,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::Path;

pub const TASK_EDITS_FENCE_TAG: &str = "mesa-task-edits";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewSuggestionEditDto {
    pub section: String,
    /// `"add"` | `"replace"` | `"remove"`
    pub op: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewWritebackOverrideDto {
    pub suggestion_id: String,
    pub edit: ReviewSuggestionEditDto,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewWritebackPreviewInputDto {
    pub project_root: String,
    pub review_id: String,
    pub suggestion_ids: Vec<String>,
    #[serde(default)]
    pub overrides: Vec<ReviewWritebackOverrideDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WritebackDiffLineDto {
    /// `"context"` | `"add"` | `"remove"`
    pub kind: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewWritebackItemPreviewDto {
    pub suggestion_id: String,
    pub title: String,
    pub source_reviewers: Vec<String>,
    pub effective_edit: ReviewSuggestionEditDto,
    pub is_overridden: bool,
    /// `"applicable"` | `"conflict"` | `"already_adopted"`
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conflict_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adopted_revision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_section_body: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewWritebackPreviewDto {
    pub review_id: String,
    pub target_step: String,
    pub draft_rel_path: String,
    pub baseline_revision: Option<String>,
    pub current_revision: Option<String>,
    pub baseline_changed: bool,
    pub baseline_snapshot_found: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline_missing_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_text: Option<String>,
    #[serde(default)]
    pub baseline_diff_lines: Vec<WritebackDiffLineDto>,
    pub items: Vec<ReviewWritebackItemPreviewDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merged_preview_text: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewWritebackConfirmItemDto {
    pub suggestion_id: String,
    pub edit: ReviewSuggestionEditDto,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewWritebackApplyInputDto {
    pub project_root: String,
    pub review_id: String,
    pub expected_revision: Option<String>,
    pub confirmed_items: Vec<ReviewWritebackConfirmItemDto>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewWritebackApplyResultDto {
    pub draft: TaskDraftDto,
    pub history: TaskDraftHistoryDto,
    pub review: IndependentReviewRecordDto,
    pub applied_suggestion_ids: Vec<String>,
}

fn clip_text(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() { format!("{head}…") } else { head }
}

fn sanitize_slot_token(slot_id: &str) -> String {
    let tok: String = slot_id
        .trim()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .collect();
    if tok.is_empty() { "slot".into() } else { tok }
}

/// 严格校验一段 `mesa-task-edits` JSON 数组文本（与 `task_drafts::parse_proposals_at` 共用 `validate_task_edit_fields`）。
pub fn parse_task_edits_json(raw_json: &str) -> Result<Vec<ReviewSuggestionEditDto>, String> {
    let trimmed = raw_json.trim();
    if trimmed.is_empty() {
        return Err("结构化修改代码块内容为空".into());
    }
    let root_val: Value = serde_json::from_str(trimmed).map_err(|e| {
        format!("结构化修改 JSON 格式错误（第 {} 行第 {} 列）：{e}", e.line(), e.column())
    })?;
    let arr = root_val
        .as_array()
        .ok_or_else(|| "结构化修改代码块顶层必须是 JSON 数组".to_string())?;
    let mut out = Vec::with_capacity(arr.len());
    for (i, item) in arr.iter().enumerate() {
        let idx_1 = i + 1;
        let obj = item
            .as_object()
            .ok_or_else(|| format!("第 {idx_1} 条结构化修改必须是 JSON 对象"))?;
        let (section, op, before, after, reason) = validate_task_edit_fields(obj, idx_1, None)?;
        out.push(ReviewSuggestionEditDto { section, op, before, after, reason });
    }
    Ok(out)
}

fn validate_edit_struct(edit: &ReviewSuggestionEditDto) -> Result<ReviewSuggestionEditDto, String> {
    let mut obj = Map::new();
    obj.insert("section".into(), Value::String(edit.section.clone()));
    obj.insert("op".into(), Value::String(edit.op.clone()));
    if let Some(ref b) = edit.before { obj.insert("before".into(), Value::String(b.clone())); }
    if let Some(ref a) = edit.after { obj.insert("after".into(), Value::String(a.clone())); }
    obj.insert("reason".into(), Value::String(edit.reason.clone()));
    let (section, op, before, after, reason) = validate_task_edit_fields(&obj, 1, None)?;
    Ok(ReviewSuggestionEditDto { section, op, before, after, reason })
}

/// 从单条已计入的正式意见正文中提取合法 `mesa-task-edits` 代码块，并返回剥离该代码块后的纯文字段落。
/// 代码块缺失、未闭合或 JSON 校验不通过时返回空编辑列表，由调用方回退为普通文字建议。
pub fn extract_fenced_task_edits(opinion_text: &str) -> (Vec<ReviewSuggestionEditDto>, String) {
    let mut valid_edits = Vec::new();
    let mut prose_lines = Vec::new();
    let mut in_edit_fence = false;
    let mut fence_buf = Vec::new();

    for line in opinion_text.lines() {
        let trimmed = line.trim();
        if !in_edit_fence {
            if let Some(rest) = trimmed.strip_prefix("```") {
                if rest.trim().eq_ignore_ascii_case(TASK_EDITS_FENCE_TAG) {
                    in_edit_fence = true;
                    fence_buf.clear();
                    continue;
                }
            }
            prose_lines.push(line);
        } else if trimmed == "```" {
            in_edit_fence = false;
            let raw_block = fence_buf.join("\n");
            if let Ok(parsed) = parse_task_edits_json(&raw_block) {
                valid_edits.extend(parsed);
            }
            fence_buf.clear();
        } else {
            fence_buf.push(line);
        }
    }
    (valid_edits, prose_lines.join("\n"))
}

/// 仅从台账中 `status == "submitted"` 的正式意见提取建议：
/// - 含合法 `mesa-task-edits` 时产出带 `edit` 与稳定 ID（`<reviewId>-<slot>-edit-<k>`）的结构化建议；
/// - 解析不出合法结构化修改的意见，回退为文字建议（`edit = None`，稳定 ID `<reviewId>-<slot>-sug-<k>`）。
pub(crate) fn extract_suggestions_from_submitted(
    review_id: &str,
    submitted: &[&ReviewerLedgerEntryDto],
    evidences: &[ReviewerEvidenceDto],
    adopted: &[AdoptedReviewSuggestionDto],
    is_limited: bool,
) -> Vec<ReviewSuggestionDto> {
    let clean_fn = |s: &str| {
        if is_limited {
            sanitize_limited_opinion_text(s)
        } else {
            redact_sensitive_text(s)
        }
    };
    let mut out = Vec::new();
    let mut fallback_count = 0usize;

    for entry in submitted {
        if entry.status != "submitted" || entry.opinion_text.trim().is_empty() {
            continue;
        }
        let slot_tok = sanitize_slot_token(&entry.slot_id);
        let ev_refs: Vec<String> = evidences
            .iter()
            .filter(|ev| ev.reviewer_alias == entry.alias)
            .map(|ev| redact_sensitive_text(&format!("{}:{}", ev.file, ev.location)))
            .collect();
        let reviewer_label = redact_sensitive_text(&entry.alias);
        let (edits, prose_only) = extract_fenced_task_edits(&entry.opinion_text);

        if !edits.is_empty() {
            for (idx, raw_ed) in edits.into_iter().enumerate() {
                let id = format!("{review_id}-{slot_tok}-edit-{}", idx + 1);
                let clean_ed = ReviewSuggestionEditDto {
                    section: redact_sensitive_text(&raw_ed.section),
                    op: raw_ed.op.clone(),
                    before: raw_ed.before.as_deref().map(redact_sensitive_text),
                    after: raw_ed.after.as_deref().map(&clean_fn),
                    reason: clean_fn(&raw_ed.reason),
                };
                let op_label = match clean_ed.op.as_str() {
                    "add" => "新增",
                    "replace" => "替换",
                    "remove" => "删除",
                    other => other,
                };
                let title = clip_text(
                    &format!("[## {}] {op_label}：{}", clean_ed.section, clean_ed.reason),
                    64,
                );
                let adopted_revision = adopted
                    .iter()
                    .find(|a| a.suggestion_id == id)
                    .map(|a| a.adopted_revision.clone());
                out.push(ReviewSuggestionDto {
                    id,
                    title,
                    detail: clean_ed.reason.clone(),
                    source_reviewers: vec![reviewer_label.clone()],
                    evidence_refs: ev_refs.clone(),
                    edit: Some(clean_ed),
                    adopted_revision,
                });
            }
            continue;
        }

        // 解析不出结构化修改时，回退提取文字建议（不带 edit，仅能放进主对话输入框）
        let mut slot_sug_idx = 0usize;
        for raw_line in prose_only.lines() {
            if fallback_count >= 8 {
                break;
            }
            let trimmed = raw_line
                .trim()
                .trim_start_matches(|c: char| {
                    matches!(c, '-' | '*' | '•') || c.is_ascii_digit() || c == '.' || c == '、'
                })
                .trim();
            if trimmed.starts_with("```") || trimmed.chars().count() < 6 {
                continue;
            }
            slot_sug_idx += 1;
            fallback_count += 1;
            let clean_line = clean_fn(trimmed);
            out.push(ReviewSuggestionDto {
                id: format!("{review_id}-{slot_tok}-sug-{slot_sug_idx}"),
                title: clip_text(&clean_line, 48),
                detail: clean_line,
                source_reviewers: vec![reviewer_label.clone()],
                evidence_refs: ev_refs.clone(),
                edit: None,
                adopted_revision: None,
            });
        }
    }
    out
}

/// 独立会审创建时在同锁内确保当前磁盘草稿已存入本地历史快照，便于后续展示基线版本差异。
pub(crate) fn ensure_current_draft_snapshot_in_lock(
    root: &Path,
    step_name: &str,
) -> Result<(), String> {
    let (slug, rel) = resolve_step_paths(root, step_name)?;
    ensure_no_symlink_along(root, &rel)?;
    let cur = fs::read_to_string(root.join(&rel)).ok();
    let mut index = read_history_index(root, &slug);
    ensure_disk_baseline_in_lock(root, &slug, &mut index, cur.as_deref())
}

/// 撤销 `source == "review"` 的任务书快照时，在同锁内同步回退会审记录中的已采纳标记。
pub(crate) fn revert_adopted_review_suggestions_in_lock(
    root: &Path,
    review_id: &str,
    suggestion_ids: &[String],
) {
    if suggestion_ids.is_empty() {
        return;
    }
    let Ok(mut file) = read_reviews_file(root) else {
        return;
    };
    let Some(rec) = file.reviews.iter_mut().find(|r| r.review_id == review_id) else {
        return;
    };
    let remove_set: HashSet<&str> = suggestion_ids.iter().map(String::as_str).collect();
    let before_len = rec.adopted_suggestions.len();
    rec.adopted_suggestions
        .retain(|a| !remove_set.contains(a.suggestion_id.as_str()));
    if rec.adopted_suggestions.len() != before_len {
        rec.updated_at = sessions::now_iso();
        let _ = write_reviews_file(root, &file);
    }
}

fn find_history_snapshot_by_revision(
    root: &Path,
    step_name: &str,
    target_rev: &str,
) -> Option<String> {
    let (slug, _rel) = resolve_step_paths(root, step_name).ok()?;
    let index = read_history_index(root, &slug);
    let entry = index
        .entries
        .iter()
        .rev()
        .find(|e| e.revision.as_deref() == Some(target_rev))?;
    read_snapshot_text(root, &slug, &entry.id).ok()
}

fn extract_section_body(lines: &[String], section_title: &str) -> Option<String> {
    let (start, end) = locate_h2_section_bounds(lines, section_title)?;
    let mut body_end = end;
    while body_end > start + 1 && lines[body_end - 1].trim().is_empty() {
        body_end -= 1;
    }
    Some(lines[start + 1..body_end].join("\n"))
}

fn locate_match_span_in_section(
    section_lines: &[String],
    before_raw: &str,
) -> Result<(usize, usize), &'static str> {
    let before_lines = split_normalized_lines(before_raw);
    let joined = section_lines.join("\n");
    match find_unique_subslice(section_lines, &before_lines) {
        Ok(rel_idx) => {
            let mut byte_start = 0usize;
            for l in &section_lines[..rel_idx] {
                byte_start += l.len() + 1;
            }
            let matched_text = section_lines[rel_idx..rel_idx + before_lines.len()].join("\n");
            Ok((byte_start, byte_start + matched_text.len()))
        }
        Err("multiple") => Err("multiple"),
        Err(_) => {
            let before_norm = before_raw
                .replace("\r\n", "\n")
                .trim_end_matches('\n')
                .to_string();
            if before_norm.is_empty() {
                return Err("not_found");
            }
            let count = joined.matches(&before_norm).count();
            if count == 1 {
                let start = joined.find(&before_norm).unwrap_or(0);
                Ok((start, start + before_norm.len()))
            } else if count > 1 {
                Err("multiple")
            } else {
                Err("not_found")
            }
        }
    }
}

/// 严格按二级标题小节套用单条编辑（与草稿模型提议行为对齐，但目标小节不存在时直接报冲突而非静默造新节）。
fn apply_review_edit_strict(
    markdown: &str,
    edit: &ReviewSuggestionEditDto,
) -> Result<String, String> {
    let mut lines = split_normalized_lines(markdown);
    if lines.is_empty() {
        return Err("当前任务书正文为空".into());
    }
    let (start, end) = locate_h2_section_bounds(&lines, &edit.section)
        .ok_or_else(|| format!("目标小节「## {}」在当前任务书中不存在", edit.section))?;

    match edit.op.as_str() {
        "add" => {
            let after_lines = split_normalized_lines(edit.after.as_deref().unwrap_or(""));
            if after_lines.is_empty() {
                return Err("缺少有效的 after 新增内容".into());
            }
            let mut insert_at = end;
            while insert_at > start + 1 && lines[insert_at - 1].trim().is_empty() {
                insert_at -= 1;
            }
            lines.splice(insert_at..insert_at, after_lines);
            Ok(format!("{}\n", lines.join("\n").trim_end_matches('\n')))
        }
        "replace" => {
            let before_raw = edit.before.as_deref().unwrap_or("");
            let after_raw = edit.after.as_deref().unwrap_or("");
            let before_lines = split_normalized_lines(before_raw);
            let after_lines = split_normalized_lines(after_raw);
            let body = &lines[start + 1..end];
            match find_unique_subslice(body, &before_lines) {
                Ok(rel_idx) => {
                    let abs_idx = start + 1 + rel_idx;
                    lines.splice(abs_idx..abs_idx + before_lines.len(), after_lines);
                    Ok(format!("{}\n", lines.join("\n").trim_end_matches('\n')))
                }
                Err("multiple") => Err(format!(
                    "匹配的原文在小节「## {}」中出现多次，无法唯一定位",
                    edit.section
                )),
                Err(_) => {
                    let before_norm = before_raw
                        .replace("\r\n", "\n")
                        .trim_end_matches('\n')
                        .to_string();
                    let after_norm = after_raw
                        .replace("\r\n", "\n")
                        .trim_end_matches('\n')
                        .to_string();
                    let joined = body.join("\n");
                    let count = joined.matches(&before_norm).count();
                    if count == 1 {
                        let replaced = joined.replacen(&before_norm, &after_norm, 1);
                        let new_body: Vec<String> =
                            replaced.split('\n').map(str::to_string).collect();
                        lines.splice(start + 1..end, new_body);
                        Ok(format!("{}\n", lines.join("\n").trim_end_matches('\n')))
                    } else if count > 1 {
                        Err(format!(
                            "匹配的原文在小节「## {}」中出现多次，无法唯一定位",
                            edit.section
                        ))
                    } else {
                        Err(format!(
                            "匹配的原文「{}」在当前小节「## {}」中已不存在",
                            clip_text(&before_norm, 42),
                            edit.section
                        ))
                    }
                }
            }
        }
        "remove" => {
            let before_raw = edit.before.as_deref().unwrap_or("");
            let before_lines = split_normalized_lines(before_raw);
            let body = &lines[start + 1..end];
            match find_unique_subslice(body, &before_lines) {
                Ok(rel_idx) => {
                    let abs_idx = start + 1 + rel_idx;
                    lines.drain(abs_idx..abs_idx + before_lines.len());
                    Ok(format!("{}\n", lines.join("\n").trim_end_matches('\n')))
                }
                Err("multiple") => Err(format!(
                    "待删除原文在小节「## {}」中出现多次，无法唯一定位",
                    edit.section
                )),
                Err(_) => Err(format!(
                    "待删除原文「{}」在当前小节「## {}」中已不存在",
                    clip_text(before_raw.trim(), 42),
                    edit.section
                )),
            }
        }
        other => Err(format!("不支持的修改操作：{other}")),
    }
}

fn section_contains_after(markdown: &str, section_title: &str, after_raw: &str) -> bool {
    let lines = split_normalized_lines(markdown);
    let Some((start, end)) = locate_h2_section_bounds(&lines, section_title) else {
        return false;
    };
    let body = &lines[start + 1..end];
    let after_lines = split_normalized_lines(after_raw);
    if !after_lines.is_empty() && body.len() >= after_lines.len() {
        for idx in 0..=(body.len() - after_lines.len()) {
            if body[idx..idx + after_lines.len()] == after_lines[..] {
                return true;
            }
        }
    }
    let norm = after_raw.replace("\r\n", "\n").trim_end_matches('\n').to_string();
    !norm.is_empty() && body.join("\n").contains(&norm)
}

struct PendingEvalItem {
    suggestion_id: String,
    title: String,
    source_reviewers: Vec<String>,
    raw_edit: ReviewSuggestionEditDto,
    is_overridden: bool,
    already_adopted_rev: Option<String>,
}

fn evaluate_items_against_draft(
    current_text: Option<&str>,
    pending: Vec<PendingEvalItem>,
) -> (Vec<ReviewWritebackItemPreviewDto>, Option<String>) {
    let base_md = current_text.unwrap_or("");
    let base_lines = split_normalized_lines(base_md);
    let mut working_md = base_md.to_string();
    let mut any_applied = false;

    let mut base_spans: Vec<(String, String, usize, usize)> = Vec::new();
    let mut base_adds: Vec<(String, String, String)> = Vec::new();
    let mut applied_edits: Vec<(String, ReviewSuggestionEditDto)> = Vec::new();
    let mut results = Vec::with_capacity(pending.len());

    for item in pending {
        let sec_body = extract_section_body(&base_lines, &item.raw_edit.section)
            .map(|s| redact_sensitive_text(&s));

        if let Some(adopted_rev) = item.already_adopted_rev {
            results.push(ReviewWritebackItemPreviewDto {
                suggestion_id: item.suggestion_id,
                title: redact_sensitive_text(&item.title),
                source_reviewers: item
                    .source_reviewers
                    .iter()
                    .map(|s| redact_sensitive_text(s))
                    .collect(),
                effective_edit: redact_edit(&item.raw_edit),
                is_overridden: item.is_overridden,
                status: "already_adopted".into(),
                conflict_reason: None,
                adopted_revision: Some(adopted_rev),
                current_section_body: sec_body,
            });
            continue;
        }

        let validated = match validate_edit_struct(&item.raw_edit) {
            Ok(v) => v,
            Err(err) => {
                results.push(make_conflict_preview(&item, &item.raw_edit, err, sec_body));
                continue;
            }
        };
        let norm_sec_body = extract_section_body(&base_lines, &validated.section)
            .map(|s| redact_sensitive_text(&s));

        if base_lines.is_empty() {
            results.push(make_conflict_preview(
                &item,
                &validated,
                "当前任务书草稿尚未生成或正文为空，请先在主对话初始化任务书草稿后再写回".into(),
                norm_sec_body,
            ));
            continue;
        }

        let Some((sec_start, sec_end)) = locate_h2_section_bounds(&base_lines, &validated.section)
        else {
            results.push(make_conflict_preview(
                &item,
                &validated,
                format!("目标小节「## {}」在当前任务书中不存在", validated.section),
                None,
            ));
            continue;
        };

        let base_sec_slice = &base_lines[sec_start + 1..sec_end];
        let mut matched_span: Option<(usize, usize)> = None;

        if validated.op == "replace" || validated.op == "remove" {
            let before_raw = validated.before.as_deref().unwrap_or("");
            match locate_match_span_in_section(base_sec_slice, before_raw) {
                Err("multiple") => {
                    results.push(make_conflict_preview(
                        &item,
                        &validated,
                        format!(
                            "匹配的原文在当前小节「## {}」中出现多次，无法唯一定位",
                            validated.section
                        ),
                        norm_sec_body,
                    ));
                    continue;
                }
                Err(_) => {
                    results.push(make_conflict_preview(
                        &item,
                        &validated,
                        format!(
                            "匹配的原文「{}」在当前小节「## {}」中已不存在（任务书可能已被更新）",
                            clip_text(before_raw.trim(), 42),
                            validated.section
                        ),
                        norm_sec_body,
                    ));
                    continue;
                }
                Ok((s, e)) => {
                    if let Some((prev_id, _, _, _)) = base_spans.iter().find(|(_, p_sec, ps, pe)| {
                        p_sec == &validated.section && s < *pe && *ps < e
                    }) {
                        results.push(make_conflict_preview(
                            &item,
                            &validated,
                            format!(
                                "与已选建议 #{prev_id} 修改同一小节「## {}」的同一处原文",
                                validated.section
                            ),
                            norm_sec_body,
                        ));
                        continue;
                    }
                    matched_span = Some((s, e));
                }
            }
        } else if validated.op == "add" {
            let norm_after = validated
                .after
                .as_deref()
                .unwrap_or("")
                .replace("\r\n", "\n")
                .trim()
                .to_string();
            if let Some((prev_id, _, _)) = base_adds
                .iter()
                .find(|(_, p_sec, pa)| p_sec == &validated.section && pa == &norm_after)
            {
                results.push(make_conflict_preview(
                    &item,
                    &validated,
                    format!(
                        "与已选建议 #{prev_id} 在小节「## {}」重复新增相同内容",
                        validated.section
                    ),
                    norm_sec_body,
                ));
                continue;
            }
        }

        // 在累计候选文本上试套用，并检查是否覆盖前序已确认建议写入的 after 内容
        let candidate_md = match apply_review_edit_strict(&working_md, &validated) {
            Ok(md) => md,
            Err(e) => {
                results.push(make_conflict_preview(
                    &item,
                    &validated,
                    format!("与前序已选建议套用后发生冲突：{e}"),
                    norm_sec_body,
                ));
                continue;
            }
        };

        let overwritten_prev = applied_edits.iter().find(|(_, prev_ed)| {
            if prev_ed.op == "add" || prev_ed.op == "replace" {
                let expected_after = prev_ed.after.as_deref().unwrap_or("");
                !section_contains_after(&candidate_md, &prev_ed.section, expected_after)
            } else {
                false
            }
        });
        if let Some((prev_id, _)) = overwritten_prev {
            results.push(make_conflict_preview(
                &item,
                &validated,
                format!("套用本条会覆盖前序已选建议 #{prev_id} 写入的内容"),
                norm_sec_body,
            ));
            continue;
        }

        working_md = candidate_md;
        any_applied = true;
        if let Some((s, e)) = matched_span {
            base_spans.push((item.suggestion_id.clone(), validated.section.clone(), s, e));
        } else if validated.op == "add" {
            let norm_after = validated
                .after
                .as_deref()
                .unwrap_or("")
                .replace("\r\n", "\n")
                .trim()
                .to_string();
            base_adds.push((item.suggestion_id.clone(), validated.section.clone(), norm_after));
        }
        applied_edits.push((item.suggestion_id.clone(), validated.clone()));

        results.push(ReviewWritebackItemPreviewDto {
            suggestion_id: item.suggestion_id,
            title: redact_sensitive_text(&item.title),
            source_reviewers: item
                .source_reviewers
                .iter()
                .map(|s| redact_sensitive_text(s))
                .collect(),
            effective_edit: redact_edit(&validated),
            is_overridden: item.is_overridden,
            status: "applicable".into(),
            conflict_reason: None,
            adopted_revision: None,
            current_section_body: norm_sec_body,
        });
    }

    let merged_preview = if any_applied {
        Some(redact_sensitive_text(&working_md))
    } else {
        None
    };
    (results, merged_preview)
}

fn redact_edit(ed: &ReviewSuggestionEditDto) -> ReviewSuggestionEditDto {
    ReviewSuggestionEditDto {
        section: redact_sensitive_text(&ed.section),
        op: ed.op.clone(),
        before: ed.before.as_deref().map(redact_sensitive_text),
        after: ed.after.as_deref().map(redact_sensitive_text),
        reason: redact_sensitive_text(&ed.reason),
    }
}

fn make_conflict_preview(
    item: &PendingEvalItem,
    ed: &ReviewSuggestionEditDto,
    reason: String,
    current_section_body: Option<String>,
) -> ReviewWritebackItemPreviewDto {
    ReviewWritebackItemPreviewDto {
        suggestion_id: item.suggestion_id.clone(),
        title: redact_sensitive_text(&item.title),
        source_reviewers: item
            .source_reviewers
            .iter()
            .map(|s| redact_sensitive_text(s))
            .collect(),
        effective_edit: redact_edit(ed),
        is_overridden: item.is_overridden,
        status: "conflict".into(),
        conflict_reason: Some(redact_sensitive_text(&reason)),
        adopted_revision: None,
        current_section_body,
    }
}

fn compute_baseline_line_diff(old_text: &str, new_text: &str) -> Vec<WritebackDiffLineDto> {
    let old_lines = split_normalized_lines(old_text);
    let new_lines = split_normalized_lines(new_text);
    if old_lines == new_lines {
        return Vec::new();
    }
    let mut prefix = 0usize;
    while prefix < old_lines.len()
        && prefix < new_lines.len()
        && old_lines[prefix] == new_lines[prefix]
    {
        prefix += 1;
    }
    let mut old_end = old_lines.len();
    let mut new_end = new_lines.len();
    while old_end > prefix
        && new_end > prefix
        && old_lines[old_end - 1] == new_lines[new_end - 1]
    {
        old_end -= 1;
        new_end -= 1;
    }

    let a = &old_lines[prefix..old_end];
    let b = &new_lines[prefix..new_end];
    let mut out = Vec::new();
    if prefix > 0 {
        out.push(WritebackDiffLineDto {
            kind: "context".into(),
            text: redact_sensitive_text(&old_lines[prefix - 1]),
        });
    }

    if a.len() <= 400 && b.len() <= 400 {
        let (n, m) = (a.len(), b.len());
        let mut dp = vec![vec![0u16; m + 1]; n + 1];
        for i in (0..n).rev() {
            for j in (0..m).rev() {
                dp[i][j] = if a[i] == b[j] { dp[i + 1][j + 1] + 1 } else { dp[i + 1][j].max(dp[i][j + 1]) };
            }
        }
        let (mut i, mut j) = (0usize, 0usize);
        while i < n || j < m {
            if i < n && j < m && a[i] == b[j] {
                out.push(WritebackDiffLineDto { kind: "context".into(), text: redact_sensitive_text(&a[i]) });
                i += 1;
                j += 1;
            } else if j < m && (i == n || dp[i][j + 1] >= dp[i + 1][j]) {
                out.push(WritebackDiffLineDto { kind: "add".into(), text: redact_sensitive_text(&b[j]) });
                j += 1;
            } else {
                out.push(WritebackDiffLineDto { kind: "remove".into(), text: redact_sensitive_text(&a[i]) });
                i += 1;
            }
        }
    } else {
        for line in a {
            out.push(WritebackDiffLineDto { kind: "remove".into(), text: redact_sensitive_text(line) });
        }
        for line in b {
            out.push(WritebackDiffLineDto { kind: "add".into(), text: redact_sensitive_text(line) });
        }
    }

    if old_end < old_lines.len() {
        out.push(WritebackDiffLineDto { kind: "context".into(), text: redact_sensitive_text(&old_lines[old_end]) });
    }
    out
}

pub fn preview_review_writeback_at(
    input: ReviewWritebackPreviewInputDto,
) -> Result<ReviewWritebackPreviewDto, String> {
    let root = resolve_project_root(&input.project_root)?;
    if input.suggestion_ids.is_empty() {
        return Err("请至少勾选一条结构化会审建议后再预览写回".into());
    }
    let _guard = crate::projects::project_config_lock(&root)?;
    let file = read_reviews_file(&root)?;
    let rec = file
        .reviews
        .iter()
        .find(|r| r.review_id == input.review_id.trim())
        .ok_or_else(|| format!("找不到独立会审记录：{}", input.review_id))?;

    let target_step = rec
        .target_step
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "本场会审未针对任务书，建议仅支持放进主对话输入框，不能写回草稿".to_string())?;

    let suggestions = rec
        .outcome
        .as_ref()
        .map(|o| o.suggestions.as_slice())
        .unwrap_or(&[]);

    let override_map: BTreeMap<&str, &ReviewSuggestionEditDto> = input
        .overrides
        .iter()
        .map(|ov| (ov.suggestion_id.trim(), &ov.edit))
        .collect();
    let adopted_map: BTreeMap<&str, &str> = rec
        .adopted_suggestions
        .iter()
        .map(|a| (a.suggestion_id.as_str(), a.adopted_revision.as_str()))
        .collect();

    let mut seen = HashSet::new();
    let mut pending = Vec::with_capacity(input.suggestion_ids.len());
    for raw_id in &input.suggestion_ids {
        let sid = raw_id.trim();
        if sid.is_empty() || !seen.insert(sid.to_string()) {
            continue;
        }
        let sg = suggestions
            .iter()
            .find(|s| s.id == sid)
            .ok_or_else(|| format!("会审结果中未找到建议：{sid}"))?;
        let base_edit = sg
            .edit
            .as_ref()
            .ok_or_else(|| format!("建议 {sid} 不包含结构化任务书修改，只能放进主对话输入框"))?;
        let ov = override_map.get(sid).copied();
        pending.push(PendingEvalItem {
            suggestion_id: sid.to_string(),
            title: sg.title.clone(),
            source_reviewers: sg.source_reviewers.clone(),
            raw_edit: ov.cloned().unwrap_or_else(|| base_edit.clone()),
            is_overridden: ov.is_some(),
            already_adopted_rev: adopted_map.get(sid).map(|r| (*r).to_string()),
        });
    }

    let draft = read_task_draft_at(&root, target_step)?;
    let baseline_changed = rec.baseline_revision != draft.revision;
    let mut baseline_snapshot_found = false;
    let mut baseline_missing_reason = None;
    let mut baseline_text_out = None;
    let mut baseline_diff_lines = Vec::new();

    if baseline_changed {
        match rec.baseline_revision.as_deref() {
            Some(base_rev) => {
                if let Some(snap_text) = find_history_snapshot_by_revision(&root, target_step, base_rev)
                {
                    baseline_snapshot_found = true;
                    baseline_diff_lines =
                        compute_baseline_line_diff(&snap_text, draft.text.as_deref().unwrap_or(""));
                    baseline_text_out = Some(redact_sensitive_text(&snap_text));
                } else {
                    baseline_missing_reason = Some(
                        "未在本地历史快照中找到会审发起时的版本（可能已超出最近 50 份快照保留上限），请对照下方当前草稿正文核对冲突后再确认。"
                            .into(),
                    );
                }
            }
            None => {
                if let Some(ref cur_text) = draft.text {
                    baseline_snapshot_found = true;
                    baseline_diff_lines = compute_baseline_line_diff("", cur_text);
                    baseline_text_out = Some(String::new());
                } else {
                    baseline_missing_reason =
                        Some("会审发起时该步骤任务书草稿尚未建立。".into());
                }
            }
        }
    }

    let (items, merged_preview_text) =
        evaluate_items_against_draft(draft.text.as_deref(), pending);

    Ok(ReviewWritebackPreviewDto {
        review_id: rec.review_id.clone(),
        target_step: target_step.to_string(),
        draft_rel_path: draft.rel_path,
        baseline_revision: rec.baseline_revision.clone(),
        current_revision: draft.revision,
        baseline_changed,
        baseline_snapshot_found,
        baseline_missing_reason,
        baseline_text: baseline_text_out,
        current_text: draft.text.as_deref().map(redact_sensitive_text),
        baseline_diff_lines,
        items,
        merged_preview_text,
    })
}

pub fn apply_review_writeback_at(
    input: ReviewWritebackApplyInputDto,
) -> Result<ReviewWritebackApplyResultDto, String> {
    let root = resolve_project_root(&input.project_root)?;
    if input.confirmed_items.is_empty() {
        return Err("请至少最终确认一条可应用的会审修改建议".into());
    }

    let mut seen_ids = HashSet::new();
    for item in &input.confirmed_items {
        let sid = item.suggestion_id.trim();
        if sid.is_empty() {
            return Err("确认写入的建议编号不能为空".into());
        }
        if !seen_ids.insert(sid.to_string()) {
            return Err(format!("重复提交了同一条会审建议：{sid}"));
        }
    }

    let _guard = crate::projects::project_config_lock(&root)?;
    let mut file = read_reviews_file(&root)?;
    let rec = file
        .reviews
        .iter_mut()
        .find(|r| r.review_id == input.review_id.trim())
        .ok_or_else(|| format!("找不到独立会审记录：{}", input.review_id))?;

    let target_step = rec
        .target_step
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "本场会审未针对任务书，拒绝直接写回草稿".to_string())?
        .to_string();
    let suggestions = rec.outcome.as_ref().map(|o| o.suggestions.as_slice()).unwrap_or(&[]);
    let already_adopted: HashSet<&str> =
        rec.adopted_suggestions.iter().map(|a| a.suggestion_id.as_str()).collect();

    let mut validated_batch: Vec<(String, ReviewSuggestionEditDto)> =
        Vec::with_capacity(input.confirmed_items.len());
    for item in &input.confirmed_items {
        let sid = item.suggestion_id.trim();
        if already_adopted.contains(sid) {
            return Err(format!("建议 {sid} 已采纳，不能重复写入任务书"));
        }
        let sg = suggestions
            .iter()
            .find(|s| s.id == sid)
            .ok_or_else(|| format!("会审记录中不存在建议：{sid}"))?;
        if sg.edit.is_none() {
            return Err(format!("建议 {sid} 为纯文字意见，不能直接写回任务书"));
        }
        let clean_edit = validate_edit_struct(&item.edit)?;
        validated_batch.push((sid.to_string(), clean_edit));
    }

    let (slug, rel) = resolve_step_paths(&root, &target_step)?;
    ensure_no_symlink_along(&root, &rel)?;
    let draft_path = root.join(&rel);
    let current_text = fs::read_to_string(&draft_path).ok();
    let current_rev = draft_revision(current_text.as_deref());

    // 单次 CAS 锁内版本核对：草稿在预览后被改动则整体拒绝，零部分写入
    if current_rev != input.expected_revision {
        return Err(
            "任务书在预览后已被其他会话或程序修改，本次未写入任何内容；请点击「重新预览」核对最新版本与冲突后再确认。"
                .into(),
        );
    }

    // 复用同一套冲突评估器在内存中完整演练，任一条冲突均整体拒绝（绝不部分写入）
    let eval_inputs: Vec<PendingEvalItem> = validated_batch
        .iter()
        .map(|(sid, ed)| PendingEvalItem {
            suggestion_id: sid.clone(),
            title: sid.clone(),
            source_reviewers: Vec::new(),
            raw_edit: ed.clone(),
            is_overridden: false,
            already_adopted_rev: None,
        })
        .collect();
    let (eval_items, _) = evaluate_items_against_draft(current_text.as_deref(), eval_inputs);
    if let Some(conflict_item) = eval_items.iter().find(|it| it.status != "applicable") {
        let reason = conflict_item
            .conflict_reason
            .as_deref()
            .unwrap_or("存在未解决的冲突");
        return Err(format!(
            "建议 {} 无法应用（{}），本次未写入任何内容；请先在预览中改写并重新判定，或放弃该条。",
            conflict_item.suggestion_id, reason
        ));
    }

    let mut next_markdown = current_text
        .clone()
        .ok_or_else(|| "当前任务书草稿尚未建立，无法写回".to_string())?;
    for (sid, ed) in &validated_batch {
        next_markdown = apply_review_edit_strict(&next_markdown, ed).map_err(|e| {
            format!("套用建议 {sid} 失败（{e}），本次未写入任何内容")
        })?;
    }

    let mut history_index = read_history_index(&root, &slug);
    ensure_disk_baseline_in_lock(&root, &slug, &mut history_index, current_text.as_deref())?;
    if let Some(parent) = draft_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建任务书草稿目录失败: {e}"))?;
    }
    crate::profiles::atomic_write(&draft_path, &next_markdown)?;

    let next_rev = draft_revision(Some(&next_markdown));
    let applied_ids: Vec<String> = validated_batch.into_iter().map(|(id, _)| id).collect();
    let reason_summary = format!(
        "独立会审 {} 写回 {} 条确认建议（{}）",
        rec.review_id,
        applied_ids.len(),
        applied_ids.join("、")
    );
    if history_index
        .entries
        .last()
        .and_then(|e| e.revision.as_deref())
        != next_rev.as_deref()
    {
        append_snapshot_with_meta_in_lock(
            &root,
            &slug,
            &mut history_index,
            &next_markdown,
            "review",
            None,
            Some(reason_summary),
            None,
            Some(rec.review_id.clone()),
            applied_ids.clone(),
        )?;
    }

    let now = sessions::now_iso();
    let adopted_rev_str = next_rev.clone().unwrap_or_default();
    for sid in &applied_ids {
        rec.adopted_suggestions.push(AdoptedReviewSuggestionDto {
            suggestion_id: sid.clone(),
            adopted_revision: adopted_rev_str.clone(),
            adopted_at: now.clone(),
        });
    }
    rec.updated_at = now;
    let redacted_review = redact_record(rec);
    write_reviews_file(&root, &file)?;

    let history = build_history_dto(&root, &slug, &history_index, next_rev.clone());
    let draft_dto = TaskDraftDto {
        rel_path: rel,
        text: Some(redact_sensitive_text(&next_markdown)),
        revision: next_rev,
    };

    Ok(ReviewWritebackApplyResultDto {
        draft: draft_dto,
        history,
        review: redacted_review,
        applied_suggestion_ids: applied_ids,
    })
}

#[tauri::command]
pub async fn independent_review_preview_writeback(
    input: ReviewWritebackPreviewInputDto,
) -> Result<ReviewWritebackPreviewDto, String> {
    tauri::async_runtime::spawn_blocking(move || preview_review_writeback_at(input))
        .await
        .map_err(|e| format!("预览会审写回失败: {e}"))?
}

#[tauri::command]
pub async fn independent_review_apply_writeback(
    input: ReviewWritebackApplyInputDto,
) -> Result<ReviewWritebackApplyResultDto, String> {
    tauri::async_runtime::spawn_blocking(move || apply_review_writeback_at(input))
        .await
        .map_err(|e| format!("写回会审建议失败: {e}"))?
}

#[cfg(test)]
#[path = "review_writeback_tests.rs"]
mod tests;
