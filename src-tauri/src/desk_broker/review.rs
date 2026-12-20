//! 独立会审本体、首轮盲审隔离屏障、意见台账与结构化结果持久化（T16a，验收 A35）。
//!
//! 核心规则（Rust 权威判定）：
//! - 每场独立会审拥有独立 `reviewId`（不再借用 `deskId` 充当盲审轮次 ID），记录持久化于项目根
//!   `.ccode/local/independent-reviews.json`（Git 豁免目录），所有出站与落盘会话文本均经
//!   `sessions::redact_sensitive_text` 脱敏；
//! - 评审只读硬约束：所有 `reviewer` 席位权限固定为 `"discuss"`（只读），创建与运行期任何改档为可写的请求均被拒绝；
//! - 轮数与预算硬约束：受 20 轮上限（`MAX_REVIEW_ROUNDS = 20`）与花费上限约束；
//! - 意见计数口径（`first_valid_wins`，保留首条正式提交）：
//!   1. 同一评审同一轮重复回信：只计首次正式提交，后续重复回信忽略并递增 `duplicateIgnoredCount` 留痕；
//!   2. 延迟回信：用户已推进离开首轮（进入质疑/汇总/完成）后才到达的首轮未交回复，标 `late`（迟到），不计入本轮结论；
//!   3. 中断 / 超时 / 失败：标 `absent`（缺席），丢弃任何半截残留文本，绝不冒充正式意见；
//! - 首轮盲审隔离屏障：用户点击授权推进阶段前（`stage == "round1_blind"`），任何评审与主持均不得经 `desk read`
//!   读取评审首轮意见，主持亦不得在首轮结束前将一位评审的意见转发给另一位；
//! - 有限意见硬护栏：只要有效 `submitted` 评审数少于评审席总数（仅一方完成或有人缺席/迟到），结果强制标「有限意见」
//!   并列出缺席者，清空共识列表，且机械清洗剥离任何「达成共识」字样。

use super::review_barrier::{
    check_and_record_review_send_barrier, current_active_desk_snapshot, mark_initial_question_dispatched,
    sync_barrier_from_record,
};
use super::review_integrity::{
    derive_hints_from_desk_snapshot, derive_partial_opinion_label, evaluate_blind_review_integrity,
    sanitize_non_strict_blind_text, BlindReviewIntegrityDto,
};
use super::{support::clip_chars, DeskPaneSnapshot};
use crate::sessions::{self, redact_sensitive_text};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Component, Path, PathBuf};

pub const INDEPENDENT_REVIEWS_REL: &str = ".ccode/local/independent-reviews.json";
pub const MAX_REVIEW_ROUNDS: usize = 20;
const MAX_STORED_REVIEWS: usize = 64;
const MAX_OPINION_CHARS: usize = 16_000;

pub const ALLOWED_STAGES: &[&str] = &[
    "round1_blind",
    "cross_challenge",
    "synthesizing",
    "completed",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewMemberInputDto {
    pub slot_id: String,
    /// `"host"` | `"reviewer"`
    pub role: String,
    pub alias: String,
    pub tab_id: String,
    #[serde(default)]
    pub run_id: Option<String>,
    pub agent_id: String,
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub permission: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewMemberDto {
    pub slot_id: String,
    pub role: String,
    pub alias: String,
    pub tab_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    pub agent_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
    pub model: String,
    pub permission: String,
    pub readonly_locked: bool,
}

fn default_attempt_one() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewerLedgerEntryDto {
    pub slot_id: String,
    pub tab_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    pub alias: String,
    pub agent_id: String,
    pub model: String,
    pub round: usize,
    #[serde(default = "default_attempt_one")]
    pub attempt: u32,
    /// `"pending"` | `"submitted"` | `"late"` | `"absent"`
    pub status: String,
    /// 首次正式提交的评审意见（仅 `status == "submitted"` 时非空，已脱敏）
    #[serde(default)]
    pub opinion_text: String,
    /// 阶段推进后才迟到的回复留痕（仅审计备查，不计入本轮结论，已脱敏）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub late_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub absent_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submitted_at: Option<String>,
    #[serde(default)]
    pub duplicate_ignored_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AbsentReviewerDto {
    pub slot_id: String,
    pub alias: String,
    pub model: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewerEvidenceDto {
    pub reviewer_alias: String,
    pub file: String,
    pub location: String,
    pub excerpt: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewSuggestionDto {
    /// 稳定建议 ID（同一场会审重算结果 ID 不变），供逐项写回任务书复用
    pub id: String,
    pub title: String,
    pub detail: String,
    #[serde(default)]
    pub source_reviewers: Vec<String>,
    #[serde(default)]
    pub evidence_refs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edit: Option<crate::review_writeback::ReviewSuggestionEditDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adopted_revision: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AdoptedReviewSuggestionDto {
    pub suggestion_id: String,
    pub adopted_revision: String,
    pub adopted_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IndependentReviewOutcomeDto {
    pub is_limited_opinion: bool,
    pub can_claim_consensus: bool,
    pub status_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub partial_opinion_label: Option<String>,
    #[serde(default)]
    pub absent_reviewers: Vec<AbsentReviewerDto>,
    #[serde(default)]
    pub consensus: Vec<String>,
    #[serde(default)]
    pub divergences: Vec<String>,
    #[serde(default)]
    pub evidences: Vec<ReviewerEvidenceDto>,
    #[serde(default)]
    pub suggestions: Vec<ReviewSuggestionDto>,
    #[serde(default)]
    pub summary_text: String,
    pub generated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IndependentReviewRecordDto {
    pub review_id: String,
    pub desk_id: String,
    pub project_root: String,
    pub question: String,
    #[serde(default)]
    pub shared_files: Vec<String>,
    pub max_rounds: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget_usd: Option<f64>,
    /// `"round1_blind"` | `"cross_challenge"` | `"synthesizing"` | `"completed"`
    pub stage: String,
    /// `"first_valid_wins"`
    pub opinion_policy: String,
    pub single_vendor_warning: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blind_integrity: Option<BlindReviewIntegrityDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_step: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline_revision: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub adopted_suggestions: Vec<AdoptedReviewSuggestionDto>,
    pub members: Vec<ReviewMemberDto>,
    pub ledger: Vec<ReviewerLedgerEntryDto>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) followups: Vec<super::auto_collab::followup::ReviewFollowupDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<IndependentReviewOutcomeDto>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReviewLedgerFile {
    #[serde(default)]
    pub(crate) reviews: Vec<IndependentReviewRecordDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndependentReviewCreateInputDto {
    pub project_root: String,
    #[serde(default)]
    pub desk_id: Option<String>,
    pub question: String,
    #[serde(default)]
    pub shared_files: Vec<String>,
    #[serde(default)]
    pub max_rounds: Option<usize>,
    #[serde(default)]
    pub budget_usd: Option<f64>,
    #[serde(default)]
    pub target_step: Option<String>,
    pub members: Vec<ReviewMemberInputDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewSubmissionInputDto {
    pub project_root: String,
    pub review_id: String,
    #[serde(default)]
    pub slot_id: Option<String>,
    #[serde(default)]
    pub tab_id: Option<String>,
    #[serde(default)]
    pub run_id: Option<String>,
    /// `"reply"` | `"interrupted"` | `"timeout"` | `"failed"`
    pub kind: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewSubmissionResultDto {
    /// `"accepted"` | `"duplicate_ignored"` | `"marked_late"` | `"marked_absent"`
    pub verdict: String,
    pub record: IndependentReviewRecordDto,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewOutcomeInputDto {
    #[serde(default)]
    pub consensus: Vec<String>,
    #[serde(default)]
    pub divergences: Vec<String>,
    #[serde(default)]
    pub evidences: Vec<ReviewerEvidenceDto>,
    #[serde(default)]
    pub suggestions: Vec<ReviewSuggestionDto>,
    #[serde(default)]
    pub summary_text: String,
}

pub(super) fn load_review_record_for_barrier(
    cwd: &str,
    review_id: &str,
) -> Option<IndependentReviewRecordDto> {
    let root = resolve_project_root(cwd).ok()?;
    let file = read_reviews_file(&root).ok()?;
    file.reviews.into_iter().find(|r| r.review_id == review_id)
}

pub(crate) fn resolve_project_root(project_root: &str) -> Result<PathBuf, String> {
    let trimmed = project_root.trim();
    if trimmed.is_empty() {
        return Err("项目路径不能为空".into());
    }
    let root = crate::paths::canonicalize_plain(Path::new(&sessions::expand_tilde(trimmed)))
        .map_err(|e| format!("项目目录无效: {e}"))?;
    if !root.is_dir() {
        return Err("项目路径不是目录".into());
    }
    Ok(root)
}

pub(super) fn ensure_no_symlink_along(root: &Path, relative: &str) -> Result<(), String> {
    let mut path = root.to_path_buf();
    for part in Path::new(relative).components() {
        if matches!(part, Component::ParentDir) {
            return Err("独立会审记录路径越界，拒绝读写".into());
        }
        path.push(part);
        if fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err("独立会审记录路径经过符号链接，拒绝读写".into());
        }
    }
    Ok(())
}

fn sanitize_shared_files(files: &[String]) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for raw in files {
        let norm = raw.trim().replace('\\', "/");
        let clean = norm.trim_start_matches("./").trim();
        if clean.is_empty() {
            continue;
        }
        if Path::new(clean).is_absolute()
            || Path::new(clean)
                .components()
                .any(|c| matches!(c, Component::ParentDir | Component::Prefix(_)))
        {
            return Err(format!("可共享材料必须是项目内相对路径：{raw}"));
        }
        if seen.insert(clean.to_string()) {
            out.push(clean.to_string());
        }
    }
    Ok(out)
}

pub(crate) fn read_reviews_file(root: &Path) -> Result<ReviewLedgerFile, String> {
    ensure_no_symlink_along(root, INDEPENDENT_REVIEWS_REL)?;
    let path = root.join(INDEPENDENT_REVIEWS_REL);
    if !path.exists() {
        return Ok(ReviewLedgerFile::default());
    }
    let bytes = fs::read(&path).map_err(|e| format!("读取独立会审记录失败: {e}"))?;
    if bytes.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(ReviewLedgerFile::default());
    }
    serde_json::from_slice(&bytes).map_err(|e| format!("解析独立会审记录失败: {e}"))
}

pub(crate) fn write_reviews_file(root: &Path, file: &ReviewLedgerFile) -> Result<(), String> {
    ensure_no_symlink_along(root, INDEPENDENT_REVIEWS_REL)?;
    let path = root.join(INDEPENDENT_REVIEWS_REL);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建独立会审目录失败: {e}"))?;
    }
    let body = serde_json::to_string_pretty(file).map_err(|e| e.to_string())?;
    crate::profiles::atomic_write(&path, &body)
}

/// 当处于「有限意见」状态时，机械剥离任何声称「达成共识 / 已达成一致」的字样，确保界面与落盘记录均不越界声称共识。
pub fn sanitize_limited_opinion_text(text: &str) -> String {
    let mut out = redact_sensitive_text(text);
    for forbidden in [
        "已达成一致共识",
        "达成一致共识",
        "已达成共识",
        "达成共识",
        "一致共识",
        "形成共识",
    ] {
        if out.contains(forbidden) {
            out = out.replace(forbidden, "形成单方有限意见");
        }
    }
    out
}

pub(crate) fn redact_record(rec: &IndependentReviewRecordDto) -> IndependentReviewRecordDto {
    let mut out = rec.clone();
    out.question = redact_sensitive_text(&out.question);
    out.target_step = out
        .target_step
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(redact_sensitive_text);
    for m in &mut out.members {
        m.alias = redact_sensitive_text(&m.alias);
    }
    for e in &mut out.ledger {
        e.alias = redact_sensitive_text(&e.alias);
        e.opinion_text = redact_sensitive_text(&e.opinion_text);
        e.late_text = e.late_text.as_deref().map(redact_sensitive_text);
        e.absent_reason = e.absent_reason.as_deref().map(redact_sensitive_text);
    }
    let computed_integrity = out.blind_integrity.clone().unwrap_or_else(|| {
        let snap = current_active_desk_snapshot();
        let hints = derive_hints_from_desk_snapshot(&out.members, snap.as_ref());
        evaluate_blind_review_integrity(&out.members, hints)
    });
    let strict_blind_ok = computed_integrity.can_claim_strict_blind;
    out.blind_integrity = Some(computed_integrity);

    let adopted_list = out.adopted_suggestions.clone();
    let reviewer_total = out.members.iter().filter(|m| m.role == "reviewer").count();
    let submitted_count = out
        .ledger
        .iter()
        .filter(|e| e.status == "submitted" && !e.opinion_text.trim().is_empty())
        .count();
    if let Some(ref mut outcome) = out.outcome {
        let limited = outcome.is_limited_opinion;
        let clean = |s: &str| {
            let base = if limited {
                sanitize_limited_opinion_text(s)
            } else {
                redact_sensitive_text(s)
            };
            sanitize_non_strict_blind_text(&base, strict_blind_ok)
        };
        outcome.partial_opinion_label = derive_partial_opinion_label(reviewer_total, submitted_count);
        if limited {
            outcome.can_claim_consensus = false;
            outcome.status_label = "有限意见".into();
            outcome.consensus.clear();
        } else {
            outcome.consensus = outcome.consensus.iter().map(|s| clean(s)).collect();
        }
        outcome.divergences = outcome.divergences.iter().map(|s| clean(s)).collect();
        for ev in &mut outcome.evidences {
            ev.reviewer_alias = redact_sensitive_text(&ev.reviewer_alias);
            ev.file = redact_sensitive_text(&ev.file);
            ev.location = redact_sensitive_text(&ev.location);
            ev.excerpt = clean(&ev.excerpt);
        }
        for sg in &mut outcome.suggestions {
            sg.title = clean(&sg.title);
            sg.detail = clean(&sg.detail);
            sg.source_reviewers = sg
                .source_reviewers
                .iter()
                .map(|s| redact_sensitive_text(s))
                .collect();
            sg.evidence_refs = sg
                .evidence_refs
                .iter()
                .map(|s| redact_sensitive_text(s))
                .collect();
            if let Some(ref mut ed) = sg.edit {
                ed.section = redact_sensitive_text(&ed.section);
                ed.before = ed.before.as_deref().map(redact_sensitive_text);
                ed.after = ed.after.as_deref().map(&clean);
                ed.reason = clean(&ed.reason);
            }
            sg.adopted_revision = adopted_list
                .iter()
                .find(|a| a.suggestion_id == sg.id)
                .map(|a| a.adopted_revision.clone());
        }
        outcome.summary_text = clean(&outcome.summary_text);
    }
    out
}

fn extract_evidences_from_opinion(
    alias: &str,
    opinion: &str,
    shared_files: &[String],
) -> Vec<ReviewerEvidenceDto> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    // 1. 提取形如 `path/to/file.ext:12` 或 `TASK.md:14-20` 的显式位置引用
    for token in opinion.split(|c: char| {
        c.is_whitespace() || matches!(c, '（' | '）' | '(' | ')' | '，' | '。' | '；' | '`' | '"' | '\'' | '[' | ']')
    }) {
        if let Some((file_part, loc_part)) = token.split_once(':') {
            let f = file_part.trim();
            let l = loc_part.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != 'L');
            if !f.is_empty()
                && !l.is_empty()
                && (f.contains('.') || f.contains('/'))
                && l.chars().next().is_some_and(|c| c.is_ascii_digit() || c == 'L')
            {
                let key = format!("{alias}|{f}|{l}");
                if seen.insert(key) {
                    out.push(ReviewerEvidenceDto {
                        reviewer_alias: alias.to_string(),
                        file: f.to_string(),
                        location: format!("第 {l} 行"),
                        excerpt: clip_chars(opinion.trim(), 180),
                    });
                }
            }
        }
    }
    // 2. 若未写冒号行号但提及了共享材料文件名，也归档文件级证据定位
    for sf in shared_files {
        if opinion.contains(sf.as_str()) {
            let key = format!("{alias}|{sf}|全文");
            if seen.insert(key) && !out.iter().any(|e| e.file == *sf && e.reviewer_alias == alias) {
                out.push(ReviewerEvidenceDto {
                    reviewer_alias: alias.to_string(),
                    file: sf.clone(),
                    location: "共享材料对照".into(),
                    excerpt: clip_chars(opinion.trim(), 180),
                });
            }
        }
    }
    out
}

/// 根据当前意见台账与可选自定义汇总输入，计算权威会审结果卡（含结构化修改解析、有限意见与禁声称共识硬护栏）。
pub fn derive_outcome_from_ledger(
    rec: &IndependentReviewRecordDto,
    custom: Option<&ReviewOutcomeInputDto>,
) -> IndependentReviewOutcomeDto {
    let reviewer_members: Vec<&ReviewMemberDto> =
        rec.members.iter().filter(|m| m.role == "reviewer").collect();
    let submitted_entries: Vec<&ReviewerLedgerEntryDto> = rec
        .ledger
        .iter()
        .filter(|e| e.status == "submitted" && !e.opinion_text.trim().is_empty())
        .collect();

    let mut absent_reviewers = Vec::new();
    for m in &reviewer_members {
        let entry = rec.ledger.iter().find(|e| e.slot_id == m.slot_id);
        match entry.map(|e| e.status.as_str()) {
            Some("submitted") => {}
            Some("absent") => {
                let reason = entry
                    .and_then(|e| e.absent_reason.clone())
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "中断或未完成".into());
                absent_reviewers.push(AbsentReviewerDto {
                    slot_id: m.slot_id.clone(),
                    alias: redact_sensitive_text(&m.alias),
                    model: m.model.clone(),
                    reason: redact_sensitive_text(&reason),
                });
            }
            Some("late") => {
                absent_reviewers.push(AbsentReviewerDto {
                    slot_id: m.slot_id.clone(),
                    alias: redact_sensitive_text(&m.alias),
                    model: m.model.clone(),
                    reason: "迟到（未在首轮截止前提交，不计入本轮结论）".into(),
                });
            }
            _ => {
                absent_reviewers.push(AbsentReviewerDto {
                    slot_id: m.slot_id.clone(),
                    alias: redact_sensitive_text(&m.alias),
                    model: m.model.clone(),
                    reason: "未提交正式意见".into(),
                });
            }
        }
    }

    let is_limited =
        submitted_entries.len() < reviewer_members.len() || reviewer_members.len() < 2 || !absent_reviewers.is_empty();
    let can_claim_consensus = !is_limited && submitted_entries.len() >= 2;
    let status_label = if is_limited {
        "有限意见".to_string()
    } else {
        "独立会审完成".to_string()
    };

    let clean_fn = |s: &str| {
        if is_limited {
            sanitize_limited_opinion_text(s)
        } else {
            redact_sensitive_text(s)
        }
    };

    let evidences = match custom.filter(|c| !c.evidences.is_empty()) {
        Some(c) => c
            .evidences
            .iter()
            .map(|ev| ReviewerEvidenceDto {
                reviewer_alias: redact_sensitive_text(&ev.reviewer_alias),
                file: redact_sensitive_text(&ev.file),
                location: redact_sensitive_text(&ev.location),
                excerpt: clean_fn(&ev.excerpt),
            })
            .collect(),
        None => {
            let mut auto_ev = Vec::new();
            for entry in &submitted_entries {
                auto_ev.extend(extract_evidences_from_opinion(
                    &entry.alias,
                    &entry.opinion_text,
                    &rec.shared_files,
                ));
            }
            auto_ev
        }
    };

    let suggestions = match custom.filter(|c| !c.suggestions.is_empty()) {
        Some(c) => c
            .suggestions
            .iter()
            .enumerate()
            .map(|(i, sg)| {
                let id = if sg.id.trim().is_empty() {
                    format!("{}-sug-{}", rec.review_id, i + 1)
                } else {
                    sg.id.trim().to_string()
                };
                let adopted_revision = rec
                    .adopted_suggestions
                    .iter()
                    .find(|a| a.suggestion_id == id)
                    .map(|a| a.adopted_revision.clone());
                let edit = sg.edit.as_ref().map(|ed| crate::review_writeback::ReviewSuggestionEditDto {
                    section: redact_sensitive_text(&ed.section),
                    op: ed.op.clone(),
                    before: ed.before.as_deref().map(redact_sensitive_text),
                    after: ed.after.as_deref().map(&clean_fn),
                    reason: clean_fn(&ed.reason),
                });
                ReviewSuggestionDto {
                    id,
                    title: clean_fn(&sg.title),
                    detail: clean_fn(&sg.detail),
                    source_reviewers: sg
                        .source_reviewers
                        .iter()
                        .map(|s| redact_sensitive_text(s))
                        .collect(),
                    evidence_refs: sg
                        .evidence_refs
                        .iter()
                        .map(|s| redact_sensitive_text(s))
                        .collect(),
                    edit,
                    adopted_revision,
                }
            })
            .collect(),
        None => crate::review_writeback::extract_suggestions_from_submitted(
            &rec.review_id,
            &submitted_entries,
            &evidences,
            &rec.adopted_suggestions,
            is_limited,
        ),
    };

    let consensus = if is_limited {
        Vec::new()
    } else if let Some(c) = custom.filter(|c| !c.consensus.is_empty()) {
        c.consensus.iter().map(|s| clean_fn(s)).collect()
    } else {
        vec![format!(
            "两位评审（{}）均已完成独立盲审并提交核查依据。",
            submitted_entries
                .iter()
                .map(|e| e.alias.as_str())
                .collect::<Vec<_>>()
                .join("、")
        )]
    };

    let divergences = if let Some(c) = custom.filter(|c| !c.divergences.is_empty()) {
        c.divergences.iter().map(|s| clean_fn(s)).collect()
    } else if submitted_entries.len() >= 2 && submitted_entries[0].opinion_text != submitted_entries[1].opinion_text {
        submitted_entries
            .iter()
            .map(|e| format!("{}：{}", e.alias, clean_fn(&clip_chars(&e.opinion_text, 160))))
            .collect()
    } else {
        Vec::new()
    };

    let summary_text = if let Some(c) = custom.filter(|c| !c.summary_text.trim().is_empty()) {
        clean_fn(c.summary_text.trim())
    } else if is_limited {
        let absent_desc = absent_reviewers
            .iter()
            .map(|a| format!("{}（{}）", a.alias, a.reason))
            .collect::<Vec<_>>()
            .join("、");
        if submitted_entries.is_empty() {
            format!("有限意见：本轮暂无有效正式评审意见；缺席或未计入评审：{absent_desc}。")
        } else {
            format!(
                "有限意见（部分意见）：仅收到 {} 位评审（{}）的有效意见，缺席或未计入评审：{}。仅供参考，未形成多方结论。",
                submitted_entries.len(),
                submitted_entries
                    .iter()
                    .map(|e| e.alias.as_str())
                    .collect::<Vec<_>>()
                    .join("、"),
                absent_desc
            )
        }
    } else {
        format!(
            "已完成 {} 位只读评审的独立盲审对照，整理出 {} 条修改建议与 {} 处证据定位。",
            submitted_entries.len(),
            suggestions.len(),
            evidences.len()
        )
    };

    IndependentReviewOutcomeDto {
        is_limited_opinion: is_limited,
        can_claim_consensus,
        status_label,
        partial_opinion_label: derive_partial_opinion_label(
            reviewer_members.len(),
            submitted_entries.len(),
        ),
        absent_reviewers,
        consensus,
        divergences,
        evidences,
        suggestions,
        summary_text,
        generated_at: sessions::now_iso(),
    }
}

pub fn create_independent_review_at(
    input: IndependentReviewCreateInputDto,
) -> Result<IndependentReviewRecordDto, String> {
    create_independent_review_with_id_at(input, None)
}

pub(crate) fn create_independent_review_with_id_at(
    input: IndependentReviewCreateInputDto,
    explicit_review_id: Option<String>,
) -> Result<IndependentReviewRecordDto, String> {
    let root = resolve_project_root(&input.project_root)?;
    let root_str = root.to_string_lossy().into_owned();
    let question = input.question.trim();
    if question.is_empty() {
        return Err("独立会审的问题不能为空".into());
    }
    let max_rounds = input.max_rounds.unwrap_or(6);
    if max_rounds == 0 || max_rounds > MAX_REVIEW_ROUNDS {
        return Err(format!(
            "独立会审轮数须在 1～{MAX_REVIEW_ROUNDS} 轮以内（当前请求 {max_rounds} 轮）"
        ));
    }
    if let Some(b) = input.budget_usd {
        if !b.is_finite() || b < 0.0 {
            return Err("花费上限必须是非负数值".into());
        }
    }
    let shared_files = sanitize_shared_files(&input.shared_files)?;

    let reviewer_inputs: Vec<&ReviewMemberInputDto> =
        input.members.iter().filter(|m| m.role == "reviewer").collect();
    let host_inputs: Vec<&ReviewMemberInputDto> =
        input.members.iter().filter(|m| m.role == "host").collect();
    if host_inputs.is_empty() {
        return Err("独立会审需要指定一位主持对话".into());
    }
    if reviewer_inputs.len() < 2 {
        return Err("独立会审至少需要两位独立只读评审".into());
    }
    for r in &reviewer_inputs {
        let perm = r.permission.trim().to_ascii_lowercase();
        if !perm.is_empty() && perm != "discuss" && perm != "readonly" {
            return Err(format!(
                "评审席「{}」权限固定为只读（discuss），拒绝以可写权限（{}）创建会审",
                r.alias, r.permission
            ));
        }
    }

    let distinct_vendors: HashSet<String> = reviewer_inputs
        .iter()
        .map(|r| r.agent_id.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    let single_vendor_warning = distinct_vendors.len() < 2;

    let review_id = explicit_review_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("rev-{}", uuid::Uuid::new_v4().simple()));
    let desk_id = input
        .desk_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("desk-{review_id}"));
    let now = sessions::now_iso();

    let mut members = Vec::with_capacity(input.members.len());
    let mut ledger = Vec::with_capacity(reviewer_inputs.len());
    for (idx, m) in input.members.into_iter().enumerate() {
        let is_rev = m.role == "reviewer";
        let slot_id = if m.slot_id.trim().is_empty() {
            if is_rev {
                format!("reviewer_{idx}")
            } else {
                "host".into()
            }
        } else {
            m.slot_id.trim().to_string()
        };
        let alias = redact_sensitive_text(m.alias.trim());
        let run_id = m.run_id.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let profile_id = m
            .profile_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let permission = if is_rev {
            "discuss".into()
        } else if m.permission.trim().is_empty() {
            "ask".into()
        } else {
            m.permission.trim().to_string()
        };
        if is_rev {
            ledger.push(ReviewerLedgerEntryDto {
                slot_id: slot_id.clone(),
                tab_id: m.tab_id.trim().to_string(),
                run_id: run_id.clone(),
                alias: alias.clone(),
                agent_id: m.agent_id.trim().to_string(),
                model: m.model.trim().to_string(),
                round: 1,
                attempt: 1,
                status: "pending".into(),
                opinion_text: String::new(),
                late_text: None,
                absent_reason: None,
                submitted_at: None,
                duplicate_ignored_count: 0,
            });
        }
        members.push(ReviewMemberDto {
            slot_id,
            role: if is_rev { "reviewer".into() } else { "host".into() },
            alias,
            tab_id: m.tab_id.trim().to_string(),
            run_id,
            agent_id: m.agent_id.trim().to_string(),
            profile_id,
            model: m.model.trim().to_string(),
            permission,
            readonly_locked: is_rev,
        });
    }

    let _guard = crate::projects::project_config_lock(&root)?;
    let target_step = input
        .target_step
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let baseline_revision = match target_step.as_deref() {
        Some(step_name) => {
            let draft = crate::task_drafts::read_task_draft_at(&root, step_name)?;
            let _ = crate::review_writeback::ensure_current_draft_snapshot_in_lock(&root, step_name);
            draft.revision
        }
        None => None,
    };

    let record = redact_record(&IndependentReviewRecordDto {
        review_id,
        desk_id,
        project_root: root_str,
        question: question.to_string(),
        shared_files,
        max_rounds,
        budget_usd: input.budget_usd.filter(|&b| b > 0.0),
        stage: "round1_blind".into(),
        opinion_policy: "first_valid_wins".into(),
        single_vendor_warning,
        blind_integrity: None,
        target_step,
        baseline_revision,
        adopted_suggestions: Vec::new(),
        members,
        ledger,
        followups: Vec::new(),
        outcome: None,
        created_at: now.clone(),
        updated_at: now,
    });

    let mut file = read_reviews_file(&root)?;
    file.reviews.retain(|r| r.review_id != record.review_id);
    file.reviews.insert(0, record.clone());
    if file.reviews.len() > MAX_STORED_REVIEWS {
        file.reviews.truncate(MAX_STORED_REVIEWS);
    }
    write_reviews_file(&root, &file)?;
    sync_barrier_from_record(&record);
    // 首轮问题由 Mesa 直接送进评审会话：建档即登记为已下发，此后首轮授权前任何跨栏投递都不再放行
    let reviewer_tabs: Vec<String> = record
        .members
        .iter()
        .filter(|m| m.role == "reviewer")
        .map(|m| m.tab_id.clone())
        .collect();
    mark_initial_question_dispatched(&record.review_id, &reviewer_tabs);
    Ok(record)
}

pub fn list_independent_reviews_at(project_root: &str) -> Result<Vec<IndependentReviewRecordDto>, String> {
    let root = resolve_project_root(project_root)?;
    let _guard = crate::projects::project_config_lock(&root)?;
    let file = read_reviews_file(&root)?;
    let out: Vec<IndependentReviewRecordDto> = file.reviews.iter().map(redact_record).collect();
    for r in &out {
        if r.stage != "completed" {
            sync_barrier_from_record(r);
        }
    }
    Ok(out)
}

pub fn record_review_submission_at(
    input: ReviewSubmissionInputDto,
) -> Result<ReviewSubmissionResultDto, String> {
    let root = resolve_project_root(&input.project_root)?;
    let _guard = crate::projects::project_config_lock(&root)?;
    let mut file = read_reviews_file(&root)?;
    let Some(rec) = file.reviews.iter_mut().find(|r| r.review_id == input.review_id.trim()) else {
        return Err(format!("找不到独立会审记录：{}", input.review_id));
    };

    let slot_q = input.slot_id.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let tab_q = input.tab_id.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let run_q = input.run_id.as_deref().map(str::trim).filter(|s| !s.is_empty());

    let Some(entry) = rec.ledger.iter_mut().find(|e| {
        (slot_q.is_some() && Some(e.slot_id.as_str()) == slot_q)
            || (tab_q.is_some() && !e.tab_id.is_empty() && Some(e.tab_id.as_str()) == tab_q)
            || (run_q.is_some() && e.run_id.as_deref() == run_q)
    }) else {
        return Err("找不到对应的独立会审评审席位".into());
    };

    let now = sessions::now_iso();
    let kind = input.kind.trim().to_ascii_lowercase();
    let verdict: String;

    match kind.as_str() {
        "interrupted" | "timeout" | "failed" => {
            if entry.status == "submitted" {
                // 首轮已完整提交正式意见后，后续连接波动不抹除已入账的首轮独立意见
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
                entry.opinion_text.clear(); // 绝不用半截残留文字冒充正式意见
                entry.absent_reason = Some(redact_sensitive_text(reason));
                verdict = "marked_absent".into();
            }
        }
        "reply" => {
            let clean_text = redact_sensitive_text(&clip_chars(input.text.trim(), MAX_OPINION_CHARS));
            if clean_text.is_empty() {
                return Err("评审意见正文不能为空".into());
            }
            if entry.status == "submitted" {
                // 同一评审同一轮重复回信：只计首次正式意见，递增忽略计数留痕
                entry.duplicate_ignored_count = entry.duplicate_ignored_count.saturating_add(1);
                verdict = "duplicate_ignored".into();
            } else if entry.status == "absent" {
                // 已标记缺席（如中断后残留事件）：不得再用残留内容冒充正式意见
                entry.late_text = Some(clean_text);
                verdict = "marked_absent".into();
            } else if rec.stage != "round1_blind" {
                // 用户已推进到下一阶段（质疑/汇总/已完成）后才迟到的首轮回复：标「迟到」，不计入本轮结论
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
        "retry_reset" => {
            if entry.status == "submitted" {
                return Err(format!(
                    "评审席「{}」已成功提交正式意见，单席重试仅针对未完成或失败席位，无需重复请求",
                    entry.alias
                ));
            }
            entry.status = "pending".into();
            entry.opinion_text.clear();
            entry.absent_reason = None;
            entry.late_text = None;
            entry.attempt = entry.attempt.max(1).saturating_add(1);
            verdict = "retry_armed".into();
        }
        other => return Err(format!("不支持的会审台账事件类型：{other}")),
    }

    rec.updated_at = now;
    if rec.stage == "synthesizing" || rec.stage == "completed" || rec.outcome.is_some() {
        rec.outcome = Some(derive_outcome_from_ledger(rec, None));
    }
    let snapshot = redact_record(rec);
    write_reviews_file(&root, &file)?;
    sync_barrier_from_record(&snapshot);
    Ok(ReviewSubmissionResultDto {
        verdict,
        record: snapshot,
    })
}

pub fn advance_review_stage_at(
    project_root: &str,
    review_id: &str,
    next_stage: &str,
) -> Result<IndependentReviewRecordDto, String> {
    let target_stage = next_stage.trim();
    if !ALLOWED_STAGES.contains(&target_stage) || target_stage == "round1_blind" {
        return Err(format!("无效的目标会审阶段：{next_stage}"));
    }
    let root = resolve_project_root(project_root)?;
    let _guard = crate::projects::project_config_lock(&root)?;
    let mut file = read_reviews_file(&root)?;
    let Some(rec) = file.reviews.iter_mut().find(|r| r.review_id == review_id.trim()) else {
        return Err(format!("找不到独立会审记录：{review_id}"));
    };

    rec.stage = target_stage.to_string();
    // 终结会审时，仍停留在 pending 的评审正式封口为 absent
    if target_stage == "completed" {
        for entry in &mut rec.ledger {
            if entry.status == "pending" {
                entry.status = "absent".into();
                entry.opinion_text.clear();
                entry.absent_reason = Some("会审结束前未提交".into());
            }
        }
    }
    rec.updated_at = sessions::now_iso();
    if target_stage == "synthesizing" || target_stage == "completed" {
        rec.outcome = Some(derive_outcome_from_ledger(rec, None));
    }
    let snapshot = redact_record(rec);
    write_reviews_file(&root, &file)?;
    sync_barrier_from_record(&snapshot);
    Ok(snapshot)
}

pub fn save_review_outcome_at(
    project_root: &str,
    review_id: &str,
    input: ReviewOutcomeInputDto,
    mark_completed: bool,
) -> Result<IndependentReviewRecordDto, String> {
    let root = resolve_project_root(project_root)?;
    let _guard = crate::projects::project_config_lock(&root)?;
    let mut file = read_reviews_file(&root)?;
    let Some(rec) = file.reviews.iter_mut().find(|r| r.review_id == review_id.trim()) else {
        return Err(format!("找不到独立会审记录：{review_id}"));
    };

    if mark_completed {
        rec.stage = "completed".into();
        for entry in &mut rec.ledger {
            if entry.status == "pending" {
                entry.status = "absent".into();
                entry.opinion_text.clear();
                entry.absent_reason = Some("会审结束前未提交".into());
            }
        }
    } else if rec.stage == "round1_blind" {
        rec.stage = "synthesizing".into();
    }
    rec.outcome = Some(derive_outcome_from_ledger(rec, Some(&input)));
    rec.updated_at = sessions::now_iso();
    let snapshot = redact_record(rec);
    write_reviews_file(&root, &file)?;
    sync_barrier_from_record(&snapshot);
    Ok(snapshot)
}

#[tauri::command]
pub async fn independent_review_create(
    input: IndependentReviewCreateInputDto,
) -> Result<IndependentReviewRecordDto, String> {
    tauri::async_runtime::spawn_blocking(move || create_independent_review_at(input))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn independent_review_list(
    project_root: String,
) -> Result<Vec<IndependentReviewRecordDto>, String> {
    tauri::async_runtime::spawn_blocking(move || list_independent_reviews_at(&project_root))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn independent_review_record_submission(
    input: ReviewSubmissionInputDto,
) -> Result<ReviewSubmissionResultDto, String> {
    tauri::async_runtime::spawn_blocking(move || record_review_submission_at(input))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn independent_review_advance_stage(
    project_root: String,
    review_id: String,
    next_stage: String,
) -> Result<IndependentReviewRecordDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        advance_review_stage_at(&project_root, &review_id, &next_stage)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn independent_review_save_outcome(
    project_root: String,
    review_id: String,
    outcome: ReviewOutcomeInputDto,
    mark_completed: bool,
) -> Result<IndependentReviewRecordDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        save_review_outcome_at(&project_root, &review_id, outcome, mark_completed)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn independent_review_check_forward(
    desk_id: String,
    from_tab_id: String,
    target_tab_id: String,
    message: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let snap = current_active_desk_snapshot();
        let find_or_stub = |tid: &str| -> DeskPaneSnapshot {
            snap.as_ref()
                .and_then(|s| s.panes.iter().find(|p| p.tab_id == tid).cloned())
                .unwrap_or_else(|| DeskPaneSnapshot {
                    tab_id: tid.to_string(),
                    ..Default::default()
                })
        };
        let caller = find_or_stub(from_tab_id.trim());
        let target = find_or_stub(target_tab_id.trim());
        check_and_record_review_send_barrier(&desk_id, &caller, &target, &message, false)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
#[path = "review_tests.rs"]
mod tests;
