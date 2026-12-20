//! 步骤任务书草稿（`.ccode/drafts/<工作区名>.md`）读写、改动历史快照与撤销、模型提议逐条采用与工作区执行版只读查看（T08b）。
//!
//! 目录约定（除草稿正文外，其余本地状态一律落 `.ccode/local/`，天然处于 git 豁免目录内）：
//! - 草稿正文：`.ccode/drafts/<slug>.md`
//! - 模型提议（模型写、Mesa 只读不改）：`.ccode/local/task-proposals/<slug>.json`
//! - 提议采用状态（仅 Mesa 写）：`.ccode/local/task-proposals/<slug>.state.json`
//! - 改动历史快照（仅 Mesa 写，每步最多保留最近 50 份）：
//!   - `.ccode/local/task-history/<slug>/index.json`
//!   - `.ccode/local/task-history/<slug>/snapshots/<6位序号>.md`

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Component, Path};

pub(crate) const MAX_HISTORY_SNAPSHOTS: usize = 50;
const WORKSPACE_TASK_MD_READ_CAP: u64 = 256 * 1024;
const ALLOWED_WRITE_SOURCES: &[&str] = &["seed", "manual", "override"];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskDraftDto {
    /// 相对项目根路径（正斜杠）
    pub rel_path: String,
    /// 草稿全文；不存在为 null
    pub text: Option<String>,
    /// 完整 UTF-8 内容的 SHA-256；文件不存在为 null，保存必须带回同一版本
    pub revision: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskDraftHistoryEntryDto {
    pub id: String,
    pub seq: u64,
    pub created_at: String,
    /// `seed` / `manual` / `override` / `adopt` / `withdraw` / `undo` / `external` / `review`
    pub source: String,
    pub revision: Option<String>,
    #[serde(default)]
    pub proposal_id: Option<String>,
    #[serde(default)]
    pub proposal_reason: Option<String>,
    #[serde(default)]
    pub restored_from_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub suggestion_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskDraftHistoryDto {
    /// 按序号倒序排列（最新一条在 `entries[0]`）
    pub entries: Vec<TaskDraftHistoryEntryDto>,
    pub can_undo: bool,
    pub current_revision: Option<String>,
    /// 最近一次变化前的上一份快照正文（供前端轻微高亮最近一次变化行）
    pub previous_text: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskProposalDto {
    pub id: String,
    pub section: String,
    /// `add` / `replace` / `remove`
    pub op: String,
    pub before: Option<String>,
    pub after: Option<String>,
    pub reason: String,
    pub created_at: String,
    /// `pending` / `adopted` / `ignored` / `withdrawn`
    pub status: String,
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveTaskProposalResultDto {
    pub draft: TaskDraftDto,
    pub proposals: Vec<TaskProposalDto>,
    pub history: TaskDraftHistoryDto,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoTaskDraftResultDto {
    pub draft: TaskDraftDto,
    pub history: TaskDraftHistoryDto,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskHistoryIndex {
    pub(crate) next_seq: u64,
    pub(crate) entries: Vec<TaskDraftHistoryEntryDto>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProposalStateRecord {
    status: String,
    updated_at: String,
    #[serde(default)]
    removed_offset: Option<usize>,
}

#[derive(Debug, Clone)]
struct ValidatedProposal {
    id: String,
    section: String,
    op: String,
    before: Option<String>,
    after: Option<String>,
    reason: String,
    created_at: String,
}

pub(crate) fn draft_revision(text: Option<&str>) -> Option<String> {
    text.map(|t| format!("{:x}", Sha256::digest(t.as_bytes())))
}

pub(crate) fn ensure_no_symlink_along(root: &Path, relative: &str) -> Result<(), String> {
    let mut path = root.to_path_buf();
    for part in Path::new(relative).components() {
        if matches!(part, Component::ParentDir) {
            return Err("任务书内部路径越界，拒绝读写".into());
        }
        path.push(part);
        if fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err("任务书路径经过符号链接，拒绝读写".into());
        }
    }
    Ok(())
}

pub(crate) fn resolve_step_paths(root: &Path, step_name: &str) -> Result<(String, String), String> {
    let cfg = crate::projects::read_config_at(root).config;
    let step = cfg
        .steps
        .iter()
        .find(|s| s.name == step_name)
        .ok_or_else(|| format!("步骤不存在: {step_name}"))?;
    let slug = crate::projects::draft_step_slug(&step.name, &step.workspace_name);
    let rel = crate::projects::draft_rel_path(&step.name, &step.workspace_name);
    Ok((slug, rel))
}

fn history_dir_rel(slug: &str) -> String { format!(".ccode/local/task-history/{slug}") }
fn history_index_rel(slug: &str) -> String { format!(".ccode/local/task-history/{slug}/index.json") }
fn history_snapshots_rel(slug: &str) -> String { format!(".ccode/local/task-history/{slug}/snapshots") }
fn proposals_file_rel(slug: &str) -> String { format!(".ccode/local/task-proposals/{slug}.json") }
fn proposals_state_rel(slug: &str) -> String { format!(".ccode/local/task-proposals/{slug}.state.json") }

fn is_safe_snapshot_id(id: &str) -> bool {
    !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub(crate) fn read_history_index(root: &Path, slug: &str) -> TaskHistoryIndex {
    let Ok(bytes) = fs::read(root.join(history_index_rel(slug))) else {
        return TaskHistoryIndex { next_seq: 1, entries: Vec::new() };
    };
    let mut parsed: TaskHistoryIndex = serde_json::from_slice(&bytes).unwrap_or_default();
    let max_seen = parsed.entries.iter().map(|e| e.seq).max().unwrap_or(0);
    if parsed.next_seq <= max_seen { parsed.next_seq = max_seen + 1; }
    if parsed.next_seq == 0 { parsed.next_seq = 1; }
    parsed
}

fn write_history_index(root: &Path, slug: &str, index: &TaskHistoryIndex) -> Result<(), String> {
    let rel = history_index_rel(slug);
    ensure_no_symlink_along(root, &rel)?;
    let path = root.join(&rel);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建任务书历史目录失败: {e}"))?;
    }
    let body = serde_json::to_string_pretty(index).map_err(|e| e.to_string())?;
    crate::profiles::atomic_write(&path, &body)
}

pub(crate) fn read_snapshot_text(root: &Path, slug: &str, id: &str) -> Result<String, String> {
    if !is_safe_snapshot_id(id) {
        return Err("历史快照编号无效".into());
    }
    let rel = format!("{}/{id}.md", history_snapshots_rel(slug));
    ensure_no_symlink_along(root, &rel)?;
    fs::read_to_string(root.join(&rel)).map_err(|e| format!("读取历史快照 {id} 失败: {e}"))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn append_snapshot_with_meta_in_lock(
    root: &Path,
    slug: &str,
    index: &mut TaskHistoryIndex,
    content: &str,
    source: &str,
    proposal_id: Option<String>,
    proposal_reason: Option<String>,
    restored_from_seq: Option<u64>,
    review_id: Option<String>,
    suggestion_ids: Vec<String>,
) -> Result<(), String> {
    if index.next_seq == 0 { index.next_seq = 1; }
    let seq = index.next_seq;
    index.next_seq = seq + 1;
    let id = format!("{seq:06}");
    let snaps_rel = history_snapshots_rel(slug);
    ensure_no_symlink_along(root, &snaps_rel)?;
    let snaps_dir = root.join(&snaps_rel);
    fs::create_dir_all(&snaps_dir).map_err(|e| format!("创建历史快照目录失败: {e}"))?;
    let snap_rel = format!("{snaps_rel}/{id}.md");
    ensure_no_symlink_along(root, &snap_rel)?;
    crate::profiles::atomic_write(&root.join(&snap_rel), content)?;

    index.entries.push(TaskDraftHistoryEntryDto {
        id, seq, created_at: crate::sessions::now_iso(), source: source.to_string(),
        revision: draft_revision(Some(content)), proposal_id, proposal_reason, restored_from_seq,
        review_id, suggestion_ids,
    });

    if index.entries.len() > MAX_HISTORY_SNAPSHOTS {
        let overflow = index.entries.len() - MAX_HISTORY_SNAPSHOTS;
        let step_history_dir = root.join(history_dir_rel(slug));
        for old in index.entries.drain(0..overflow) {
            if is_safe_snapshot_id(&old.id) {
                let candidate = snaps_dir.join(format!("{}.md", old.id));
                if crate::paths::path_within_path(&candidate, &step_history_dir) {
                    let _ = fs::remove_file(&candidate);
                }
            }
        }
    }
    write_history_index(root, slug, index)
}

#[allow(clippy::too_many_arguments)]
fn append_snapshot_in_lock(
    root: &Path,
    slug: &str,
    index: &mut TaskHistoryIndex,
    content: &str,
    source: &str,
    proposal_id: Option<String>,
    proposal_reason: Option<String>,
    restored_from_seq: Option<u64>,
) -> Result<(), String> {
    append_snapshot_with_meta_in_lock(
        root, slug, index, content, source, proposal_id, proposal_reason, restored_from_seq, None, Vec::new(),
    )
}

/// 在写入新版本前确保磁盘上已有的旧版本已在历史中留底（兼容历史目录建立前的既有草稿与外部直接改写）。
pub(crate) fn ensure_disk_baseline_in_lock(
    root: &Path,
    slug: &str,
    index: &mut TaskHistoryIndex,
    current_disk_text: Option<&str>,
) -> Result<(), String> {
    let Some(cur_text) = current_disk_text else {
        return Ok(());
    };
    let cur_rev = draft_revision(Some(cur_text));
    if index.entries.is_empty() {
        append_snapshot_in_lock(root, slug, index, cur_text, "seed", None, None, None)?;
    } else if index.entries.last().and_then(|e| e.revision.as_deref()) != cur_rev.as_deref() {
        append_snapshot_in_lock(root, slug, index, cur_text, "external", None, None, None)?;
    }
    Ok(())
}

/// 供 `projects::append_step_draft_at` 在同一把 `project_config_lock` 内补记任务书历史快照。
pub(crate) fn record_external_step_draft_append_in_lock(
    root: &Path,
    step_name: &str,
    workspace_name: &str,
    previous_text: Option<&str>,
    next_text: &str,
) -> Result<(), String> {
    let slug = crate::projects::draft_step_slug(step_name, workspace_name);
    let mut index = read_history_index(root, &slug);
    ensure_disk_baseline_in_lock(root, &slug, &mut index, previous_text)?;
    let next_rev = draft_revision(Some(next_text));
    if index.entries.last().and_then(|e| e.revision.as_deref()) != next_rev.as_deref() {
        append_snapshot_in_lock(root, &slug, &mut index, next_text, "manual", None, None, None)?;
    }
    Ok(())
}

fn compute_can_undo(entries: &[TaskDraftHistoryEntryDto]) -> bool {
    let Some(latest) = entries.last() else {
        return false;
    };
    let anchor = latest.restored_from_seq.unwrap_or(latest.seq);
    entries.iter().any(|e| e.seq < anchor)
}

pub(crate) fn build_history_dto(
    root: &Path,
    slug: &str,
    index: &TaskHistoryIndex,
    current_revision: Option<String>,
) -> TaskDraftHistoryDto {
    let proposal_reasons: BTreeMap<String, String> = parse_proposals_at(root, slug)
        .unwrap_or_default()
        .into_iter()
        .map(|p| (p.id, p.reason))
        .collect();

    let previous_text = if index.entries.len() >= 2 {
        let prev = &index.entries[index.entries.len() - 2];
        read_snapshot_text(root, slug, &prev.id).ok()
    } else {
        None
    };

    let can_undo = compute_can_undo(&index.entries);
    let entries = index.entries.iter().rev().map(|entry| {
        let mut row = entry.clone();
        if row.proposal_reason.is_none() {
            if let Some(pid) = row.proposal_id.as_ref() {
                row.proposal_reason = proposal_reasons.get(pid).cloned();
            }
        }
        row
    }).collect();
    TaskDraftHistoryDto { entries, can_undo, current_revision, previous_text }
}

pub(crate) fn read_task_draft_at(root: &Path, step_name: &str) -> Result<TaskDraftDto, String> {
    let (_slug, rel) = resolve_step_paths(root, step_name)?;
    let text = fs::read_to_string(root.join(&rel)).ok();
    let revision = draft_revision(text.as_deref());
    Ok(TaskDraftDto { rel_path: rel, text, revision })
}

/// 读步骤任务书草稿（list 口径无门槛：非项目/无草稿返回 text=null）
#[tauri::command]
pub async fn read_task_draft(project_root: String, step_name: String) -> Result<TaskDraftDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = crate::paths::canonicalize_plain(Path::new(&crate::sessions::expand_tilde(&project_root)))
            .map_err(|e| format!("项目目录无效: {e}"))?;
        read_task_draft_at(&root, &step_name)
    }).await.map_err(|e| format!("读取任务书草稿失败: {e}"))?
}

pub(crate) fn write_task_draft_with_source_at(
    root: &Path,
    step_name: &str,
    content: &str,
    expected_revision: Option<&str>,
    source: Option<&str>,
) -> Result<TaskDraftDto, String> {
    let clean_source = source.map(str::trim).filter(|s| !s.is_empty()).unwrap_or("manual");
    if !ALLOWED_WRITE_SOURCES.contains(&clean_source) {
        return Err(format!("不支持的任务书写入来源: {clean_source}"));
    }
    let (slug, rel) = resolve_step_paths(root, step_name)?;
    ensure_no_symlink_along(root, &rel)?;
    let path = root.join(&rel);
    let current = fs::read_to_string(&path).ok();
    let current_rev = draft_revision(current.as_deref());
    if current_rev.as_deref() != expected_revision {
        return Err(
            "任务书已被 Agent 或其他程序修改，未覆盖磁盘内容。请先保留本次编辑，再重新打开对比。"
                .into(),
        );
    }

    let mut index = read_history_index(root, &slug);
    ensure_disk_baseline_in_lock(root, &slug, &mut index, current.as_deref())?;

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建草稿目录失败: {e}"))?;
    }
    crate::profiles::atomic_write(&path, content)?;

    let next_rev = draft_revision(Some(content));
    if index.entries.last().and_then(|e| e.revision.as_deref()) != next_rev.as_deref() {
        append_snapshot_in_lock(root, &slug, &mut index, content, clean_source, None, None, None)?;
    }
    Ok(TaskDraftDto { rel_path: rel, text: Some(content.to_string()), revision: next_rev })
}

#[cfg(test)]
pub(crate) fn write_task_draft_at(root: &Path, step_name: &str, content: &str, expected_revision: Option<&str>) -> Result<TaskDraftDto, String> {
    write_task_draft_with_source_at(root, step_name, content, expected_revision, None)
}

/// 整份覆盖写任务书草稿（路径单一出处 draft_rel_path，atomic_write，父目录缺失自动建，同锁记快照）。
#[tauri::command]
pub async fn write_task_draft(
    project_root: String, step_name: String, content: String,
    expected_revision: Option<String>, source: Option<String>,
) -> Result<TaskDraftDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = crate::projects::ensure_task_project_root(Path::new(&crate::sessions::expand_tilde(&project_root)))?;
        let _guard = crate::projects::project_config_lock(&root)?;
        write_task_draft_with_source_at(&root, &step_name, &content, expected_revision.as_deref(), source.as_deref())
    }).await.map_err(|e| format!("写入任务书草稿失败: {e}"))?
}

pub(crate) fn task_draft_history_at(root: &Path, step_name: &str) -> Result<TaskDraftHistoryDto, String> {
    let (slug, rel) = resolve_step_paths(root, step_name)?;
    let cur_text = fs::read_to_string(root.join(&rel)).ok();
    let cur_rev = draft_revision(cur_text.as_deref());
    let mut index = read_history_index(root, &slug);
    if let Some(ref text) = cur_text {
        if index.entries.last().and_then(|e| e.revision.as_deref()) != cur_rev.as_deref() {
            let src = if index.entries.is_empty() { "seed" } else { "external" };
            append_snapshot_in_lock(root, &slug, &mut index, text, src, None, None, None)?;
        }
    }
    Ok(build_history_dto(root, &slug, &index, cur_rev))
}

/// 读取步骤任务书改动历史，并在磁盘版本偏离历史末尾时自动补记 `external` 快照。
#[tauri::command]
pub async fn task_draft_history(project_root: String, step_name: String) -> Result<TaskDraftHistoryDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = crate::projects::ensure_task_project_root(Path::new(&crate::sessions::expand_tilde(&project_root)))?;
        let _guard = crate::projects::project_config_lock(&root)?;
        task_draft_history_at(&root, &step_name)
    }).await.map_err(|e| format!("读取任务书改动历史失败: {e}"))?
}

fn read_proposal_states(root: &Path, slug: &str) -> BTreeMap<String, ProposalStateRecord> {
    let path = root.join(proposals_state_rel(slug));
    let Ok(bytes) = fs::read(&path) else {
        return BTreeMap::new();
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn write_proposal_states(
    root: &Path,
    slug: &str,
    states: &BTreeMap<String, ProposalStateRecord>,
) -> Result<(), String> {
    let rel = proposals_state_rel(slug);
    ensure_no_symlink_along(root, &rel)?;
    let path = root.join(&rel);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建提议状态目录失败: {e}"))?;
    }
    let body = serde_json::to_string_pretty(states).map_err(|e| e.to_string())?;
    crate::profiles::atomic_write(&path, &body)
}

pub(crate) fn undo_task_draft_at(
    root: &Path,
    step_name: &str,
    expected_revision: Option<&str>,
) -> Result<UndoTaskDraftResultDto, String> {
    let (slug, rel) = resolve_step_paths(root, step_name)?;
    ensure_no_symlink_along(root, &rel)?;
    let draft_path = root.join(&rel);
    let current = fs::read_to_string(&draft_path).ok();
    let current_rev = draft_revision(current.as_deref());
    if current_rev.as_deref() != expected_revision {
        return Err(
            "任务书已被 Agent 或其他程序修改，未覆盖磁盘内容。请先刷新后再撤销。".into(),
        );
    }

    let mut index = read_history_index(root, &slug);
    if let Some(ref cur_text) = current {
        if index.entries.last().and_then(|e| e.revision.as_deref()) != current_rev.as_deref() {
            let source = if index.entries.is_empty() {
                "seed"
            } else {
                "external"
            };
            append_snapshot_in_lock(root, &slug, &mut index, cur_text, source, None, None, None)?;
        }
    }

    let latest = index
        .entries
        .last()
        .cloned()
        .ok_or_else(|| "当前没有可撤销的历史快照".to_string())?;
    let anchor_seq = latest.restored_from_seq.unwrap_or(latest.seq);
    let undone_entry = index.entries.iter().find(|e| e.seq == anchor_seq).cloned();
    let target = index
        .entries
        .iter()
        .rev()
        .find(|e| e.seq < anchor_seq)
        .cloned()
        .ok_or_else(|| "已回到最早一份快照，没有可继续撤销的历史版本".to_string())?;

    let restored_text = read_snapshot_text(root, &slug, &target.id)?;
    if let Some(parent) = draft_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建草稿目录失败: {e}"))?;
    }
    crate::profiles::atomic_write(&draft_path, &restored_text)?;

    // 若本次撤销越过了某条提议的采用或撤回记录，同步修正旁边 `.state.json` 状态，不改模型写的 `.json`；
    // 若撤销的是独立会审写回（`review`），同步回退会审记录中的已采纳标记。
    if let Some(ref entry) = undone_entry {
        if let Some(ref pid) = entry.proposal_id {
            if entry.source == "adopt" || entry.source == "withdraw" {
                let mut states = read_proposal_states(root, &slug);
                let next_status = if entry.source == "adopt" {
                    "pending"
                } else {
                    "adopted"
                };
                states.insert(
                    pid.clone(),
                    ProposalStateRecord {
                        status: next_status.to_string(),
                        updated_at: crate::sessions::now_iso(),
                        removed_offset: states.get(pid).and_then(|s| s.removed_offset),
                    },
                );
                write_proposal_states(root, &slug, &states)?;
            }
        }
        if entry.source == "review" {
            if let Some(ref rev_id) = entry.review_id {
                crate::review_writeback::revert_adopted_review_suggestions_in_lock(
                    root,
                    rev_id,
                    &entry.suggestion_ids,
                );
            }
        }
    }

    let next_anchor = target.restored_from_seq.unwrap_or(target.seq);
    append_snapshot_with_meta_in_lock(
        root, &slug, &mut index, &restored_text, "undo",
        undone_entry.as_ref().and_then(|e| e.proposal_id.clone()),
        undone_entry.as_ref().and_then(|e| e.proposal_reason.clone()),
        Some(next_anchor),
        undone_entry.as_ref().and_then(|e| e.review_id.clone()),
        undone_entry.as_ref().map(|e| e.suggestion_ids.clone()).unwrap_or_default(),
    )?;
    let next_rev = draft_revision(Some(&restored_text));
    let history = build_history_dto(root, &slug, &index, next_rev.clone());
    Ok(UndoTaskDraftResultDto {
        draft: TaskDraftDto { rel_path: rel, text: Some(restored_text), revision: next_rev },
        history,
    })
}

/// 回到上一份任务书快照（携带当前 revision 走 CAS，撤销自身亦记一条 `undo` 历史，支持连续撤销）。
#[tauri::command]
pub async fn undo_task_draft(
    project_root: String, step_name: String, expected_revision: Option<String>,
) -> Result<UndoTaskDraftResultDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = crate::projects::ensure_task_project_root(Path::new(&crate::sessions::expand_tilde(&project_root)))?;
        let _guard = crate::projects::project_config_lock(&root)?;
        undo_task_draft_at(&root, &step_name, expected_revision.as_deref())
    }).await.map_err(|e| format!("撤销任务书改动失败: {e}"))?
}

fn require_non_empty_string_field(
    obj: &serde_json::Map<String, Value>,
    field: &str,
    idx_1: usize,
    id_hint: Option<&str>,
) -> Result<String, String> {
    let label = match id_hint {
        Some(id) => format!("第 {idx_1} 条提议（id={id}）"),
        None => format!("第 {idx_1} 条提议"),
    };
    match obj.get(field) {
        Some(Value::String(s)) if !s.trim().is_empty() => Ok(s.clone()),
        Some(Value::String(_)) => Err(format!("{label} 的字段 `{field}` 不能为空字符串")),
        Some(_) => Err(format!("{label} 的字段 `{field}` 类型错误（必须是字符串）")),
        None => Err(format!("{label} 缺少必填字段 `{field}`")),
    }
}

fn optional_string_field(
    obj: &serde_json::Map<String, Value>,
    field: &str,
    idx_1: usize,
    id_hint: Option<&str>,
) -> Result<Option<String>, String> {
    let label = match id_hint {
        Some(id) => format!("第 {idx_1} 条提议（id={id}）"),
        None => format!("第 {idx_1} 条提议"),
    };
    match obj.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(format!(
            "{label} 的字段 `{field}` 类型错误（必须是字符串或省略）"
        )),
    }
}

pub(crate) fn normalize_section_heading_title(raw: &str) -> String {
    let trimmed = raw.trim();
    trimmed
        .strip_prefix("##")
        .map(str::trim)
        .unwrap_or(trimmed)
        .to_string()
}

/// 校验单条任务书修改字段（模型提议 `.json` 与独立会审结构化建议共用同一口径）。
pub(crate) fn validate_task_edit_fields(
    obj: &serde_json::Map<String, Value>,
    idx_1: usize,
    id_hint: Option<&str>,
) -> Result<(String, String, Option<String>, Option<String>, String), String> {
    let label = match id_hint {
        Some(id) => format!("第 {idx_1} 条提议（id={id}）"),
        None => format!("第 {idx_1} 条提议"),
    };
    let raw_section = require_non_empty_string_field(obj, "section", idx_1, id_hint)?;
    let section = normalize_section_heading_title(&raw_section);
    if section.is_empty() {
        return Err(format!("{label} 的字段 `section` 缺少有效的二级标题名"));
    }
    let op = require_non_empty_string_field(obj, "op", idx_1, id_hint)?
        .trim()
        .to_string();
    let before = optional_string_field(obj, "before", idx_1, id_hint)?;
    let after = optional_string_field(obj, "after", idx_1, id_hint)?;
    let op_label = match id_hint {
        Some(id) => format!("第 {idx_1} 条提议（id={id}，op={op}）"),
        None => format!("第 {idx_1} 条提议（op={op}）"),
    };
    match op.as_str() {
        "add" => {
            if after.as_deref().map(str::trim).unwrap_or("").is_empty() {
                return Err(format!("{op_label} 缺少非空的 `after` 字段"));
            }
        }
        "replace" => {
            if before.as_deref().map(str::trim).unwrap_or("").is_empty() {
                return Err(format!("{op_label} 缺少非空的 `before` 字段"));
            }
            if after.as_deref().map(str::trim).unwrap_or("").is_empty() {
                return Err(format!("{op_label} 缺少非空的 `after` 字段"));
            }
        }
        "remove" => {
            if before.as_deref().map(str::trim).unwrap_or("").is_empty() {
                return Err(format!("{op_label} 缺少非空的 `before` 字段"));
            }
        }
        _ => {
            return Err(format!(
                "{label} 的 `op` 无效（`{op}`，仅支持 add / replace / remove）"
            ));
        }
    }
    let reason = require_non_empty_string_field(obj, "reason", idx_1, id_hint)?;
    Ok((section, op, before, after, reason))
}

fn parse_proposals_at(root: &Path, slug: &str) -> Result<Vec<ValidatedProposal>, String> {
    let rel = proposals_file_rel(slug);
    ensure_no_symlink_along(root, &rel)?;
    let path = root.join(&rel);
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("读取提议文件 {rel} 失败: {e}"))?;
    let root_val: Value = serde_json::from_str(&raw).map_err(|e| {
        format!(
            "提议文件 {rel} JSON 格式错误（第 {} 行第 {} 列）：{e}",
            e.line(),
            e.column()
        )
    })?;
    let arr = root_val
        .as_array()
        .ok_or_else(|| format!("提议文件 {rel} 顶层必须是 JSON 数组"))?;

    let mut seen_ids = HashSet::new();
    let mut out = Vec::with_capacity(arr.len());
    for (i, item) in arr.iter().enumerate() {
        let idx_1 = i + 1;
        let obj = item
            .as_object()
            .ok_or_else(|| format!("第 {idx_1} 条提议格式错误：必须是 JSON 对象"))?;
        let id = require_non_empty_string_field(obj, "id", idx_1, None)?
            .trim()
            .to_string();
        if !seen_ids.insert(id.clone()) {
            return Err(format!("第 {idx_1} 条提议（id={id}）与前面条目的 id 重复"));
        }
        let (section, op, before, after, reason) = validate_task_edit_fields(obj, idx_1, Some(&id))?;
        let created_at = require_non_empty_string_field(obj, "createdAt", idx_1, Some(&id))?;

        out.push(ValidatedProposal {
            id,
            section,
            op,
            before,
            after,
            reason,
            created_at,
        });
    }
    Ok(out)
}

fn assemble_proposal_dtos(
    proposals: Vec<ValidatedProposal>,
    states: &BTreeMap<String, ProposalStateRecord>,
) -> Vec<TaskProposalDto> {
    proposals
        .into_iter()
        .map(|p| {
            let st = states.get(&p.id);
            let status = st
                .map(|s| s.status.as_str())
                .filter(|s| matches!(*s, "pending" | "adopted" | "ignored" | "withdrawn"))
                .unwrap_or("pending")
                .to_string();
            TaskProposalDto {
                id: p.id,
                section: p.section,
                op: p.op,
                before: p.before,
                after: p.after,
                reason: p.reason,
                created_at: p.created_at,
                status,
                updated_at: st.map(|s| s.updated_at.clone()),
            }
        })
        .collect()
}

pub(crate) fn read_task_proposals_at(
    root: &Path,
    step_name: &str,
) -> Result<Vec<TaskProposalDto>, String> {
    let (slug, _rel) = resolve_step_paths(root, step_name)?;
    let proposals = parse_proposals_at(root, &slug)?;
    let states = read_proposal_states(root, &slug);
    Ok(assemble_proposal_dtos(proposals, &states))
}

/// 读取本步骤的模型提议列表（附每条状态，状态独立存于 `.state.json`，绝不改动模型写的 `.json`）。
#[tauri::command]
pub async fn read_task_proposals(
    project_root: String,
    step_name: String,
) -> Result<Vec<TaskProposalDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = crate::paths::canonicalize_plain(Path::new(&crate::sessions::expand_tilde(
            &project_root,
        )))
        .map_err(|e| format!("项目目录无效: {e}"))?;
        read_task_proposals_at(&root, &step_name)
    })
    .await
    .map_err(|e| format!("读取任务书提议失败: {e}"))?
}

pub(crate) fn split_normalized_lines(text: &str) -> Vec<String> {
    let norm = text.replace("\r\n", "\n").replace('\r', "\n");
    let stripped = norm.strip_suffix('\n').unwrap_or(&norm);
    if stripped.is_empty() {
        Vec::new()
    } else {
        stripped.split('\n').map(str::to_string).collect()
    }
}

pub(crate) fn locate_h2_section_bounds(lines: &[String], section_title: &str) -> Option<(usize, usize)> {
    let heading = format!("## {}", section_title.trim());
    let start = lines.iter().position(|line| line.trim() == heading)?;
    let mut end = lines.len();
    for (i, line) in lines.iter().enumerate().skip(start + 1) {
        if line.starts_with("## ") {
            end = i;
            break;
        }
    }
    Some((start, end))
}

pub(crate) fn find_unique_subslice(haystack: &[String], needle: &[String]) -> Result<usize, &'static str> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return Err("not_found");
    }
    let mut hit: Option<usize> = None;
    for idx in 0..=(haystack.len() - needle.len()) {
        if haystack[idx..idx + needle.len()] == needle[..] {
            if hit.is_some() {
                return Err("multiple");
            }
            hit = Some(idx);
        }
    }
    hit.ok_or("not_found")
}

/// 按提议 `op` 修改任务书 Markdown；返回 `(新全文, 若为 remove 则记录段内行偏移供撤回还原)`。
fn apply_proposal_to_markdown(
    markdown: &str,
    proposal: &ValidatedProposal,
) -> Result<(String, Option<usize>), String> {
    let mut lines = split_normalized_lines(markdown);
    if lines.is_empty() {
        return Err("原文已变，无法自动套用（任务书正文为空）".into());
    }

    match proposal.op.as_str() {
        "add" => {
            let after_lines = split_normalized_lines(proposal.after.as_deref().unwrap_or(""));
            if after_lines.is_empty() {
                return Err("提议缺少有效的 after 内容".into());
            }
            if let Some((start, end)) = locate_h2_section_bounds(&lines, &proposal.section) {
                let mut insert_at = end;
                while insert_at > start + 1 && lines[insert_at - 1].trim().is_empty() {
                    insert_at -= 1;
                }
                lines.splice(insert_at..insert_at, after_lines);
            } else {
                // 目标二级标题尚未出现时（如未经过 ensureDiscussSections 的手写草稿），在「## 预期产物」前或文末补建该节
                let mut block = vec![format!("## {}", proposal.section)];
                block.extend(after_lines);
                block.push(String::new());
                if let Some(at) = lines.iter().position(|l| l.trim() == "## 预期产物") {
                    lines.splice(at..at, block);
                } else {
                    if !lines.last().is_some_and(|l| l.trim().is_empty()) {
                        lines.push(String::new());
                    }
                    lines.extend(block);
                }
            }
            Ok((format!("{}\n", lines.join("\n").trim_end_matches('\n')), None))
        }
        "replace" => {
            let (start, end) = locate_h2_section_bounds(&lines, &proposal.section)
                .ok_or_else(|| format!("原文已变，无法自动套用（未找到小节「## {}」）", proposal.section))?;
            let before_raw = proposal.before.as_deref().unwrap_or("");
            let after_raw = proposal.after.as_deref().unwrap_or("");
            let before_lines = split_normalized_lines(before_raw);
            let after_lines = split_normalized_lines(after_raw);
            let body = &lines[start + 1..end];
            match find_unique_subslice(body, &before_lines) {
                Ok(rel_idx) => {
                    let abs_idx = start + 1 + rel_idx;
                    lines.splice(abs_idx..abs_idx + before_lines.len(), after_lines);
                    Ok((format!("{}\n", lines.join("\n")), None))
                }
                Err("multiple") => Err(format!(
                    "原文已变，无法自动套用（原片段在「## {}」中出现多次）",
                    proposal.section
                )),
                Err(_) => {
                    // 回退：检查是否为该节内精确唯一出现的行内子串
                    let before_norm = before_raw.replace("\r\n", "\n").trim_end_matches('\n').to_string();
                    let after_norm = after_raw.replace("\r\n", "\n").trim_end_matches('\n').to_string();
                    let joined = body.join("\n");
                    let count = joined.matches(&before_norm).count();
                    if count == 1 {
                        let replaced_body = joined.replacen(&before_norm, &after_norm, 1);
                        let new_body_lines: Vec<String> =
                            replaced_body.split('\n').map(str::to_string).collect();
                        lines.splice(start + 1..end, new_body_lines);
                        Ok((format!("{}\n", lines.join("\n")), None))
                    } else if count > 1 {
                        Err(format!(
                            "原文已变，无法自动套用（原片段在「## {}」中出现多次）",
                            proposal.section
                        ))
                    } else {
                        Err("原文已变，无法自动套用".into())
                    }
                }
            }
        }
        "remove" => {
            let (start, end) = locate_h2_section_bounds(&lines, &proposal.section)
                .ok_or_else(|| format!("原文已变，无法自动套用（未找到小节「## {}」）", proposal.section))?;
            let before_lines = split_normalized_lines(proposal.before.as_deref().unwrap_or(""));
            let body = &lines[start + 1..end];
            match find_unique_subslice(body, &before_lines) {
                Ok(rel_idx) => {
                    let abs_idx = start + 1 + rel_idx;
                    lines.drain(abs_idx..abs_idx + before_lines.len());
                    Ok((format!("{}\n", lines.join("\n")), Some(rel_idx)))
                }
                Err("multiple") => Err(format!(
                    "原文已变，无法自动套用（目标行在「## {}」中出现多次）",
                    proposal.section
                )),
                Err(_) => Err("原文已变，无法自动套用".into()),
            }
        }
        _ => Err(format!("不支持的提议操作: {}", proposal.op)),
    }
}

/// 对已采用的提议执行逆操作；若目标内容已被后续改动覆盖则拒绝并提示改用「改动历史」撤销。
fn withdraw_proposal_from_markdown(
    markdown: &str,
    proposal: &ValidatedProposal,
    removed_offset: Option<usize>,
) -> Result<String, String> {
    let mut lines = split_normalized_lines(markdown);
    let (start, end) = locate_h2_section_bounds(&lines, &proposal.section).ok_or_else(|| {
        format!(
            "小节「## {}」已变更，无法直接撤回；请使用「改动历史」里的撤销回到上一份快照",
            proposal.section
        )
    })?;

    match proposal.op.as_str() {
        "add" => {
            let after_lines = split_normalized_lines(proposal.after.as_deref().unwrap_or(""));
            let body = &lines[start + 1..end];
            if after_lines.is_empty() || body.len() < after_lines.len() {
                return Err(
                    "已采用的内容在任务书中已被修改，无法直接撤回；请使用「改动历史」里的撤销".into(),
                );
            }
            let mut last_hit: Option<usize> = None;
            for idx in 0..=(body.len() - after_lines.len()) {
                if body[idx..idx + after_lines.len()] == after_lines[..] {
                    last_hit = Some(idx);
                }
            }
            let rel_idx = last_hit.ok_or_else(|| {
                "已采用的内容在任务书中已被修改，无法直接撤回；请使用「改动历史」里的撤销"
                    .to_string()
            })?;
            let abs_idx = start + 1 + rel_idx;
            lines.drain(abs_idx..abs_idx + after_lines.len());
            Ok(format!("{}\n", lines.join("\n")))
        }
        "replace" => {
            let before_raw = proposal.before.as_deref().unwrap_or("");
            let after_raw = proposal.after.as_deref().unwrap_or("");
            let before_lines = split_normalized_lines(before_raw);
            let after_lines = split_normalized_lines(after_raw);
            let body = &lines[start + 1..end];
            match find_unique_subslice(body, &after_lines) {
                Ok(rel_idx) => {
                    let abs_idx = start + 1 + rel_idx;
                    lines.splice(abs_idx..abs_idx + after_lines.len(), before_lines);
                    Ok(format!("{}\n", lines.join("\n")))
                }
                Err(_) => {
                    let before_norm =
                        before_raw.replace("\r\n", "\n").trim_end_matches('\n').to_string();
                    let after_norm =
                        after_raw.replace("\r\n", "\n").trim_end_matches('\n').to_string();
                    let joined = body.join("\n");
                    if joined.matches(&after_norm).count() == 1 {
                        let restored = joined.replacen(&after_norm, &before_norm, 1);
                        let new_body_lines: Vec<String> =
                            restored.split('\n').map(str::to_string).collect();
                        lines.splice(start + 1..end, new_body_lines);
                        Ok(format!("{}\n", lines.join("\n")))
                    } else {
                        Err("已采用的内容在任务书中已被修改，无法直接撤回；请使用「改动历史」里的撤销".into())
                    }
                }
            }
        }
        "remove" => {
            let before_lines = split_normalized_lines(proposal.before.as_deref().unwrap_or(""));
            let mut body_end = end;
            while body_end > start + 1 && lines[body_end - 1].trim().is_empty() {
                body_end -= 1;
            }
            let body_len = body_end.saturating_sub(start + 1);
            let rel_offset = removed_offset.unwrap_or(body_len).min(body_len);
            let insert_at = start + 1 + rel_offset;
            lines.splice(insert_at..insert_at, before_lines);
            Ok(format!("{}\n", lines.join("\n")))
        }
        _ => Err(format!("不支持的提议操作: {}", proposal.op)),
    }
}

pub(crate) fn resolve_task_proposal_at(
    root: &Path,
    step_name: &str,
    proposal_id: &str,
    action: &str,
    expected_revision: Option<&str>,
) -> Result<ResolveTaskProposalResultDto, String> {
    let clean_action = action.trim();
    if !matches!(clean_action, "adopt" | "ignore" | "withdraw") {
        return Err(format!(
            "不支持的提议处理动作: {clean_action}（仅支持 adopt / ignore / withdraw）"
        ));
    }
    let (slug, rel) = resolve_step_paths(root, step_name)?;
    ensure_no_symlink_along(root, &rel)?;
    let proposals = parse_proposals_at(root, &slug)?;
    let target = proposals
        .iter()
        .find(|p| p.id == proposal_id)
        .cloned()
        .ok_or_else(|| format!("未找到 id 为 `{proposal_id}` 的提议"))?;

    let mut states = read_proposal_states(root, &slug);
    let current_status = states
        .get(proposal_id)
        .map(|s| s.status.as_str())
        .unwrap_or("pending");

    let draft_path = root.join(&rel);
    let current_text = fs::read_to_string(&draft_path).ok();
    let current_rev = draft_revision(current_text.as_deref());

    if clean_action == "ignore" {
        if current_status == "adopted" {
            return Err("该提议已采用，若不再需要请先点击「撤回」".into());
        }
        states.insert(
            proposal_id.to_string(),
            ProposalStateRecord {
                status: "ignored".into(),
                updated_at: crate::sessions::now_iso(),
                removed_offset: None,
            },
        );
        write_proposal_states(root, &slug, &states)?;
        let index = read_history_index(root, &slug);
        let history = build_history_dto(root, &slug, &index, current_rev.clone());
        return Ok(ResolveTaskProposalResultDto {
            draft: TaskDraftDto {
                rel_path: rel,
                text: current_text,
                revision: current_rev,
            },
            proposals: assemble_proposal_dtos(proposals, &states),
            history,
        });
    }

    // `adopt` 与 `withdraw` 均会改写 TASK.md，必须在锁内先校验 expected_revision CAS
    if current_rev.as_deref() != expected_revision {
        return Err(
            "任务书已被 Agent 或其他程序修改，未覆盖磁盘内容。请刷新后再处理提议。".into(),
        );
    }
    let existing = current_text
        .as_deref()
        .ok_or_else(|| "原文已变，无法自动套用（任务书草稿尚未生成）".to_string())?;

    let (next_markdown, next_status, history_source, removed_offset) = if clean_action == "adopt" {
        if current_status == "adopted" {
            return Err("该提议已是已采用状态，无需重复采用".into());
        }
        let (applied, offset) = apply_proposal_to_markdown(existing, &target)?;
        (applied, "adopted", "adopt", offset)
    } else {
        if current_status != "adopted" {
            return Err("只有已采用的提议才能撤回".into());
        }
        let saved_offset = states.get(proposal_id).and_then(|s| s.removed_offset);
        let withdrawn = withdraw_proposal_from_markdown(existing, &target, saved_offset)?;
        (withdrawn, "withdrawn", "withdraw", None)
    };

    let mut index = read_history_index(root, &slug);
    ensure_disk_baseline_in_lock(root, &slug, &mut index, Some(existing))?;

    if let Some(parent) = draft_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建草稿目录失败: {e}"))?;
    }
    crate::profiles::atomic_write(&draft_path, &next_markdown)?;

    append_snapshot_in_lock(
        root, &slug, &mut index, &next_markdown, history_source,
        Some(target.id.clone()), Some(target.reason.clone()), None,
    )?;
    states.insert(
        proposal_id.to_string(),
        ProposalStateRecord { status: next_status.into(), updated_at: crate::sessions::now_iso(), removed_offset },
    );
    write_proposal_states(root, &slug, &states)?;
    let next_rev = draft_revision(Some(&next_markdown));
    let history = build_history_dto(root, &slug, &index, next_rev.clone());
    Ok(ResolveTaskProposalResultDto {
        draft: TaskDraftDto { rel_path: rel, text: Some(next_markdown), revision: next_rev },
        proposals: assemble_proposal_dtos(proposals, &states),
        history,
    })
}

/// 采用、忽略或撤回单条模型提议（锁内带 `expected_revision` CAS 修改草稿并记快照；状态单独写入 `.state.json`）。
#[tauri::command]
pub async fn resolve_task_proposal(
    project_root: String, step_name: String, proposal_id: String,
    action: String, expected_revision: Option<String>,
) -> Result<ResolveTaskProposalResultDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = crate::projects::ensure_task_project_root(Path::new(&crate::sessions::expand_tilde(&project_root)))?;
        let _guard = crate::projects::project_config_lock(&root)?;
        resolve_task_proposal_at(&root, &step_name, &proposal_id, &action, expected_revision.as_deref())
    }).await.map_err(|e| format!("处理任务书提议失败: {e}"))?
}

pub(crate) fn read_workspace_task_md_at(
    worktree_path: &str,
    allowed_worktrees: Option<&[String]>,
) -> Result<Option<String>, String> {
    let trimmed = worktree_path.trim();
    if trimmed.is_empty() {
        return Err("工作区目录不能为空".into());
    }
    let expanded = crate::sessions::expand_tilde(trimmed);
    let raw_path = Path::new(&expanded);
    if raw_path
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err("工作区路径包含越界上级组件，拒绝读取".into());
    }
    let dir_meta = fs::metadata(raw_path).map_err(|e| format!("工作区目录无效: {e}"))?;
    if !dir_meta.is_dir() {
        return Err("只允许传入工作树根目录，拒绝直接传入文件路径".into());
    }
    let root_c = crate::paths::canonicalize_plain(raw_path)
        .map_err(|e| format!("规范化工作区目录失败: {e}"))?;
    if !root_c.is_dir() {
        return Err("工作区路径不是有效目录".into());
    }
    if let Some(allowed) = allowed_worktrees {
        let root_str = root_c.to_string_lossy();
        if !allowed
            .iter()
            .any(|registered| crate::paths::same_path_canonical(registered, &root_str))
        {
            return Err("目标目录不在已登记的工作树列表中，拒绝读取工作树外路径".into());
        }
    }

    let task_md_path = root_c.join("TASK.md");
    let meta = match fs::symlink_metadata(&task_md_path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("读取工作区 TASK.md 状态失败: {e}")),
    };
    if meta.file_type().is_symlink() {
        return Err("工作区 TASK.md 为符号链接，拒绝读取".into());
    }
    if !meta.is_file() {
        return Err("工作区 TASK.md 不是普通文件，拒绝读取".into());
    }
    if meta.len() > WORKSPACE_TASK_MD_READ_CAP {
        return Err("工作区 TASK.md 超过 256 KB 上限，拒绝读取".into());
    }

    let task_c = crate::paths::canonicalize_plain(&task_md_path)
        .map_err(|e| format!("校验工作区 TASK.md 路径失败: {e}"))?;
    if !crate::paths::path_within_path(&task_c, &root_c) {
        return Err("工作区 TASK.md 指向工作树根目录之外，拒绝读取".into());
    }
    let rel = task_c
        .strip_prefix(&root_c)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default();
    if rel != "TASK.md" {
        return Err(format!("只允许读取工作树根下的固定 TASK.md，拒绝读取: {rel}"));
    }

    fs::read_to_string(&task_c)
        .map(Some)
        .map_err(|e| format!("读取工作区 TASK.md 失败: {e}"))
}

/// 只读获取活跃工作树根下固定的 `TASK.md`（「执行中的版本」标签使用；严格校验已登记工作树与固定文件名）。
#[tauri::command]
pub async fn read_workspace_task_md(worktree_path: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let registered: Vec<String> = crate::workspaces::list_workspaces_sync()?
            .into_iter()
            .map(|w: crate::workspaces::WorkspaceDto| w.worktree_path)
            .collect();
        read_workspace_task_md_at(&worktree_path, Some(&registered))
    })
    .await
    .map_err(|e| format!("读取执行中任务书失败: {e}"))?
}

#[cfg(test)]
mod tests;
