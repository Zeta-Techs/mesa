//! 科研补料版本差异与下游影响清单只读计算（T17a / R4，验收 A37、A38；为后续 R27 成果过期复用预留通用命名）。
//!
//! 核心约束：
//! - 严格只读：绝不创建、修改或重命名任何笔记、大纲、稿件、台账或 `.ccode` 文件；
//! - Git 历史读取统一经 `git_exec::run_timed`（对 `show` / `cat-file` / `rev-parse` 自动注入 `GIT_OPTIONAL_LOCKS=0`）；
//! - 记录比对严格遵循 §08 判定顺序：稳定记录标识（`id`）→ 归一 DOI → 引用键（`bibKey`）；
//!   标题或 PDF 文件名仅作「疑似同一篇」线索列入 `ambiguous`（需你确认），绝不自动合并；
//! - 上一版正式清单从验收账本提交号经 `git show <commit>:papers/included.json` 读取，取不到时返回
//!   `freshness = "unknown"`（「无法判断是否最新」）与明确原因，绝不猜测；
//! - 所有出站标题、摘录片段与依据说明统一经 `sessions::redact_sensitive_text` 脱敏。

mod downstream;
mod figures;
mod passages;
mod version_diff;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

use crate::sessions;

pub(crate) use downstream::compute_downstream_impact_at;
pub(crate) use passages::{
    affected_passages, first_out_of_scope_change, missing_passages, AffectedPassageDto,
};
pub(crate) use version_diff::compute_version_diff_at;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResearchRecordBriefDto {
    pub record_key: String,
    pub id: String,
    pub doi: String,
    pub bib_key: String,
    pub title: String,
    pub pdf: String,
    pub has_fulltext: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_line: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CompletedRecordDiffDto {
    pub base: ResearchRecordBriefDto,
    pub target: ResearchRecordBriefDto,
    pub matched_by: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AmbiguousRecordDiffDto {
    pub kind: String,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<ResearchRecordBriefDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<ResearchRecordBriefDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResearchVersionDiffDto {
    /// `no_formal_baseline` | `candidate_vs_formal` | `initial_formal` | `formal_vs_previous`
    pub mode: String,
    /// `no_baseline` | `candidate_pending` | `initial` | `compared` | `unknown`
    pub freshness: String,
    pub freshness_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub freshness_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub candidate_worktree_path: Option<String>,
    /// 项目根正式清单（`papers/included.json`）当前纳入篇数；采纳前绝不提前变成候选数。
    pub formal_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_formal_count: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub candidate_count: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_version_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_version_id: Option<String>,
    pub added: Vec<ResearchRecordBriefDto>,
    pub completed: Vec<CompletedRecordDiffDto>,
    pub removed: Vec<ResearchRecordBriefDto>,
    pub unchanged_count: usize,
    pub ambiguous: Vec<AmbiguousRecordDiffDto>,
    pub has_changes: bool,
    pub headline: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImpactLocationDto {
    pub file: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
    pub exists: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snippet: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImpactItemDto {
    pub id: String,
    /// `notes` | `outline` | `manuscript` | `figures`
    pub category: String,
    pub change_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bib_key: Option<String>,
    pub title: String,
    pub basis: String,
    pub advisory_only: bool,
    pub locations: Vec<ImpactLocationDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImpactGroupDto {
    /// `notes` | `outline` | `manuscript` | `figures`
    pub key: String,
    pub label: String,
    pub summary: String,
    pub items: Vec<ImpactItemDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImpactFollowupOptionDto {
    /// `read_added` | `reread_completed` | `check_outline` | `check_draft_citations` | `revise_affected_passages`
    pub id: String,
    pub label: String,
    pub description: String,
    pub default_checked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_step_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResearchImpactReportDto {
    pub diff: ResearchVersionDiffDto,
    pub has_downstream_artifacts: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reuse_unchanged_note: Option<String>,
    pub groups: Vec<ImpactGroupDto>,
    pub followup_options: Vec<ImpactFollowupOptionDto>,
    pub state_delta_summary: String,
}

#[derive(Debug, Clone)]
pub(super) struct NormalizedRecord {
    pub(super) id: String,
    pub(super) doi: String,
    pub(super) bib_key: String,
    pub(super) title: String,
    pub(super) title_norm: String,
    pub(super) pdf: String,
    pub(super) pdf_base: String,
    pub(super) has_fulltext: bool,
    pub(super) source_line: Option<usize>,
}

#[derive(Debug, Clone)]
pub(super) struct RecordComparisonResult {
    pub(super) base_count: usize,
    pub(super) target_count: usize,
    pub(super) added: Vec<ResearchRecordBriefDto>,
    pub(super) completed: Vec<CompletedRecordDiffDto>,
    pub(super) removed: Vec<ResearchRecordBriefDto>,
    pub(super) unchanged_count: usize,
    pub(super) ambiguous: Vec<AmbiguousRecordDiffDto>,
}

#[derive(Debug, Clone)]
pub(super) struct NoteIndexRow {
    pub(super) id: String,
    pub(super) bib_key: String,
    pub(super) fulltext_status: String,
    pub(super) note_path: String,
    pub(super) supporting_info_only: bool,
    pub(super) supporting_info_file: String,
    pub(super) line: Option<usize>,
}

pub(super) fn redact(text: &str) -> String {
    sessions::redact_sensitive_text(text.trim())
}

/// 提取并归一裸 DOI（小写，剥除 URL 前缀、查询参数与末尾标点），与前端 `normalizeBareDoi` 完全同口径。
pub(super) fn normalize_bare_doi(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut i = 0;
    while i + 3 < bytes.len() {
        if bytes[i] == b'1' && bytes[i + 1] == b'0' && bytes[i + 2] == b'.' {
            let mut j = i + 3;
            while j < bytes.len() && bytes[j].is_ascii_digit() {
                j += 1;
            }
            let digits = j - (i + 3);
            if (4..=9).contains(&digits) && j < bytes.len() && bytes[j] == b'/' {
                let mut end = j + 1;
                while end < bytes.len() {
                    let c = lower[end..].chars().next().unwrap_or(' ');
                    if c.is_whitespace() || matches!(c, '"' | '<' | '>' | '{' | '}') {
                        break;
                    }
                    end += c.len_utf8();
                }
                if end > j + 1 {
                    let mut slice = &lower[i..end];
                    if let Some(q) = slice.find(['?', '#']) {
                        slice = &slice[..q];
                    }
                    let cleaned = slice.trim_end_matches(['.', ',', ';', ')', ']']);
                    if cleaned.len() > j - i + 1 {
                        return cleaned.to_string();
                    }
                }
            }
        }
        i += 1;
    }
    String::new()
}

pub(super) fn normalize_bib_key(raw: &str) -> String {
    raw.trim().trim_start_matches('@').trim().to_string()
}

fn normalize_title_clue(raw: &str) -> String {
    raw.trim()
        .to_lowercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || ('\u{4e00}'..='\u{9fa5}').contains(c))
        .collect()
}

pub(super) fn pdf_basename_lower(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    trimmed
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim()
        .to_lowercase()
}

pub(super) fn extract_records_array(parsed: &Value) -> Option<&Vec<Value>> {
    if let Some(arr) = parsed.as_array() {
        return Some(arr);
    }
    if let Some(obj) = parsed.as_object() {
        for key in ["records", "items", "papers", "entries", "included", "notes"] {
            if let Some(arr) = obj.get(key).and_then(Value::as_array) {
                return Some(arr);
            }
        }
    }
    None
}

pub(super) fn str_field<'a>(obj: &'a serde_json::Map<String, Value>, keys: &[&str]) -> &'a str {
    for k in keys {
        if let Some(s) = obj.get(*k).and_then(Value::as_str) {
            let t = s.trim();
            if !t.is_empty() {
                return t;
            }
        }
    }
    ""
}

pub(super) fn locate_record_line(
    raw_text: &str,
    id: &str,
    doi: &str,
    bib_key: &str,
    title: &str,
) -> Option<usize> {
    if raw_text.is_empty() {
        return None;
    }
    if !id.is_empty() {
        let quoted = format!("\"{id}\"");
        for (idx, line) in raw_text.lines().enumerate() {
            if line.contains("\"id\"") && line.contains(&quoted) {
                return Some(idx + 1);
            }
        }
    }
    if !doi.is_empty() {
        for (idx, line) in raw_text.lines().enumerate() {
            if line.to_ascii_lowercase().contains(doi) {
                return Some(idx + 1);
            }
        }
    }
    if !bib_key.is_empty() {
        for (idx, line) in raw_text.lines().enumerate() {
            if line.contains(bib_key) {
                return Some(idx + 1);
            }
        }
    }
    if !title.is_empty() {
        for (idx, line) in raw_text.lines().enumerate() {
            if line.contains(title) {
                return Some(idx + 1);
            }
        }
    }
    None
}

fn parse_included_records_from_value(
    parsed: &Value,
    raw_text: Option<&str>,
    only_included: bool,
) -> Result<Vec<NormalizedRecord>, String> {
    if let Some(obj) = parsed.as_object() {
        if obj.is_empty() {
            return Ok(Vec::new());
        }
    }
    let arr = extract_records_array(parsed)
        .ok_or_else(|| "解析 papers/included.json 失败：顶层不是题录数组".to_string())?;
    let mut out = Vec::new();
    for item in arr {
        let Some(obj) = item.as_object() else {
            continue;
        };
        if only_included {
            let decision = str_field(obj, &["decision"]).to_ascii_lowercase();
            if decision != "included" && decision != "include" {
                continue;
            }
        }
        let id = str_field(obj, &["id"]).to_string();
        let raw_doi = str_field(obj, &["doi"]);
        let raw_url = str_field(obj, &["url"]);
        let mut doi = normalize_bare_doi(raw_doi);
        if doi.is_empty() {
            doi = normalize_bare_doi(raw_url);
        }
        if doi.is_empty() {
            doi = normalize_bare_doi(&id);
        }
        let bib_key = normalize_bib_key(str_field(
            obj,
            &["bibKey", "bib_key", "citationKey", "citeKey"],
        ));
        let title = str_field(obj, &["title"]).to_string();
        let title_norm = normalize_title_clue(&title);
        let pdf = str_field(obj, &["pdf"]).to_string();
        let pdf_base = pdf_basename_lower(&pdf);
        let ft_status = str_field(obj, &["fulltextStatus", "fulltext_status"]).to_ascii_lowercase();
        let explicit_ft = obj
            .get("hasFulltext")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let has_fulltext = !pdf.is_empty() || ft_status == "fulltext" || explicit_ft;
        let source_line = obj
            .get("sourceLine")
            .and_then(Value::as_u64)
            .map(|n| n as usize)
            .or_else(|| raw_text.and_then(|t| locate_record_line(t, &id, &doi, &bib_key, &title)));
        out.push(NormalizedRecord {
            id,
            doi,
            bib_key,
            title,
            title_norm,
            pdf,
            pdf_base,
            has_fulltext,
            source_line,
        });
    }
    Ok(out)
}

pub(super) fn parse_included_records_from_text(
    text: &str,
    only_included: bool,
) -> Result<Vec<NormalizedRecord>, String> {
    let parsed: Value =
        serde_json::from_str(text).map_err(|e| format!("解析 papers/included.json 失败：{e}"))?;
    parse_included_records_from_value(&parsed, Some(text), only_included)
}

impl NormalizedRecord {
    fn to_brief_dto(&self) -> ResearchRecordBriefDto {
        let raw_key = if !self.id.is_empty() {
            &self.id
        } else if !self.bib_key.is_empty() {
            &self.bib_key
        } else if !self.doi.is_empty() {
            &self.doi
        } else {
            &self.title
        };
        ResearchRecordBriefDto {
            record_key: redact(raw_key),
            id: redact(&self.id),
            doi: redact(&self.doi),
            bib_key: redact(&self.bib_key),
            title: redact(&self.title),
            pdf: redact(&self.pdf),
            has_fulltext: self.has_fulltext,
            source_line: self.source_line,
        }
    }
}

/// 按 §08 判定顺序比对两版纳入记录：`id` → `doi` → `bibKey`；标题与 PDF 文件名只作疑似线索进 `ambiguous`。
pub(super) fn compare_included_records(
    base: &[NormalizedRecord],
    target: &[NormalizedRecord],
) -> RecordComparisonResult {
    let mut base_by_id: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut base_by_doi: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut base_by_bib: HashMap<&str, Vec<usize>> = HashMap::new();
    for (idx, r) in base.iter().enumerate() {
        if !r.id.is_empty() {
            base_by_id.entry(r.id.as_str()).or_default().push(idx);
        }
        if !r.doi.is_empty() {
            base_by_doi.entry(r.doi.as_str()).or_default().push(idx);
        }
        if !r.bib_key.is_empty() {
            base_by_bib.entry(r.bib_key.as_str()).or_default().push(idx);
        }
    }

    let mut target_by_id: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut target_by_doi: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut target_by_bib: HashMap<&str, Vec<usize>> = HashMap::new();
    for (idx, r) in target.iter().enumerate() {
        if !r.id.is_empty() {
            target_by_id.entry(r.id.as_str()).or_default().push(idx);
        }
        if !r.doi.is_empty() {
            target_by_doi.entry(r.doi.as_str()).or_default().push(idx);
        }
        if !r.bib_key.is_empty() {
            target_by_bib.entry(r.bib_key.as_str()).or_default().push(idx);
        }
    }

    let mut used_base = vec![false; base.len()];
    let mut used_target = vec![false; target.len()];
    let mut completed = Vec::new();
    let mut unchanged_count = 0usize;
    let mut ambiguous = Vec::new();

    // Pass 1：稳定记录标识（id）
    for ti in 0..target.len() {
        if used_target[ti] {
            continue;
        }
        let t = &target[ti];
        if t.id.is_empty() {
            continue;
        }
        let Some(b_all) = base_by_id.get(t.id.as_str()) else {
            continue;
        };
        let t_all = target_by_id
            .get(t.id.as_str())
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        if b_all.len() != 1 || t_all.len() != 1 {
            for &bi in b_all {
                used_base[bi] = true;
            }
            for &oti in t_all {
                used_target[oti] = true;
            }
            ambiguous.push(AmbiguousRecordDiffDto {
                kind: "multi_match".into(),
                reason: redact(&format!(
                    "多条记录共享同一稳定标识「{}」，需人工确认归属",
                    t.id
                )),
                base: b_all.first().map(|&bi| base[bi].to_brief_dto()),
                target: Some(t.to_brief_dto()),
            });
            continue;
        }
        let bi = b_all[0];
        if used_base[bi] {
            used_target[ti] = true;
            ambiguous.push(AmbiguousRecordDiffDto {
                kind: "multi_match".into(),
                reason: redact(&format!("记录标识「{}」存在重复映射，需人工确认", t.id)),
                base: Some(base[bi].to_brief_dto()),
                target: Some(t.to_brief_dto()),
            });
            continue;
        }
        let b = &base[bi];
        let doi_conflict = !b.doi.is_empty() && !t.doi.is_empty() && b.doi != t.doi;
        let bib_conflict = !b.bib_key.is_empty() && !t.bib_key.is_empty() && b.bib_key != t.bib_key;
        let cross_doi = !t.doi.is_empty()
            && base_by_doi
                .get(t.doi.as_str())
                .is_some_and(|hits| hits.iter().any(|&obi| obi != bi));
        let cross_bib = !t.bib_key.is_empty()
            && base_by_bib
                .get(t.bib_key.as_str())
                .is_some_and(|hits| hits.iter().any(|&obi| obi != bi));

        used_base[bi] = true;
        used_target[ti] = true;

        if doi_conflict {
            ambiguous.push(AmbiguousRecordDiffDto {
                kind: "id_doi_conflict".into(),
                reason: redact(&format!(
                    "记录标识均为「{}」，但 DOI 不一致（{} vs {}），需人工确认",
                    t.id, b.doi, t.doi
                )),
                base: Some(b.to_brief_dto()),
                target: Some(t.to_brief_dto()),
            });
        } else if bib_conflict {
            ambiguous.push(AmbiguousRecordDiffDto {
                kind: "id_bibkey_conflict".into(),
                reason: redact(&format!(
                    "记录标识均为「{}」，但引用键不一致（@{} vs @{}），需人工确认",
                    t.id, b.bib_key, t.bib_key
                )),
                base: Some(b.to_brief_dto()),
                target: Some(t.to_brief_dto()),
            });
        } else if cross_doi || cross_bib {
            ambiguous.push(AmbiguousRecordDiffDto {
                kind: "cross_identifier_conflict".into(),
                reason: redact(&format!(
                    "记录「{}」的 DOI 或引用键与另一条既有记录交叉冲突，需人工确认",
                    t.id
                )),
                base: Some(b.to_brief_dto()),
                target: Some(t.to_brief_dto()),
            });
        } else if !b.has_fulltext && t.has_fulltext {
            completed.push(CompletedRecordDiffDto {
                base: b.to_brief_dto(),
                target: t.to_brief_dto(),
                matched_by: "id".into(),
            });
        } else {
            unchanged_count += 1;
        }
    }

    // Pass 2：归一 DOI
    for ti in 0..target.len() {
        if used_target[ti] {
            continue;
        }
        let t = &target[ti];
        if t.doi.is_empty() {
            continue;
        }
        let Some(b_all) = base_by_doi.get(t.doi.as_str()) else {
            continue;
        };
        let b_unused: Vec<usize> = b_all.iter().copied().filter(|&bi| !used_base[bi]).collect();
        let t_unused: Vec<usize> = target_by_doi
            .get(t.doi.as_str())
            .map(|v| {
                v.iter()
                    .copied()
                    .filter(|&oti| !used_target[oti])
                    .collect()
            })
            .unwrap_or_default();

        if b_all.len() != 1 || b_unused.len() != 1 || t_unused.len() != 1 {
            for &bi in &b_unused {
                used_base[bi] = true;
            }
            for &oti in &t_unused {
                used_target[oti] = true;
            }
            ambiguous.push(AmbiguousRecordDiffDto {
                kind: "multi_match".into(),
                reason: redact(&format!(
                    "DOI「{}」对应多条记录或与已匹配记录重复，需人工确认",
                    t.doi
                )),
                base: b_unused
                    .first()
                    .or_else(|| b_all.first())
                    .map(|&bi| base[bi].to_brief_dto()),
                target: Some(t.to_brief_dto()),
            });
            continue;
        }

        let bi = b_unused[0];
        let b = &base[bi];
        let bib_conflict = !b.bib_key.is_empty() && !t.bib_key.is_empty() && b.bib_key != t.bib_key;
        let cross_bib = !t.bib_key.is_empty()
            && base_by_bib
                .get(t.bib_key.as_str())
                .is_some_and(|hits| hits.iter().any(|&obi| obi != bi));

        used_base[bi] = true;
        used_target[ti] = true;

        if bib_conflict {
            ambiguous.push(AmbiguousRecordDiffDto {
                kind: "doi_bibkey_conflict".into(),
                reason: redact(&format!(
                    "DOI 相同（{}），但引用键不同（@{} vs @{}），需人工确认",
                    t.doi, b.bib_key, t.bib_key
                )),
                base: Some(b.to_brief_dto()),
                target: Some(t.to_brief_dto()),
            });
        } else if cross_bib {
            ambiguous.push(AmbiguousRecordDiffDto {
                kind: "cross_identifier_conflict".into(),
                reason: redact(&format!(
                    "DOI「{}」匹配记录与另一条既有记录的引用键 @{} 冲突，需人工确认",
                    t.doi, t.bib_key
                )),
                base: Some(b.to_brief_dto()),
                target: Some(t.to_brief_dto()),
            });
        } else if !b.has_fulltext && t.has_fulltext {
            completed.push(CompletedRecordDiffDto {
                base: b.to_brief_dto(),
                target: t.to_brief_dto(),
                matched_by: "doi".into(),
            });
        } else {
            unchanged_count += 1;
        }
    }

    // Pass 3：引用键（bibKey）
    for ti in 0..target.len() {
        if used_target[ti] {
            continue;
        }
        let t = &target[ti];
        if t.bib_key.is_empty() {
            continue;
        }
        let Some(b_all) = base_by_bib.get(t.bib_key.as_str()) else {
            continue;
        };
        let b_unused: Vec<usize> = b_all.iter().copied().filter(|&bi| !used_base[bi]).collect();
        let t_unused: Vec<usize> = target_by_bib
            .get(t.bib_key.as_str())
            .map(|v| {
                v.iter()
                    .copied()
                    .filter(|&oti| !used_target[oti])
                    .collect()
            })
            .unwrap_or_default();

        if b_all.len() != 1 || b_unused.len() != 1 || t_unused.len() != 1 {
            for &bi in &b_unused {
                used_base[bi] = true;
            }
            for &oti in &t_unused {
                used_target[oti] = true;
            }
            ambiguous.push(AmbiguousRecordDiffDto {
                kind: "multi_match".into(),
                reason: redact(&format!(
                    "引用键「@{}」对应多条记录或与已匹配记录重复，需人工确认",
                    t.bib_key
                )),
                base: b_unused
                    .first()
                    .or_else(|| b_all.first())
                    .map(|&bi| base[bi].to_brief_dto()),
                target: Some(t.to_brief_dto()),
            });
            continue;
        }

        let bi = b_unused[0];
        let b = &base[bi];
        let doi_conflict = !b.doi.is_empty() && !t.doi.is_empty() && b.doi != t.doi;

        used_base[bi] = true;
        used_target[ti] = true;

        if doi_conflict {
            ambiguous.push(AmbiguousRecordDiffDto {
                kind: "bibkey_doi_conflict".into(),
                reason: redact(&format!(
                    "引用键相同（@{}），但 DOI 不同（{} vs {}），需人工确认",
                    t.bib_key, b.doi, t.doi
                )),
                base: Some(b.to_brief_dto()),
                target: Some(t.to_brief_dto()),
            });
        } else if !b.has_fulltext && t.has_fulltext {
            completed.push(CompletedRecordDiffDto {
                base: b.to_brief_dto(),
                target: t.to_brief_dto(),
                matched_by: "bibKey".into(),
            });
        } else {
            unchanged_count += 1;
        }
    }

    // Pass 4：标题或 PDF 文件名疑似同一篇线索（仅提示人工确认，禁止自动合并为同一篇）
    for ti in 0..target.len() {
        if used_target[ti] {
            continue;
        }
        let t = &target[ti];
        let title_hit = if t.title_norm.chars().count() >= 8 {
            (0..base.len())
                .find(|&bi| !used_base[bi] && base[bi].title_norm == t.title_norm)
                .or_else(|| (0..base.len()).find(|&bi| base[bi].title_norm == t.title_norm))
        } else {
            None
        };
        if let Some(bi) = title_hit {
            used_target[ti] = true;
            if !used_base[bi] {
                used_base[bi] = true;
            }
            ambiguous.push(AmbiguousRecordDiffDto {
                kind: "title_clue_only".into(),
                reason: redact(&format!(
                    "标题与既有记录相同（《{}》），但缺少一致的记录标识、DOI 或引用键，疑似同一篇，需人工确认",
                    t.title
                )),
                base: Some(base[bi].to_brief_dto()),
                target: Some(t.to_brief_dto()),
            });
            continue;
        }

        let pdf_hit = if !t.pdf_base.is_empty() {
            (0..base.len())
                .find(|&bi| !used_base[bi] && base[bi].pdf_base == t.pdf_base)
                .or_else(|| (0..base.len()).find(|&bi| base[bi].pdf_base == t.pdf_base))
        } else {
            None
        };
        if let Some(bi) = pdf_hit {
            used_target[ti] = true;
            if !used_base[bi] {
                used_base[bi] = true;
            }
            ambiguous.push(AmbiguousRecordDiffDto {
                kind: "pdf_clue_only".into(),
                reason: redact(&format!(
                    "PDF 文件名与既有记录相同（{}），但缺少一致的记录标识、DOI 或引用键，疑似同一篇，需人工确认",
                    t.pdf_base
                )),
                base: Some(base[bi].to_brief_dto()),
                target: Some(t.to_brief_dto()),
            });
        }
    }

    // Pass 5：剩余未匹配项归入新增 / 删除
    let added: Vec<ResearchRecordBriefDto> = target
        .iter()
        .enumerate()
        .filter(|(ti, _)| !used_target[*ti])
        .map(|(_, r)| r.to_brief_dto())
        .collect();
    let removed: Vec<ResearchRecordBriefDto> = base
        .iter()
        .enumerate()
        .filter(|(bi, _)| !used_base[*bi])
        .map(|(_, r)| r.to_brief_dto())
        .collect();

    RecordComparisonResult {
        base_count: base.len(),
        target_count: target.len(),
        added,
        completed,
        removed,
        unchanged_count,
        ambiguous,
    }
}

#[tauri::command]
pub async fn research_version_diff(
    project_root: String,
    step_name: Option<String>,
    candidate_worktree_path: Option<String>,
) -> Result<ResearchVersionDiffDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = version_diff::canonical_project_root(&project_root)?;
        compute_version_diff_at(
            &root,
            step_name.as_deref(),
            candidate_worktree_path.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("计算文献版本差异失败：{e}"))?
}

#[tauri::command]
pub async fn research_downstream_impact(
    project_root: String,
    step_name: Option<String>,
    candidate_worktree_path: Option<String>,
) -> Result<ResearchImpactReportDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = version_diff::canonical_project_root(&project_root)?;
        compute_downstream_impact_at(
            &root,
            step_name.as_deref(),
            candidate_worktree_path.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("计算下游影响清单失败：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projects::AcceptanceLogEntry;
    use sha2::{Digest, Sha256};
    use std::collections::HashSet;
    use std::fs;
    use std::path::{Path, PathBuf};

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct SharedFixtureFile {
        cases: Vec<SharedFixtureCase>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct SharedFixtureCase {
        name: String,
        #[serde(default)]
        base: Vec<Value>,
        #[serde(default)]
        inherit_base_from: Option<String>,
        #[serde(default)]
        base_overrides: Vec<Value>,
        #[serde(default)]
        target_drop_base_ids: Vec<String>,
        #[serde(default)]
        target_append: Vec<Value>,
        expected: SharedFixtureExpected,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct SharedFixtureExpected {
        base_count: usize,
        target_count: usize,
        added_ids: Vec<String>,
        completed_target_ids: Vec<String>,
        removed_base_ids: Vec<String>,
        unchanged_count: usize,
        ambiguous_kinds: Vec<String>,
    }

    struct TempProj(PathBuf);
    impl TempProj {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "mesa-research-impact-{tag}-{}",
                uuid::Uuid::new_v4()
            ));
            fs::create_dir_all(dir.join(".ccode")).unwrap();
            fs::write(
                dir.join(".ccode/project.toml"),
                concat!(
                    "work_mode = \"research\"\n",
                    "[[steps]]\nname = \"文献检索与筛选\"\nworkspace_name = \"lit-search\"\nskills = [\"lit-search\"]\nexpected_artifacts = [\"papers/included.json\"]\n",
                    "[[steps]]\nname = \"文献精读与笔记\"\nworkspace_name = \"lit-notes\"\nskills = [\"lit-notes\"]\ninputs = [\"papers/included.json\"]\nexpected_artifacts = [\"notes/index.json\", \"references.bib\"]\n",
                    "[[steps]]\nname = \"综述大纲\"\nworkspace_name = \"outline\"\nskills = [\"review-framework\"]\ninputs = [\"notes/\", \"references.bib\"]\nexpected_artifacts = [\"outline.md\"]\n",
                    "[[steps]]\nname = \"综述初稿\"\nworkspace_name = \"draft\"\nskills = [\"review-writing\"]\ninputs = [\"outline.md\", \"references.bib\"]\nexpected_artifacts = [\"manuscript/draft.md\"]\n",
                ),
            )
            .unwrap();
            Self(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempProj {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn run_git_test(dir: &Path, args: &[&str]) -> String {
        let bin = crate::agents::resolve_binary("git").expect("测试环境需安装 git");
        let out = std::process::Command::new(bin)
            .arg("-C")
            .arg(dir)
            .args([
                "-c",
                "user.name=MesaTest",
                "-c",
                "user.email=test@mesa.local",
                "-c",
                "commit.gpgsign=false",
            ])
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    fn hash_tree(dir: &Path) -> Vec<(String, String)> {
        fn walk(base: &Path, cur: &Path, acc: &mut Vec<(String, String)>) {
            let Ok(rd) = fs::read_dir(cur) else { return };
            for e in rd.flatten() {
                let p = e.path();
                let name = e.file_name().to_string_lossy().into_owned();
                if name == ".git" {
                    continue;
                }
                if p.is_dir() {
                    walk(base, &p, acc);
                } else if p.is_file() {
                    let rel = p
                        .strip_prefix(base)
                        .unwrap()
                        .to_string_lossy()
                        .replace('\\', "/");
                    let bytes = fs::read(&p).unwrap();
                    let digest = format!("{:x}", Sha256::digest(&bytes));
                    acc.push((rel, digest));
                }
            }
        }
        let mut out = Vec::new();
        walk(dir, dir, &mut out);
        out.sort();
        out
    }

    fn materialize_fixture_case(
        all: &[SharedFixtureCase],
        case: &SharedFixtureCase,
    ) -> (Value, Value) {
        let mut base_rows = if let Some(parent_name) = &case.inherit_base_from {
            all.iter()
                .find(|c| &c.name == parent_name)
                .expect("找不到 inheritBaseFrom 基准用例")
                .base
                .clone()
        } else {
            case.base.clone()
        };
        for ov in &case.base_overrides {
            let ov_id = ov.get("id").and_then(Value::as_str).unwrap_or("");
            if let Some(slot) = base_rows
                .iter_mut()
                .find(|r| r.get("id").and_then(Value::as_str) == Some(ov_id))
            {
                *slot = ov.clone();
            }
        }
        let drop_set: HashSet<&str> = case
            .target_drop_base_ids
            .iter()
            .map(String::as_str)
            .collect();
        let mut target_rows: Vec<Value> = base_rows
            .iter()
            .filter(|r| {
                let id = r.get("id").and_then(Value::as_str).unwrap_or("");
                !drop_set.contains(id)
            })
            .cloned()
            .collect();
        target_rows.extend(case.target_append.iter().cloned());
        (Value::Array(base_rows), Value::Array(target_rows))
    }

    #[test]
    fn shared_f2_fixture_matches_priority_classification_and_ambiguity_rules() {
        let fixture_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../tests/fixtures/research-impact-f2.json");
        let raw = fs::read_to_string(&fixture_path).expect("读取 research-impact-f2.json 失败");
        let parsed: SharedFixtureFile = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed.cases.len(), 2);

        for case in &parsed.cases {
            let (base_val, target_val) = materialize_fixture_case(&parsed.cases, case);
            let base_recs = parse_included_records_from_value(&base_val, None, true).unwrap();
            let target_recs = parse_included_records_from_value(&target_val, None, true).unwrap();
            let got = compare_included_records(&base_recs, &target_recs);

            assert_eq!(
                got.base_count, case.expected.base_count,
                "case={}",
                case.name
            );
            assert_eq!(
                got.target_count, case.expected.target_count,
                "case={}",
                case.name
            );
            assert_eq!(
                got.added
                    .iter()
                    .map(|r| r.record_key.clone())
                    .collect::<Vec<_>>(),
                case.expected.added_ids,
                "added mismatch in case={}",
                case.name
            );
            assert_eq!(
                got.completed
                    .iter()
                    .map(|c| c.target.record_key.clone())
                    .collect::<Vec<_>>(),
                case.expected.completed_target_ids,
                "completed mismatch in case={}",
                case.name
            );
            assert_eq!(
                got.removed
                    .iter()
                    .map(|r| r.record_key.clone())
                    .collect::<Vec<_>>(),
                case.expected.removed_base_ids,
                "removed mismatch in case={}",
                case.name
            );
            assert_eq!(
                got.unchanged_count, case.expected.unchanged_count,
                "unchanged mismatch in case={}",
                case.name
            );
            assert_eq!(
                got.ambiguous
                    .iter()
                    .map(|a| a.kind.clone())
                    .collect::<Vec<_>>(),
                case.expected.ambiguous_kinds,
                "ambiguous mismatch in case={}",
                case.name
            );
        }
    }

    #[test]
    fn git_history_impact_locates_notes_outline_manuscript_lines_redacts_and_stays_readonly() {
        let proj = TempProj::new("git-impact");
        let root = proj.path();
        run_git_test(root, &["init", "-q", "-b", "main"]);

        // L1 正式版：3 篇纳入（1 篇有全文即将被删、1 篇仅摘要即将补齐全文、1 篇有全文保持不变）
        fs::create_dir_all(root.join("papers")).unwrap();
        fs::create_dir_all(root.join("notes")).unwrap();
        fs::create_dir_all(root.join("manuscript")).unwrap();

        let l1_json = serde_json::to_string_pretty(&serde_json::json!([
            {
                "id": "p-keep-1",
                "title": "Stable NiFe Catalyst 1",
                "doi": "10.1000/keep-1",
                "bibKey": "Keep2025",
                "decision": "included",
                "pdf": "papers/keep-1.pdf"
            },
            {
                "id": "p-del-2",
                "title": "Retracted Catalyst Paper sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890ABCD",
                "doi": "10.1000/del-2",
                "bibKey": "Wang2024Del",
                "decision": "included",
                "pdf": "papers/del-2.pdf"
            },
            {
                "id": "p-abs-3",
                "title": "Previously Paywalled Paper 3",
                "doi": "10.1000/abs-3",
                "bibKey": "Liu2025Abs",
                "decision": "included"
            }
        ]))
        .unwrap();
        fs::write(root.join("papers/included.json"), format!("{l1_json}\n")).unwrap();
        run_git_test(root, &["add", "."]);
        run_git_test(root, &["commit", "-qm", "L1 formal"]);
        let sha_l1 = run_git_test(root, &["rev-parse", "HEAD"]);

        // 下游笔记、引文库、大纲与初稿均已消费 L1
        fs::write(
            root.join("notes/index.json"),
            serde_json::to_string_pretty(&serde_json::json!([
                { "id": "p-keep-1", "bibKey": "Keep2025", "fulltextStatus": "fulltext", "reviewStatus": "reviewed", "notePath": "notes/001-keep.md" },
                { "id": "p-del-2", "bibKey": "Wang2024Del", "fulltextStatus": "fulltext", "reviewStatus": "reviewed", "notePath": "notes/002-del.md" },
                { "id": "p-abs-3", "bibKey": "Liu2025Abs", "fulltextStatus": "abstract-only", "reviewStatus": "reviewed", "notePath": "notes/003-abs.md" }
            ]))
            .unwrap(),
        )
        .unwrap();
        fs::write(root.join("notes/001-keep.md"), "# Keep2025\n").unwrap();
        fs::write(root.join("notes/002-del.md"), "# Wang2024Del note\n").unwrap();
        fs::write(
            root.join("notes/003-abs.md"),
            "# Liu2025Abs abstract-only note\n",
        )
        .unwrap();
        fs::write(
            root.join("references.bib"),
            "@article{Keep2025,\n  doi = {10.1000/keep-1}\n}\n@article{Wang2024Del,\n  doi = {10.1000/del-2}\n}\n@article{Liu2025Abs,\n  doi = {10.1000/abs-3}\n}\n",
        )
        .unwrap();
        fs::write(
            root.join("outline.md"),
            "# 综述大纲\n\n## 3.2 失活机理\n- 拟引用（可写）：[@Keep2025; @Wang2024Del]\n- 拟引用（线索）：[@Liu2025Abs]\n\n## 覆盖检查\n",
        )
        .unwrap();
        fs::write(
            root.join("manuscript/draft.md"),
            "# Introduction\n\n Industrial alkaline durability was analyzed [@Keep2025].\nHowever, dissolution claims [@Wang2024Del] require scrutiny (token sk-proj-1234567890abcdefghijklmnopQRSTUVWX).\nAbstract-level ohmic drop was noted [@Liu2025Abs] [待核实].\n",
        )
        .unwrap();
        run_git_test(root, &["add", "."]);
        run_git_test(root, &["commit", "-qm", "downstream artifacts"]);

        // 采纳前：准备候选副本（补 1 篇 p-new-4、给 p-abs-3 补齐 PDF、删除 p-del-2）
        let cand_dir = TempProj::new("cand-wt");
        fs::create_dir_all(cand_dir.path().join("papers")).unwrap();
        // 项目根 papers/ 落入 p-abs-3 的真实 PDF
        fs::write(root.join("papers/abs-3.pdf"), "%PDF-1.4\n%%EOF\n").unwrap();
        let l2_json = serde_json::to_string_pretty(&serde_json::json!([
            {
                "id": "p-keep-1",
                "title": "Stable NiFe Catalyst 1",
                "doi": "10.1000/keep-1",
                "bibKey": "Keep2025",
                "decision": "included",
                "pdf": "papers/keep-1.pdf"
            },
            {
                "id": "p-abs-3",
                "title": "Previously Paywalled Paper 3",
                "doi": "10.1000/abs-3",
                "bibKey": "Liu2025Abs",
                "decision": "included",
                "pdf": "papers/abs-3.pdf"
            },
            {
                "id": "p-new-4",
                "title": "Newly Added Stack Study 4",
                "doi": "10.1000/new-4",
                "bibKey": "Zhao2026New",
                "decision": "included",
                "pdf": "papers/new-4.pdf"
            }
        ]))
        .unwrap();
        fs::write(
            cand_dir.path().join("papers/included.json"),
            format!("{l2_json}\n"),
        )
        .unwrap();

        let pre = compute_version_diff_at(
            root,
            Some("文献检索与筛选"),
            Some(&cand_dir.path().to_string_lossy()),
        )
        .unwrap();
        assert_eq!(pre.mode, "candidate_vs_formal");
        assert_eq!(pre.formal_count, 3, "采纳前正式数必须保持为 L1 的 3 篇");
        assert_eq!(pre.candidate_count, Some(3));
        assert_eq!(pre.added.len(), 1);
        assert_eq!(pre.completed.len(), 1);
        assert_eq!(pre.removed.len(), 1);

        // 正式采纳 L2 并写入验收账本
        fs::write(root.join("papers/included.json"), format!("{l2_json}\n")).unwrap();
        run_git_test(root, &["add", "papers/included.json"]);
        run_git_test(root, &["commit", "-qm", "L2 formal adopted"]);
        let sha_l2 = run_git_test(root, &["rev-parse", "HEAD"]);

        let log_l1 = AcceptanceLogEntry {
            kind: crate::review_contract::KIND_PIPELINE_MERGE.into(),
            goal_name: "lit-search / ccode/lit-search".into(),
            decided_at: "2026-12-15T10:00:00Z".into(),
            version_id: sha_l1.clone(),
            reviewed_sha: Some(sha_l1),
            paths: vec!["papers/included.json".into()],
            ..Default::default()
        };
        let log_l2 = AcceptanceLogEntry {
            kind: crate::review_contract::KIND_PIPELINE_MERGE.into(),
            goal_name: "lit-search / ccode/lit-search".into(),
            decided_at: "2026-12-16T10:00:00Z".into(),
            version_id: sha_l2.clone(),
            reviewed_sha: Some(sha_l2),
            paths: vec!["papers/included.json".into()],
            ..Default::default()
        };
        fs::write(
            root.join(".ccode/acceptance-log.jsonl"),
            format!(
                "{}\n{}\n",
                serde_json::to_string(&log_l1).unwrap(),
                serde_json::to_string(&log_l2).unwrap()
            ),
        )
        .unwrap();

        // 记录运行前全部项目文件哈希，验证计算全过程 100% 只读
        let hashes_before = hash_tree(root);
        let report = compute_downstream_impact_at(root, Some("文献检索与筛选"), None).unwrap();
        let hashes_after = hash_tree(root);
        assert_eq!(
            hashes_before, hashes_after,
            "下游影响计算必须严格只读，项目内任何文件哈希不得变化"
        );

        assert_eq!(report.diff.mode, "formal_vs_previous");
        assert_eq!(report.diff.freshness, "compared");
        assert_eq!(report.diff.previous_formal_count, Some(3));
        assert_eq!(report.diff.formal_count, 3);
        assert_eq!(report.diff.added.len(), 1);
        assert_eq!(report.diff.completed.len(), 1);
        assert_eq!(report.diff.removed.len(), 1);
        assert_eq!(report.diff.unchanged_count, 1);

        // 精读笔记组：列出新增、补齐（指向 notes/003-abs.md）与删除残留（指向 notes/002-del.md + references.bib 第 4 行）
        let notes_grp = report.groups.iter().find(|g| g.key == "notes").unwrap();
        assert!(notes_grp.items.iter().any(|i| {
            i.change_kind == "added_need_read" && i.record_key.as_deref() == Some("p-new-4")
        }));
        assert!(notes_grp.items.iter().any(|i| {
            i.change_kind == "completed_need_reread"
                && i.locations
                    .iter()
                    .any(|l| l.file == "notes/003-abs.md" && l.exists)
        }));
        let rem_note = notes_grp
            .items
            .iter()
            .find(|i| i.change_kind == "removed_residual")
            .expect("应定位到被删文献残留笔记");
        assert!(rem_note
            .locations
            .iter()
            .any(|l| l.file == "notes/002-del.md"));
        assert!(rem_note
            .locations
            .iter()
            .any(|l| l.file == "references.bib" && l.line == Some(4)));

        // 大纲组：定位 outline.md 第 4 行的 @Wang2024Del
        let outline_grp = report.groups.iter().find(|g| g.key == "outline").unwrap();
        let rem_outline = outline_grp
            .items
            .iter()
            .find(|i| i.change_kind == "removed_citation")
            .expect("应定位到大纲中已删除文献的引用行");
        assert_eq!(rem_outline.locations[0].file, "outline.md");
        assert_eq!(rem_outline.locations[0].line, Some(4));

        // 稿件组：定位 manuscript/draft.md 第 4 行的 @Wang2024Del，且敏感 token 已被脱敏
        let ms_grp = report
            .groups
            .iter()
            .find(|g| g.key == "manuscript")
            .unwrap();
        let rem_ms = ms_grp
            .items
            .iter()
            .find(|i| i.change_kind == "removed_citation")
            .expect("应定位到初稿中已删除文献的引用行");
        assert_eq!(rem_ms.locations[0].file, "manuscript/draft.md");
        assert_eq!(rem_ms.locations[0].line, Some(4));
        let serialized = serde_json::to_string(&report).unwrap();
        assert!(
            !serialized.contains("sk-ant-api03-") && !serialized.contains("sk-proj-1234567890"),
            "出站 DTO 与摘录必须完成敏感凭据脱敏：{serialized}"
        );

        // 默认勾选：只勾「精读新增」与「补读并复核」，大纲与初稿默认不勾
        let checked_ids: Vec<&str> = report
            .followup_options
            .iter()
            .filter(|o| o.default_checked)
            .map(|o| o.id.as_str())
            .collect();
        assert_eq!(checked_ids, vec!["read_added", "reread_completed"]);
        assert!(report
            .followup_options
            .iter()
            .any(|o| o.id == "check_outline" && !o.default_checked));
        assert!(report
            .followup_options
            .iter()
            .any(|o| o.id == "check_draft_citations" && !o.default_checked));
    }

    #[test]
    fn missing_acceptance_log_or_missing_git_commit_reports_unknown_without_guessing() {
        let proj = TempProj::new("unknown-ver");
        let root = proj.path();
        fs::create_dir_all(root.join("papers")).unwrap();
        fs::write(
            root.join("papers/included.json"),
            r#"[{"id":"a","title":"A","decision":"included"}]"#,
        )
        .unwrap();

        // 1. 无验收账本记录 → 无法判断是否最新
        let r1 = compute_downstream_impact_at(root, None, None).unwrap();
        assert_eq!(r1.diff.freshness, "unknown");
        assert_eq!(r1.diff.freshness_label, "无法判断是否最新");
        assert!(r1
            .diff
            .freshness_reason
            .as_deref()
            .unwrap_or("")
            .contains("验收保存记录"));

        // 2. 有验收记录但指向不存在的 Git 提交号 → 无法判断是否最新
        run_git_test(root, &["init", "-q", "-b", "main"]);
        let bogus = AcceptanceLogEntry {
            kind: crate::review_contract::KIND_PIPELINE_MERGE.into(),
            goal_name: "lit-search / ccode/lit-search".into(),
            decided_at: "2026-12-16T00:00:00Z".into(),
            version_id: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef".into(),
            paths: vec!["papers/included.json".into()],
            ..Default::default()
        };
        fs::write(
            root.join(".ccode/acceptance-log.jsonl"),
            format!("{}\n", serde_json::to_string(&bogus).unwrap()),
        )
        .unwrap();
        let r2 = compute_downstream_impact_at(root, None, None).unwrap();
        assert_eq!(r2.diff.freshness, "unknown");
        assert_eq!(r2.diff.freshness_label, "无法判断是否最新");
        assert!(r2
            .diff
            .freshness_reason
            .as_deref()
            .unwrap_or("")
            .contains("deadbeef"));
    }

    #[test]
    fn missing_or_renamed_files_and_insufficient_bibkey_evidence_are_explicitly_reported() {
        let proj = TempProj::new("missing-and-no-bib");
        let root = proj.path();
        run_git_test(root, &["init", "-q", "-b", "main"]);
        fs::create_dir_all(root.join("papers")).unwrap();
        fs::create_dir_all(root.join("notes")).unwrap();
        fs::create_dir_all(root.join("manuscript")).unwrap();

        let l1 = serde_json::to_string_pretty(&serde_json::json!([
            { "id": "p-nobib-1", "title": "Paper Without BibKey Or DOI", "decision": "included" },
            { "id": "p-keep-2", "title": "Paper Keep 2", "doi": "10.1000/k2", "bibKey": "Keep2", "decision": "included", "pdf": "papers/k2.pdf" }
        ]))
        .unwrap();
        fs::write(root.join("papers/included.json"), format!("{l1}\n")).unwrap();
        // notes/index.json 指向一份已被移除/改名的笔记 notes/001-moved.md
        fs::write(
            root.join("notes/index.json"),
            r#"[{"id":"p-nobib-1","bibKey":"","fulltextStatus":"fulltext","notePath":"notes/001-moved.md"}]"#,
        )
        .unwrap();
        fs::write(root.join("manuscript/draft.md"), "# Draft\n\nBody.\n").unwrap();
        run_git_test(root, &["add", "."]);
        run_git_test(root, &["commit", "-qm", "L1"]);
        let sha_l1 = run_git_test(root, &["rev-parse", "HEAD"]);

        let l2 = serde_json::to_string_pretty(&serde_json::json!([
            { "id": "p-keep-2", "title": "Paper Keep 2", "doi": "10.1000/k2", "bibKey": "Keep2", "decision": "included", "pdf": "papers/k2.pdf" }
        ]))
        .unwrap();
        fs::write(root.join("papers/included.json"), format!("{l2}\n")).unwrap();
        run_git_test(root, &["add", "papers/included.json"]);
        run_git_test(root, &["commit", "-qm", "L2"]);
        let sha_l2 = run_git_test(root, &["rev-parse", "HEAD"]);

        let log_l1 = AcceptanceLogEntry {
            kind: crate::review_contract::KIND_PIPELINE_MERGE.into(),
            goal_name: "lit-search / ccode/lit-search".into(),
            decided_at: "2026-12-15T10:00:00Z".into(),
            version_id: sha_l1,
            paths: vec!["papers/included.json".into()],
            ..Default::default()
        };
        let log_outline = AcceptanceLogEntry {
            kind: crate::review_contract::KIND_PIPELINE_MERGE.into(),
            goal_name: "outline / ccode/outline".into(),
            decided_at: "2026-12-15T12:00:00Z".into(),
            version_id: sha_l2.clone(),
            paths: vec!["outline.md".into()],
            ..Default::default()
        };
        let log_l2 = AcceptanceLogEntry {
            kind: crate::review_contract::KIND_PIPELINE_MERGE.into(),
            goal_name: "lit-search / ccode/lit-search".into(),
            decided_at: "2026-12-16T10:00:00Z".into(),
            version_id: sha_l2,
            paths: vec!["papers/included.json".into()],
            ..Default::default()
        };
        fs::write(
            root.join(".ccode/acceptance-log.jsonl"),
            format!(
                "{}\n{}\n{}\n",
                serde_json::to_string(&log_l1).unwrap(),
                serde_json::to_string(&log_outline).unwrap(),
                serde_json::to_string(&log_l2).unwrap()
            ),
        )
        .unwrap();

        let report = compute_downstream_impact_at(root, None, None).unwrap();
        let notes_grp = report.groups.iter().find(|g| g.key == "notes").unwrap();
        assert!(notes_grp.items.iter().any(|i| {
            i.locations
                .iter()
                .any(|l| l.file == "notes/001-moved.md" && !l.exists)
        }));
        let outline_grp = report.groups.iter().find(|g| g.key == "outline").unwrap();
        assert!(
            outline_grp
                .items
                .iter()
                .any(|i| i.change_kind == "missing_file"),
            "曾保存过的 outline.md 被移除后必须明确报告文件缺失"
        );
        let ms_grp = report
            .groups
            .iter()
            .find(|g| g.key == "manuscript")
            .unwrap();
        assert!(
            ms_grp
                .items
                .iter()
                .any(|i| i.change_kind == "insufficient_evidence"),
            "被删记录缺少引用键与 DOI 时必须明确报告证据不足"
        );
    }
}
