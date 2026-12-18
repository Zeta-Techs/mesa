//! 科研工作区结构化审阅批注、候选版本序号与发回记录台账（T12，验收 A26、A28）。
//!
//! 规则边界：
//! - 存储在**项目根** `.ccode/local/review-records/<工作区 slug>.json`，绝不写进 AI 可写的工作副本；
//! - `.ccode/local/` 已在 `mesa-git-exemptions.json` 登记豁免，不污染主仓或工作树的 Git 脏状态；
//! - 工作区 slug 统一复用 `crate::projects::draft_step_slug(step_name, workspace_name)`（并共读
//!   `tests/fixtures/review-workspace-slugs.json` 与前端镜像对账），再经 `ensure_no_symlink_along`
//!   逐段拦截 `..` 与符号链接越界；
//! - 全部命令均为 `async fn` + `spawn_blocking`，在 `projects::project_config_lock` 内读-改-原子写。

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};

use crate::sessions;

const REVIEW_RECORDS_DIR_REL: &str = ".ccode/local/review-records";

const ALLOWED_SOURCES: &[&str] = &["selection", "check", "aside"];
const ALLOWED_STATUSES: &[&str] = &["pending", "sent", "resolved", "needs_relocate"];
const ALLOWED_TARGET_KINDS: &[&str] = &["original", "fresh"];

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewAnnotationAnchorDto {
    /// 选中文本或定位摘录
    #[serde(default)]
    pub quote: String,
    /// 前文少量上下文（用于同名短句消歧与文件变化后重定位）
    #[serde(default)]
    pub prefix: String,
    /// 后文少量上下文
    #[serde(default)]
    pub suffix: String,
    /// 1-based 起始行号提示
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    /// 1-based 结束行号提示
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u32>,
    /// 图片 / PDF 框选红框图路径（若有）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mark_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewAnnotationSendRecordDto {
    /// `"original"`（原执行会话） | `"fresh"`（新开会话）
    pub target_kind: String,
    /// 目标键（如 `"original"` 或 `"fresh:claude:prof-1:claude-sonnet-4-5"`）
    pub target_key: String,
    /// 防重复发送幂等键（候选标识 + 意见集合哈希 + 目标键）
    pub send_key: String,
    /// 人类可读目标说明
    pub session_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// 发回时所处候选版本号（v<round>）
    pub round: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub candidate_id: Option<String>,
    pub sent_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewAnnotationDto {
    pub id: String,
    /// 工作区内相对文件路径（统一 `/` 分隔；纯全局侧聊意见可为空串）
    #[serde(default)]
    pub file_path: String,
    /// 写批注时该文件的内容 SHA-256 哈希（或 Git blob 哈希）
    #[serde(default)]
    pub file_version: String,
    pub anchor: ReviewAnnotationAnchorDto,
    pub comment: String,
    /// `"selection"`（正文划选） | `"check"`（核验清单） | `"aside"`（侧聊/研讨）
    pub source: String,
    /// `"pending"`（待发送） | `"sent"`（已发送） | `"resolved"`（已处理） | `"needs_relocate"`（需重新定位）
    pub status: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub send_records: Vec<ReviewAnnotationSendRecordDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewAnnotationInputDto {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub file_path: String,
    #[serde(default)]
    pub file_version: String,
    #[serde(default)]
    pub anchor: ReviewAnnotationAnchorDto,
    pub comment: String,
    pub source: String,
    #[serde(default)]
    pub status: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewAnnotationPatchDto {
    pub id: String,
    #[serde(default)]
    pub file_version: Option<String>,
    #[serde(default)]
    pub anchor: Option<ReviewAnnotationAnchorDto>,
    #[serde(default)]
    pub comment: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewVersionEntryDto {
    pub version_number: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub candidate_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    pub recorded_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewRecordDto {
    pub schema_version: u32,
    pub workspace_slug: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_name: Option<String>,
    /// 当前审阅版本号（用于标题「正在审阅 · <步骤名> v<current_version>」，恒 >= 1）
    pub current_version: u32,
    #[serde(default)]
    pub versions: Vec<ReviewVersionEntryDto>,
    #[serde(default)]
    pub annotations: Vec<ReviewAnnotationDto>,
    /// 按目标槽位（`"original"` / `"fresh"`）隔离保存的退回附言草稿
    #[serde(default)]
    pub send_drafts: BTreeMap<String, String>,
    /// 已成功投递的防重发送键集合
    #[serde(default)]
    pub dispatched_send_keys: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkReviewAnnotationsSentInputDto {
    pub annotation_ids: Vec<String>,
    pub target_kind: String,
    pub target_key: String,
    pub send_key: String,
    pub session_label: String,
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    pub round: u32,
    #[serde(default)]
    pub candidate_id: Option<String>,
}

/// 统一工作区审阅记录 slug：直接复用 `projects::draft_step_slug(step_name, workspace_name)`。
/// 若前端已传入 `workspace_slug`，仍再过一次 `draft_step_slug("", raw)` 清洗，彻底阻断路径穿越与保留设备名。
pub(crate) fn normalize_review_workspace_slug(
    workspace_slug: Option<&str>,
    step_name: Option<&str>,
    workspace_name: Option<&str>,
) -> Result<String, String> {
    let raw_slug = workspace_slug.unwrap_or("").trim();
    let s_name = step_name.unwrap_or("").trim();
    let w_name = workspace_name.unwrap_or("").trim();
    if raw_slug.is_empty() && s_name.is_empty() && w_name.is_empty() {
        return Err("工作区标识不能为空".into());
    }
    let slug = if !raw_slug.is_empty() {
        crate::projects::draft_step_slug("", raw_slug)
    } else {
        crate::projects::draft_step_slug(s_name, w_name)
    };
    Ok(slug)
}

fn resolve_project_root(project_root: &str) -> Result<PathBuf, String> {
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

fn ensure_no_symlink_along(root: &Path, relative: &str) -> Result<(), String> {
    let mut path = root.to_path_buf();
    for part in Path::new(relative).components() {
        if matches!(
            part,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        ) {
            return Err("审阅记录内部路径越界，拒绝读写".into());
        }
        path.push(part);
        if fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err("审阅记录路径经过符号链接，拒绝读写".into());
        }
    }
    Ok(())
}

fn record_rel_path(slug: &str) -> String {
    format!("{REVIEW_RECORDS_DIR_REL}/{slug}.json")
}

fn normalize_rel_file_path(raw: &str) -> Result<String, String> {
    let cleaned = raw
        .trim()
        .replace('\\', "/")
        .trim_start_matches("./")
        .to_string();
    if cleaned.is_empty() {
        return Ok(String::new());
    }
    for part in Path::new(&cleaned).components() {
        if matches!(
            part,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        ) {
            return Err(format!("批注文件路径越界: {raw}"));
        }
    }
    Ok(cleaned)
}

fn clean_opt(v: Option<&str>) -> Option<String> {
    v.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

/// 从项目既有验收账本与步骤轮次台账推导该工作区的最低轮次基线（至少为 1）：
/// - 已保存进项目的 `pipeline_merge` 次数 `saved_count` → 当前在审至少是第 `saved_count + 1` 版；
/// - `.ccode/step-rounds.jsonl` 里该工作区登记的正式开轮次数 `round_starts` → 至少 `round_starts`。
fn prior_workspace_round_floor(root: &Path, workspace_id: Option<&str>) -> u32 {
    let Some(ws_id) = workspace_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return 1;
    };
    let saved_merges = crate::projects::read_acceptance_log_at(root)
        .into_iter()
        .filter(|e| {
            e.kind == crate::review_contract::KIND_PIPELINE_MERGE
                && e.scene_ref.as_deref() == Some(ws_id)
        })
        .count() as u32;
    let round_starts = read_step_round_starts_count(root, ws_id);
    1_u32.max(saved_merges.saturating_add(1)).max(round_starts)
}

fn read_step_round_starts_count(root: &Path, ws_id: &str) -> u32 {
    let path = root.join(".ccode/step-rounds.jsonl");
    let Ok(text) = fs::read_to_string(path) else {
        return 0;
    };
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Row {
        #[serde(default)]
        workspace_id: String,
        #[serde(default)]
        kind: String,
    }
    let mut n = 0u32;
    for line in text.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        if let Ok(row) = serde_json::from_str::<Row>(t) {
            if row.workspace_id == ws_id && row.kind != "ack" && row.kind != "sync" {
                n = n.saturating_add(1);
            }
        }
    }
    n
}

fn empty_record(
    slug: &str,
    workspace_id: Option<&str>,
    workspace_name: Option<&str>,
    step_name: Option<&str>,
    floor: u32,
) -> ReviewRecordDto {
    ReviewRecordDto {
        schema_version: 1,
        workspace_slug: slug.to_string(),
        workspace_id: clean_opt(workspace_id),
        workspace_name: clean_opt(workspace_name),
        step_name: clean_opt(step_name),
        current_version: floor.max(1),
        versions: Vec::new(),
        annotations: Vec::new(),
        send_drafts: BTreeMap::new(),
        dispatched_send_keys: Vec::new(),
    }
}

fn read_record_unlocked(
    root: &Path,
    slug: &str,
    workspace_id: Option<&str>,
    workspace_name: Option<&str>,
    step_name: Option<&str>,
) -> Result<ReviewRecordDto, String> {
    let rel = record_rel_path(slug);
    ensure_no_symlink_along(root, &rel)?;
    let floor = prior_workspace_round_floor(root, workspace_id);
    let path = root.join(&rel);
    if !path.exists() {
        return Ok(empty_record(slug, workspace_id, workspace_name, step_name, floor));
    }
    let bytes = fs::read(&path).map_err(|e| format!("读取审阅记录失败: {e}"))?;
    if bytes.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(empty_record(slug, workspace_id, workspace_name, step_name, floor));
    }
    let mut parsed: ReviewRecordDto =
        serde_json::from_slice(&bytes).map_err(|e| format!("解析审阅记录失败: {e}"))?;
    parsed.workspace_slug = slug.to_string();
    if parsed.schema_version == 0 {
        parsed.schema_version = 1;
    }
    if parsed.workspace_id.is_none() {
        parsed.workspace_id = clean_opt(workspace_id);
    }
    if parsed.workspace_name.is_none() {
        parsed.workspace_name = clean_opt(workspace_name);
    }
    if parsed.step_name.is_none() {
        parsed.step_name = clean_opt(step_name);
    }
    let max_ver = parsed
        .versions
        .iter()
        .map(|v| v.version_number)
        .max()
        .unwrap_or(0);
    parsed.current_version = parsed.current_version.max(max_ver).max(floor).max(1);
    Ok(parsed)
}

fn write_record_unlocked(root: &Path, record: &ReviewRecordDto) -> Result<(), String> {
    let rel = record_rel_path(&record.workspace_slug);
    ensure_no_symlink_along(root, &rel)?;
    let path = root.join(&rel);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建审阅记录目录失败: {e}"))?;
    }
    let body = serde_json::to_string_pretty(record).map_err(|e| e.to_string())?;
    crate::profiles::atomic_write(&path, &body)
}

/// 在不落盘修改的前提下预览传入 `(head_commit, candidate_id)` 对应的 `v<n>` 版本号。
fn preview_version_number(
    record: &ReviewRecordDto,
    floor: u32,
    head_commit: Option<&str>,
    candidate_id: Option<&str>,
) -> u32 {
    let head = clean_opt(head_commit);
    let cand = clean_opt(candidate_id);
    if let Some(ref cid) = cand {
        if let Some(hit) = record
            .versions
            .iter()
            .find(|v| v.candidate_id.as_deref() == Some(cid.as_str()))
        {
            return hit.version_number.max(floor).max(1);
        }
    }
    if let Some(ref sha) = head {
        // 初次打开先拿到 HEAD、紧接着首次核验补上 candidate_id 时，若最新一条正是同一 HEAD 且尚无 candidate_id，归为同一版不虚增
        if let Some(hit) = record.versions.iter().rev().find(|v| {
            v.head_commit.as_deref() == Some(sha.as_str())
                && (cand.is_none() || v.candidate_id.is_none())
        }) {
            return hit.version_number.max(floor).max(1);
        }
    }
    if head.is_none() && cand.is_none() {
        return record.current_version.max(floor).max(1);
    }
    if record.versions.is_empty() {
        return record.current_version.max(floor).max(1);
    }
    let max_existing = record
        .versions
        .iter()
        .map(|v| v.version_number)
        .max()
        .unwrap_or(record.current_version);
    max_existing.saturating_add(1).max(floor).max(1)
}

/// 将当前候选或工作树 HEAD 绑定进版本列表并更新 `current_version`。
fn apply_version_binding(
    record: &mut ReviewRecordDto,
    floor: u32,
    head_commit: Option<&str>,
    candidate_id: Option<&str>,
    run_id: Option<&str>,
) -> u32 {
    let head = clean_opt(head_commit);
    let cand = clean_opt(candidate_id);
    let rid = clean_opt(run_id);
    if head.is_none() && cand.is_none() {
        record.current_version = record.current_version.max(floor).max(1);
        return record.current_version;
    }
    if let Some(ref cid) = cand {
        if let Some(existing) = record
            .versions
            .iter_mut()
            .find(|v| v.candidate_id.as_deref() == Some(cid.as_str()))
        {
            if existing.head_commit.is_none() && head.is_some() {
                existing.head_commit = head;
            }
            if existing.run_id.is_none() && rid.is_some() {
                existing.run_id = rid;
            }
            record.current_version = record
                .current_version
                .max(existing.version_number)
                .max(floor)
                .max(1);
            return existing.version_number;
        }
    }
    if let Some(ref sha) = head {
        if let Some(existing) = record.versions.iter_mut().rev().find(|v| {
            v.head_commit.as_deref() == Some(sha.as_str())
                && (cand.is_none() || v.candidate_id.is_none())
        }) {
            if existing.candidate_id.is_none() && cand.is_some() {
                existing.candidate_id = cand;
            }
            if existing.run_id.is_none() && rid.is_some() {
                existing.run_id = rid;
            }
            record.current_version = record
                .current_version
                .max(existing.version_number)
                .max(floor)
                .max(1);
            return existing.version_number;
        }
    }
    let next_ver = if record.versions.is_empty() {
        record.current_version.max(floor).max(1)
    } else {
        let max_existing = record
            .versions
            .iter()
            .map(|v| v.version_number)
            .max()
            .unwrap_or(record.current_version);
        max_existing.saturating_add(1).max(floor).max(1)
    };
    record.versions.push(ReviewVersionEntryDto {
        version_number: next_ver,
        head_commit: head,
        candidate_id: cand,
        run_id: rid,
        recorded_at: sessions::now_iso(),
    });
    record.current_version = next_ver;
    next_ver
}

fn compute_worktree_file_sha256(worktree_path: &str, rel_file: &str) -> Option<String> {
    if worktree_path.trim().is_empty() || rel_file.trim().is_empty() {
        return None;
    }
    let wt = crate::paths::canonicalize_plain(Path::new(&sessions::expand_tilde(worktree_path))).ok()?;
    ensure_no_symlink_along(&wt, rel_file).ok()?;
    let full = wt.join(rel_file);
    let meta = fs::symlink_metadata(&full).ok()?;
    if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > 16 * 1024 * 1024 {
        return None;
    }
    let bytes = fs::read(&full).ok()?;
    Some(format!("{:x}", Sha256::digest(&bytes)))
}

pub(crate) fn read_review_record_at(
    root: &Path,
    slug: &str,
    workspace_id: Option<&str>,
    workspace_name: Option<&str>,
    step_name: Option<&str>,
    head_commit: Option<&str>,
    candidate_id: Option<&str>,
) -> Result<ReviewRecordDto, String> {
    let _guard = crate::projects::project_config_lock(root)?;
    let floor = prior_workspace_round_floor(root, workspace_id);
    let mut record = read_record_unlocked(root, slug, workspace_id, workspace_name, step_name)?;
    record.current_version = preview_version_number(&record, floor, head_commit, candidate_id);
    Ok(record)
}

pub(crate) fn record_review_version_at(
    root: &Path,
    slug: &str,
    workspace_id: Option<&str>,
    workspace_name: Option<&str>,
    step_name: Option<&str>,
    head_commit: Option<&str>,
    candidate_id: Option<&str>,
    run_id: Option<&str>,
) -> Result<ReviewRecordDto, String> {
    let _guard = crate::projects::project_config_lock(root)?;
    let floor = prior_workspace_round_floor(root, workspace_id);
    let mut record = read_record_unlocked(root, slug, workspace_id, workspace_name, step_name)?;
    if let Some(ws_id) = clean_opt(workspace_id) {
        record.workspace_id = Some(ws_id);
    }
    if let Some(ws_name) = clean_opt(workspace_name) {
        record.workspace_name = Some(ws_name);
    }
    if let Some(st_name) = clean_opt(step_name) {
        record.step_name = Some(st_name);
    }
    apply_version_binding(&mut record, floor, head_commit, candidate_id, run_id);
    write_record_unlocked(root, &record)?;
    Ok(record)
}

pub(crate) fn upsert_review_annotation_at(
    root: &Path,
    slug: &str,
    workspace_id: Option<&str>,
    workspace_name: Option<&str>,
    step_name: Option<&str>,
    worktree_path: Option<&str>,
    head_commit: Option<&str>,
    candidate_id: Option<&str>,
    run_id: Option<&str>,
    input: ReviewAnnotationInputDto,
) -> Result<ReviewRecordDto, String> {
    let source = input.source.trim();
    if !ALLOWED_SOURCES.contains(&source) {
        return Err(format!("不支持的批注来源: {source}"));
    }
    let status = input.status.as_deref().unwrap_or("pending").trim();
    if !ALLOWED_STATUSES.contains(&status) {
        return Err(format!("不支持的批注状态: {status}"));
    }
    let comment = input.comment.trim().to_string();
    if comment.is_empty() {
        return Err("批注意见不能为空".into());
    }
    let file_path = normalize_rel_file_path(&input.file_path)?;
    let mut file_version = input.file_version.trim().to_string();
    if file_version.is_empty() && !file_path.is_empty() {
        if let Some(wt) = worktree_path {
            if let Some(h) = compute_worktree_file_sha256(wt, &file_path) {
                file_version = h;
            }
        }
    }

    let _guard = crate::projects::project_config_lock(root)?;
    let floor = prior_workspace_round_floor(root, workspace_id);
    let mut record = read_record_unlocked(root, slug, workspace_id, workspace_name, step_name)?;
    if let Some(ws_id) = clean_opt(workspace_id) {
        record.workspace_id = Some(ws_id);
    }
    if let Some(ws_name) = clean_opt(workspace_name) {
        record.workspace_name = Some(ws_name);
    }
    if let Some(st_name) = clean_opt(step_name) {
        record.step_name = Some(st_name);
    }
    apply_version_binding(&mut record, floor, head_commit, candidate_id, run_id);

    let now = sessions::now_iso();
    let id = input
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| format!("ann-{}", uuid::Uuid::new_v4().simple()));

    let anchor = ReviewAnnotationAnchorDto {
        quote: input.anchor.quote,
        prefix: input.anchor.prefix,
        suffix: input.anchor.suffix,
        line: input.anchor.line,
        end_line: input.anchor.end_line,
        mark_path: clean_opt(input.anchor.mark_path.as_deref()),
    };

    if let Some(existing) = record.annotations.iter_mut().find(|a| a.id == id) {
        existing.file_path = file_path;
        if !file_version.is_empty() {
            existing.file_version = file_version;
        }
        existing.anchor = anchor;
        existing.comment = comment;
        existing.source = source.to_string();
        if input.status.is_some() {
            existing.status = status.to_string();
        }
        existing.updated_at = now;
    } else {
        record.annotations.push(ReviewAnnotationDto {
            id,
            file_path,
            file_version,
            anchor,
            comment,
            source: source.to_string(),
            status: status.to_string(),
            created_at: now.clone(),
            updated_at: now,
            send_records: Vec::new(),
        });
    }

    write_record_unlocked(root, &record)?;
    Ok(record)
}

pub(crate) fn update_review_annotations_batch_at(
    root: &Path,
    slug: &str,
    patches: Vec<ReviewAnnotationPatchDto>,
) -> Result<ReviewRecordDto, String> {
    let _guard = crate::projects::project_config_lock(root)?;
    let mut record = read_record_unlocked(root, slug, None, None, None)?;
    if patches.is_empty() {
        return Ok(record);
    }
    let now = sessions::now_iso();
    let mut dirty = false;
    for patch in patches {
        if let Some(st) = patch.status.as_deref() {
            if !ALLOWED_STATUSES.contains(&st.trim()) {
                return Err(format!("不支持的批注状态: {st}"));
            }
        }
        let Some(existing) = record.annotations.iter_mut().find(|a| a.id == patch.id) else {
            continue;
        };
        if let Some(fv) = patch.file_version {
            let fv_trimmed = fv.trim().to_string();
            if existing.file_version != fv_trimmed {
                existing.file_version = fv_trimmed;
                dirty = true;
            }
        }
        if let Some(anchor) = patch.anchor {
            if existing.anchor != anchor {
                existing.anchor = anchor;
                dirty = true;
            }
        }
        if let Some(comment) = patch.comment {
            let trimmed = comment.trim().to_string();
            if !trimmed.is_empty() && existing.comment != trimmed {
                existing.comment = trimmed;
                dirty = true;
            }
        }
        if let Some(status) = patch.status {
            let st = status.trim().to_string();
            if existing.status != st {
                existing.status = st;
                dirty = true;
            }
        }
        if dirty {
            existing.updated_at = now.clone();
        }
    }
    if dirty {
        write_record_unlocked(root, &record)?;
    }
    Ok(record)
}

pub(crate) fn delete_review_annotation_at(
    root: &Path,
    slug: &str,
    annotation_id: &str,
) -> Result<ReviewRecordDto, String> {
    let _guard = crate::projects::project_config_lock(root)?;
    let mut record = read_record_unlocked(root, slug, None, None, None)?;
    let before = record.annotations.len();
    record.annotations.retain(|a| a.id != annotation_id.trim());
    if record.annotations.len() != before {
        write_record_unlocked(root, &record)?;
    }
    Ok(record)
}

pub(crate) fn mark_review_annotations_sent_at(
    root: &Path,
    slug: &str,
    input: MarkReviewAnnotationsSentInputDto,
) -> Result<ReviewRecordDto, String> {
    let target_kind = input.target_kind.trim();
    if !ALLOWED_TARGET_KINDS.contains(&target_kind) {
        return Err(format!("不支持的发送目标类型: {target_kind}"));
    }
    let send_key = input.send_key.trim().to_string();
    if send_key.is_empty() {
        return Err("发送防重键不能为空".into());
    }
    let _guard = crate::projects::project_config_lock(root)?;
    let mut record = read_record_unlocked(root, slug, None, None, None)?;
    let now = sessions::now_iso();
    let round = input.round.max(record.current_version).max(1);
    record.current_version = record.current_version.max(round);

    if !record.dispatched_send_keys.iter().any(|k| k == &send_key) {
        record.dispatched_send_keys.push(send_key.clone());
    }

    let id_set: std::collections::HashSet<&str> =
        input.annotation_ids.iter().map(String::as_str).collect();
    for ann in &mut record.annotations {
        if !id_set.contains(ann.id.as_str()) {
            continue;
        }
        ann.status = "sent".to_string();
        ann.updated_at = now.clone();
        if !ann.send_records.iter().any(|r| r.send_key == send_key) {
            ann.send_records.push(ReviewAnnotationSendRecordDto {
                target_kind: target_kind.to_string(),
                target_key: input.target_key.trim().to_string(),
                send_key: send_key.clone(),
                session_label: input.session_label.trim().to_string(),
                agent_id: clean_opt(input.agent_id.as_deref()),
                session_id: clean_opt(input.session_id.as_deref()),
                round,
                candidate_id: clean_opt(input.candidate_id.as_deref()),
                sent_at: now.clone(),
            });
        }
    }

    write_record_unlocked(root, &record)?;
    Ok(record)
}

pub(crate) fn save_review_send_draft_at(
    root: &Path,
    slug: &str,
    target_slot: &str,
    draft: &str,
) -> Result<ReviewRecordDto, String> {
    let slot = target_slot.trim();
    if !ALLOWED_TARGET_KINDS.contains(&slot) {
        return Err(format!("不支持的草稿目标槽位: {slot}"));
    }
    let _guard = crate::projects::project_config_lock(root)?;
    let mut record = read_record_unlocked(root, slug, None, None, None)?;
    if draft.trim().is_empty() {
        record.send_drafts.remove(slot);
    } else {
        record.send_drafts.insert(slot.to_string(), draft.to_string());
    }
    write_record_unlocked(root, &record)?;
    Ok(record)
}

fn resolve_root_and_slug(
    project_root: &str,
    workspace_slug: Option<&str>,
    step_name: Option<&str>,
    workspace_name: Option<&str>,
) -> Result<(PathBuf, String), String> {
    let root = resolve_project_root(project_root)?;
    let slug = normalize_review_workspace_slug(workspace_slug, step_name, workspace_name)?;
    Ok((root, slug))
}

#[tauri::command]
pub async fn read_review_record(
    project_root: String,
    workspace_slug: Option<String>,
    workspace_id: Option<String>,
    workspace_name: Option<String>,
    step_name: Option<String>,
    head_commit: Option<String>,
    candidate_id: Option<String>,
) -> Result<ReviewRecordDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (root, slug) = resolve_root_and_slug(
            &project_root, workspace_slug.as_deref(), step_name.as_deref(), workspace_name.as_deref(),
        )?;
        read_review_record_at(
            &root, &slug, workspace_id.as_deref(), workspace_name.as_deref(),
            step_name.as_deref(), head_commit.as_deref(), candidate_id.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("读取审阅记录失败: {e}"))?
}

#[tauri::command]
pub async fn record_review_version(
    project_root: String,
    workspace_slug: Option<String>,
    workspace_id: Option<String>,
    workspace_name: Option<String>,
    step_name: Option<String>,
    head_commit: Option<String>,
    candidate_id: Option<String>,
    run_id: Option<String>,
) -> Result<ReviewRecordDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (root, slug) = resolve_root_and_slug(
            &project_root, workspace_slug.as_deref(), step_name.as_deref(), workspace_name.as_deref(),
        )?;
        record_review_version_at(
            &root, &slug, workspace_id.as_deref(), workspace_name.as_deref(),
            step_name.as_deref(), head_commit.as_deref(), candidate_id.as_deref(), run_id.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("登记审阅候选版本失败: {e}"))?
}

#[tauri::command]
pub async fn upsert_review_annotation(
    project_root: String,
    workspace_slug: Option<String>,
    workspace_id: Option<String>,
    workspace_name: Option<String>,
    step_name: Option<String>,
    worktree_path: Option<String>,
    head_commit: Option<String>,
    candidate_id: Option<String>,
    run_id: Option<String>,
    annotation: ReviewAnnotationInputDto,
) -> Result<ReviewRecordDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (root, slug) = resolve_root_and_slug(
            &project_root, workspace_slug.as_deref(), step_name.as_deref(), workspace_name.as_deref(),
        )?;
        upsert_review_annotation_at(
            &root, &slug, workspace_id.as_deref(), workspace_name.as_deref(),
            step_name.as_deref(), worktree_path.as_deref(), head_commit.as_deref(),
            candidate_id.as_deref(), run_id.as_deref(), annotation,
        )
    })
    .await
    .map_err(|e| format!("保存审阅批注失败: {e}"))?
}

#[tauri::command]
pub async fn update_review_annotations_batch(
    project_root: String,
    workspace_slug: Option<String>,
    step_name: Option<String>,
    workspace_name: Option<String>,
    patches: Vec<ReviewAnnotationPatchDto>,
) -> Result<ReviewRecordDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (root, slug) = resolve_root_and_slug(
            &project_root, workspace_slug.as_deref(), step_name.as_deref(), workspace_name.as_deref(),
        )?;
        update_review_annotations_batch_at(&root, &slug, patches)
    })
    .await
    .map_err(|e| format!("批量更新审阅批注失败: {e}"))?
}

#[tauri::command]
pub async fn delete_review_annotation(
    project_root: String,
    workspace_slug: Option<String>,
    step_name: Option<String>,
    workspace_name: Option<String>,
    annotation_id: String,
) -> Result<ReviewRecordDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (root, slug) = resolve_root_and_slug(
            &project_root, workspace_slug.as_deref(), step_name.as_deref(), workspace_name.as_deref(),
        )?;
        delete_review_annotation_at(&root, &slug, &annotation_id)
    })
    .await
    .map_err(|e| format!("删除审阅批注失败: {e}"))?
}

#[tauri::command]
pub async fn mark_review_annotations_sent(
    project_root: String,
    workspace_slug: Option<String>,
    step_name: Option<String>,
    workspace_name: Option<String>,
    input: MarkReviewAnnotationsSentInputDto,
) -> Result<ReviewRecordDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (root, slug) = resolve_root_and_slug(
            &project_root, workspace_slug.as_deref(), step_name.as_deref(), workspace_name.as_deref(),
        )?;
        mark_review_annotations_sent_at(&root, &slug, input)
    })
    .await
    .map_err(|e| format!("记录审阅批注发送状态失败: {e}"))?
}

#[tauri::command]
pub async fn save_review_send_draft(
    project_root: String,
    workspace_slug: Option<String>,
    step_name: Option<String>,
    workspace_name: Option<String>,
    target_slot: String,
    draft: String,
) -> Result<ReviewRecordDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (root, slug) = resolve_root_and_slug(
            &project_root, workspace_slug.as_deref(), step_name.as_deref(), workspace_name.as_deref(),
        )?;
        save_review_send_draft_at(&root, &slug, &target_slot, &draft)
    })
    .await
    .map_err(|e| format!("保存发回附言草稿失败: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

    fn temp_project_dir(tag: &str) -> PathBuf {
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "mesa-t12-review-records-{tag}-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join(".ccode")).expect("创建临时项目目录失败");
        dir
    }

    #[test]
    fn review_workspace_slug_matches_shared_fixture() {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Case {
            step_name: String,
            workspace_name: String,
            slug: String,
        }
        let cases: Vec<Case> = serde_json::from_str(include_str!(
            "../../tests/fixtures/review-workspace-slugs.json"
        ))
        .unwrap();
        assert!(!cases.is_empty());
        for c in cases {
            let actual = crate::projects::draft_step_slug(&c.step_name, &c.workspace_name);
            assert_eq!(actual, c.slug, "step={} ws={}", c.step_name, c.workspace_name);
        }
    }

    fn sample_input(
        id: Option<&str>,
        file_path: &str,
        file_version: &str,
        quote: &str,
        line: Option<u32>,
        comment: &str,
        source: &str,
    ) -> ReviewAnnotationInputDto {
        ReviewAnnotationInputDto {
            id: id.map(str::to_string),
            file_path: file_path.into(),
            file_version: file_version.into(),
            anchor: ReviewAnnotationAnchorDto {
                quote: quote.into(),
                prefix: String::new(),
                suffix: String::new(),
                line,
                end_line: line,
                mark_path: None,
            },
            comment: comment.into(),
            source: source.into(),
            status: None,
        }
    }

    #[test]
    fn read_only_when_empty_and_stores_in_project_root_never_worktree() {
        let proj = temp_project_dir("proj-root");
        let wt = temp_project_dir("worktree");
        fs::create_dir_all(wt.join("manuscript")).unwrap();
        fs::write(wt.join("manuscript/draft.md"), "# 综述初稿\n\n核心只写镁负极与界面。\n").unwrap();

        let head = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let initial = read_review_record_at(
            &proj, "draft", Some("ws-draft"), Some("draft"), Some("综述初稿"), Some(head), Some("cand-v1"),
        ).unwrap();
        assert_eq!(initial.current_version, 1);
        assert!(initial.annotations.is_empty());
        assert!(!proj.join(".ccode/local/review-records/draft.json").exists());

        let mut inp = sample_input(
            Some("ann-1"), "manuscript/draft.md", "", "核心只写镁负极与界面", Some(3), "改成只在背景提一句", "selection",
        );
        inp.anchor.prefix = "# 综述初稿\n\n".into();
        inp.anchor.suffix = "。\n".into();
        let after = upsert_review_annotation_at(
            &proj, "draft", Some("ws-draft"), Some("draft"), Some("综述初稿"),
            Some(wt.to_str().unwrap()), Some(head), Some("cand-v1"), Some("run-1"), inp,
        ).unwrap();

        assert!(proj.join(".ccode/local/review-records/draft.json").is_file());
        assert!(!wt.join(".ccode/local/review-records").exists());
        assert_eq!(after.annotations.len(), 1);
        assert_eq!(after.annotations[0].status, "pending");
        assert_eq!(after.annotations[0].source, "selection");
        assert_eq!(after.annotations[0].file_version.len(), 64);

        let _ = fs::remove_dir_all(&proj);
        let _ = fs::remove_dir_all(&wt);
    }

    #[test]
    fn version_number_stays_stable_on_reopen_and_increments_on_new_candidate() {
        let proj = temp_project_dir("versions");
        let h1 = "1111111111111111111111111111111111111111";
        let h2 = "2222222222222222222222222222222222222222";
        // 初次先只有 HEAD，随后首次核验绑定 cand-1：仍属于 v1，不虚增到 v2
        let r1 = record_review_version_at(
            &proj, "lit-search", Some("ws-1"), Some("lit-search"), Some("文献检索"), Some(h1), None, Some("run-1"),
        ).unwrap();
        assert_eq!(r1.current_version, 1);

        let r1_bound = record_review_version_at(
            &proj, "lit-search", Some("ws-1"), Some("lit-search"), Some("文献检索"), Some(h1), Some("cand-1"), Some("run-1"),
        ).unwrap();
        assert_eq!(r1_bound.current_version, 1);
        assert_eq!(r1_bound.versions.len(), 1);

        // 关闭重开同一候选：仍是 v1
        let reopened = read_review_record_at(
            &proj, "lit-search", Some("ws-1"), Some("lit-search"), Some("文献检索"), Some(h1), Some("cand-1"),
        ).unwrap();
        assert_eq!(reopened.current_version, 1);

        // 非 Git 产物改动重核产生 cand-2（即使 HEAD 未变）：推进到 v2
        let r2 = record_review_version_at(
            &proj, "lit-search", Some("ws-1"), Some("lit-search"), Some("文献检索"), Some(h1), Some("cand-2"), Some("run-1"),
        ).unwrap();
        assert_eq!(r2.current_version, 2);
        assert_eq!(r2.versions.len(), 2);

        // 工作树新提交产生 sha-2 + cand-3：推进到 v3
        let r3 = record_review_version_at(
            &proj, "lit-search", Some("ws-1"), Some("lit-search"), Some("文献检索"), Some(h2), Some("cand-3"), Some("run-2"),
        ).unwrap();
        assert_eq!(r3.current_version, 3);

        let _ = fs::remove_dir_all(&proj);
    }

    #[test]
    fn mark_sent_records_target_and_round_while_preserving_old_annotations_and_draft_isolation() {
        let proj = temp_project_dir("send-records");
        for (idx, src) in [(1u32, "selection"), (2, "check"), (3, "aside")] {
            upsert_review_annotation_at(
                &proj, "draft", Some("ws-draft"), Some("draft"), Some("综述初稿"),
                None, Some("aaaa"), Some("cand-1"), None,
                sample_input(
                    Some(&format!("a-{idx}")), "manuscript/draft.md", "fhash-1",
                    &format!("片段 {idx}"), Some(idx * 10), &format!("第 {idx} 条意见"), src,
                ),
            ).unwrap();
        }

        // 两个目标的草稿各自保存，互不覆盖
        save_review_send_draft_at(&proj, "draft", "original", "给原会话的附言").unwrap();
        let with_drafts = save_review_send_draft_at(&proj, "draft", "fresh", "给新会话的附言").unwrap();
        assert_eq!(with_drafts.send_drafts.get("original").map(String::as_str), Some("给原会话的附言"));
        assert_eq!(with_drafts.send_drafts.get("fresh").map(String::as_str), Some("给新会话的附言"));

        let mk_sent = |target_kind: &str, target_key: &str, send_key: &str, label: &str, agent: &str, sid: Option<&str>| {
            MarkReviewAnnotationsSentInputDto {
                annotation_ids: vec!["a-1".into(), "a-2".into(), "a-3".into()],
                target_kind: target_kind.into(),
                target_key: target_key.into(),
                send_key: send_key.into(),
                session_label: label.into(),
                agent_id: Some(agent.into()),
                session_id: sid.map(str::to_string),
                round: 1,
                candidate_id: Some("cand-1".into()),
            }
        };

        // 发回原会话：3 条全标为 sent，记录目标与轮次，旧批注全部保留
        let sent_orig = mark_review_annotations_sent_at(
            &proj, "draft",
            mk_sent("original", "original", "cand-1::batchhash::original", "原执行会话（Codex）", "codex", Some("sess-orig")),
        ).unwrap();
        assert_eq!(sent_orig.annotations.len(), 3);
        assert!(sent_orig.annotations.iter().all(|a| a.status == "sent"));
        assert!(sent_orig.annotations.iter().all(|a| a.send_records.len() == 1 && a.send_records[0].target_kind == "original"));

        // 同一 send_key 重复调用幂等，不重复追加 send_records
        let dup = mark_review_annotations_sent_at(
            &proj, "draft",
            mk_sent("original", "original", "cand-1::batchhash::original", "原执行会话（Codex）", "codex", Some("sess-orig")),
        ).unwrap();
        assert_eq!(dup.annotations[0].send_records.len(), 1);
        assert_eq!(dup.dispatched_send_keys.len(), 1);

        // 改发新会话：追加第二条 send_record，两条发送轨迹均保留
        let sent_fresh = mark_review_annotations_sent_at(
            &proj, "draft",
            mk_sent("fresh", "fresh:claude:p1:claude-sonnet-4-5", "cand-1::batchhash::fresh:claude:p1:claude-sonnet-4-5", "新开会话（Claude Code）", "claude", None),
        ).unwrap();
        assert_eq!(sent_fresh.annotations[0].send_records.len(), 2);
        assert_eq!(sent_fresh.annotations[0].send_records[1].target_kind, "fresh");

        let _ = fs::remove_dir_all(&proj);
    }

    #[test]
    fn rejects_traversal_file_paths_and_sanitizes_malicious_slugs() {
        let proj = temp_project_dir("security");
        let slug = normalize_review_workspace_slug(Some("../../evil"), None, None).unwrap();
        assert!(!slug.contains("..") && !slug.contains('/') && !slug.contains('\\'));

        let err = upsert_review_annotation_at(
            &proj, &slug, None, None, None, None, None, None, None,
            sample_input(None, "../secret.md", "abc", "", None, "非法路径", "selection"),
        ).unwrap_err();
        assert!(err.contains("越界"), "{err}");

        let _ = fs::remove_dir_all(&proj);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_along_review_records_dir() {
        let proj = temp_project_dir("symlink-proj");
        let outside = temp_project_dir("symlink-outside");
        fs::create_dir_all(proj.join(".ccode/local")).unwrap();
        std::os::unix::fs::symlink(&outside, proj.join(".ccode/local/review-records")).unwrap();

        let err = read_review_record_at(&proj, "draft", None, None, None, None, None).unwrap_err();
        assert!(err.contains("符号链接"), "{err}");

        let _ = fs::remove_dir_all(&proj);
        let _ = fs::remove_dir_all(&outside);
    }
}
