//! 项目记忆与规则生命周期扩展（R10：V10A、V10B）：
//! - 子目录与隔离 Git 工作树按真实路径、worktree 反向链路与 `.ccode/project.toml` `project_id` 归属主项目根，同名项目绝不串入；
//! - 未确认建议落盘 `.ccode/local/memory-candidates.json`（不改写 `.ccode/memory.md` 既有格式），支持记忆/规则双向冲突并排预览与「仅本轮例外 / 从下轮替换 / 保留原决定 / 改成项目规则」；
//! - 撤回或变更筛选决定时只读扫描可能需复核的已验收成果路径，绝不自动改写正式稿件；
//! - 会话背景切回自动/关闭前备份原自定义模板（`.ccode/local/session-injection-template.bak.md`），并提供 `session_auto_context_allowed` 供各通道统一核验。

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

use super::{
    hash_file, parse, read_at, read_raw, revision, validate_text, write_at,
    MemoryDocument, MemoryEntry, MemoryMeta,
};

const CANDIDATES_REL: &str = ".ccode/local/memory-candidates.json";
const TEMPLATE_BACKUP_REL: &str = ".ccode/local/session-injection-template.bak.md";
const MAX_CANDIDATES: usize = 200;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MemoryConflictPreview {
    /// "memory" | "rule"
    pub target_kind: String,
    pub target_id: Option<String>,
    pub existing_text: String,
    pub existing_source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryCandidate {
    pub id: String,
    pub created_at: String,
    pub updated_at: String,
    pub text: String,
    pub goal_name: String,
    /// "project" | "turn_only"
    pub scope: String,
    pub source_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_version: Option<String>,
    /// "pending" | "confirmed_memory" | "promoted_rule" | "turn_only" | "dismissed"
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conflict: Option<MemoryConflictPreview>,
    #[serde(default)]
    pub affected_artifacts: Vec<String>,
    /// 扫描到了上限，可能还有未列出的
    #[serde(default)]
    pub affected_artifacts_truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_reason: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposeMemoryInput {
    pub path: String,
    pub text: String,
    #[serde(default)]
    pub goal_name: Option<String>,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub source_label: Option<String>,
    #[serde(default)]
    pub source_version: Option<String>,
    #[serde(default)]
    pub conflicts_with_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveCandidateInput {
    pub path: String,
    pub candidate_id: String,
    /// "confirm_memory" | "replace_next_turn" | "convert_to_rule" | "this_turn_only" | "keep_existing" | "dismiss"
    pub resolution: String,
    #[serde(default)]
    pub expected_revision: Option<String>,
    #[serde(default)]
    pub edited_text: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryCandidateResolutionResult {
    pub document: MemoryDocument,
    pub candidate: MemoryCandidate,
    pub turn_only_text: Option<String>,
    pub updated_rules: Option<Vec<String>>,
    pub affected_artifacts: Vec<String>,
    /// 扫描到了上限，可能还有未列出的
    #[serde(default)]
    pub affected_artifacts_truncated: bool,
}

/// 从 git worktree 的 `.git` 文件（`gitdir: <main>/.git/worktrees/<name>`）反查主仓目录。
fn resolve_git_worktree_owner(start: &Path) -> Option<PathBuf> {
    let mut cur = Some(start);
    while let Some(dir) = cur {
        let dot_git = dir.join(".git");
        if dot_git.is_file() {
            let raw = fs::read_to_string(&dot_git).ok()?;
            let gitdir_line = raw
                .lines()
                .find_map(|l| l.trim().strip_prefix("gitdir:"))
                .map(str::trim)?;
            let gitdir_path = if Path::new(gitdir_line).is_absolute() {
                PathBuf::from(gitdir_line)
            } else {
                dir.join(gitdir_line)
            };
            let gitdir_canon = crate::paths::canonicalize_plain(&gitdir_path).ok()?;
            // 标准结构：<main_repo>/.git/worktrees/<wt_name>
            // 或 commondir 文件指向 <main_repo>/.git
            let main_dot_git = if let Ok(common) = fs::read_to_string(gitdir_canon.join("commondir")) {
                let rel = common.trim();
                let joined = if Path::new(rel).is_absolute() {
                    PathBuf::from(rel)
                } else {
                    gitdir_canon.join(rel)
                };
                crate::paths::canonicalize_plain(&joined).ok()?
            } else {
                gitdir_canon.parent()?.parent()?.to_path_buf()
            };
            let main_repo = if main_dot_git.file_name().is_some_and(|n| n == ".git") {
                main_dot_git.parent()?.to_path_buf()
            } else {
                main_dot_git
            };
            return crate::paths::canonicalize_plain(&main_repo).ok();
        }
        cur = dir.parent();
    }
    None
}

/// 若路径位于 `<project>/.ccode/workspaces/<ws>/...`，反查 `<project>` 主项目根。
fn resolve_ccode_workspaces_owner(canon: &Path) -> Option<PathBuf> {
    let mut cur = Some(canon);
    while let Some(dir) = cur {
        if dir.file_name().is_some_and(|n| n == "workspaces") {
            if let Some(ccode_dir) = dir.parent() {
                if ccode_dir.file_name().is_some_and(|n| n == ".ccode") {
                    if let Some(proj_root) = ccode_dir.parent() {
                        if proj_root.is_dir() {
                            return crate::paths::canonicalize_plain(proj_root).ok();
                        }
                    }
                }
            }
        }
        cur = dir.parent();
    }
    None
}

/// 从登记库反查外部工作树或已注册父项目根（按规范化路径前缀，绝不按项目名匹配）。
fn resolve_registered_owner_from_db(canon: &Path) -> Option<PathBuf> {
    let conn = crate::projects::db().ok()?;
    let canon_str = canon.to_string_lossy();
    // 1) 先查 workspaces 表：外部 worktree 路径也能精确映射回所属项目
    if let Ok(mut stmt) = conn.prepare(
        "SELECT w.worktree_path, p.path
         FROM workspaces w
         JOIN projects p ON p.id = w.project_id
         WHERE w.worktree_path IS NOT NULL AND w.worktree_path != ''",
    ) {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        }) {
            let mut best: Option<(usize, PathBuf)> = None;
            for row in rows.flatten() {
                if crate::paths::path_within_canonical(&canon_str, &row.0) {
                    if let Ok(owner) = crate::paths::canonicalize_plain(Path::new(&row.1)) {
                        let depth = row.0.len();
                        if best.as_ref().is_none_or(|(d, _)| depth > *d) {
                            best = Some((depth, owner));
                        }
                    }
                }
            }
            if let Some((_, owner)) = best {
                return Some(owner);
            }
        }
    }
    // 2) 再查 projects 表：选最深匹配的已注册项目根（防嵌套路径误归外层）
    if let Ok(mut stmt) = conn.prepare("SELECT path FROM projects") {
        if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
            let mut best: Option<(usize, PathBuf)> = None;
            for p in rows.flatten() {
                if crate::paths::path_within_canonical(&canon_str, &p) {
                    if let Ok(owner) = crate::paths::canonicalize_plain(Path::new(&p)) {
                        let depth = p.len();
                        if best.as_ref().is_none_or(|(d, _)| depth > *d) {
                            best = Some((depth, owner));
                        }
                    }
                }
            }
            if let Some((_, owner)) = best {
                return Some(owner);
            }
        }
    }
    None
}

/// 按项目身份与真实路径把「项目根 / 项目内子目录 / 隔离工作树」统一解析到所属主项目根。
/// 要求目标最终是已注册项目或含 `.ccode/project.toml`。
pub(crate) fn resolve_memory_project_root(raw_path: &Path) -> Result<PathBuf, String> {
    let canon = crate::paths::canonicalize_plain(raw_path)
        .map_err(|e| format!("项目目录无效: {e}"))?;
    let base = if canon.is_file() {
        canon
            .parent()
            .ok_or_else(|| "项目路径不是目录".to_string())?
            .to_path_buf()
    } else if canon.is_dir() {
        canon
    } else {
        return Err("项目路径不是目录".into());
    };

    // 优先反查隔离工作树，避免把工作树里检出的 `.ccode/project.toml` 误当成独立项目根造成记忆分裂
    if let Some(owner) = resolve_ccode_workspaces_owner(&base) {
        if crate::projects::config_path(&owner).exists()
            || crate::projects::db()
                .ok()
                .is_some_and(|c| crate::projects::is_registered_at(&c, &owner))
        {
            return Ok(owner);
        }
    }
    if let Some(owner) = resolve_git_worktree_owner(&base) {
        if crate::projects::config_path(&owner).exists()
            || crate::projects::db()
                .ok()
                .is_some_and(|c| crate::projects::is_registered_at(&c, &owner))
        {
            return Ok(owner);
        }
    }
    if let Some(owner) = resolve_registered_owner_from_db(&base) {
        return Ok(owner);
    }

    // 向上查找最近的 `.ccode/project.toml` 祖先目录
    let mut cur = Some(base.as_path());
    while let Some(dir) = cur {
        if crate::projects::config_path(dir).exists() {
            return Ok(dir.to_path_buf());
        }
        cur = dir.parent();
    }

    crate::projects::ensure_task_project_root(&base)
}

/// 供 `read_project_memory` 等会话启动读取使用：能定位到所属项目根则用主项目根；普通临时目录保持原路径。
pub(crate) fn resolve_or_keep_project_root(raw_path: &Path) -> Result<PathBuf, String> {
    match resolve_memory_project_root(raw_path) {
        Ok(owner) => Ok(owner),
        Err(_) => crate::paths::canonicalize_plain(raw_path)
            .or_else(|_| Ok(raw_path.to_path_buf())),
    }
}

pub(crate) fn read_project_id_at(root: &Path) -> Option<String> {
    crate::projects::project_id_at(root)
}

pub(crate) fn count_history_backups_at(root: &Path) -> usize {
    fs::read_dir(root.join(".ccode/memory-history"))
        .ok()
        .map(|entries| {
            entries
                .flatten()
                .filter(|e| {
                    e.path()
                        .extension()
                        .and_then(|x| x.to_str())
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
                })
                .count()
        })
        .unwrap_or(0)
}

/// 当前项目是否允许在对话类通道（普通会话、主对话、侧聊、接力、独立会审、项目助手精简背景）自动附带项目背景与记忆。
pub(crate) fn session_auto_context_allowed(root: &Path) -> bool {
    let resolved = resolve_or_keep_project_root(root).unwrap_or_else(|_| root.to_path_buf());
    crate::projects::read_config_at(&resolved)
        .config
        .session_injection_mode
        .as_deref()
        .map(str::trim)
        != Some("off")
}

pub(crate) fn backup_custom_session_template(root: &Path, template: &str) -> Result<(), String> {
    let trimmed = template.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let path = root.join(TEMPLATE_BACKUP_REL);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    crate::profiles::atomic_write(&path, trimmed)
}

pub(crate) fn read_custom_session_template_backup(root: &Path) -> Option<String> {
    let raw = fs::read_to_string(root.join(TEMPLATE_BACKUP_REL)).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn candidates_path(root: &Path) -> PathBuf {
    root.join(CANDIDATES_REL)
}

fn load_all_candidates_at(root: &Path) -> Vec<MemoryCandidate> {
    let Ok(raw) = fs::read_to_string(candidates_path(root)) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<MemoryCandidate>>(&raw).unwrap_or_default()
}

fn save_all_candidates_at(root: &Path, list: &[MemoryCandidate]) -> Result<(), String> {
    let path = candidates_path(root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let capped: &[MemoryCandidate] = if list.len() > MAX_CANDIDATES {
        &list[list.len() - MAX_CANDIDATES..]
    } else {
        list
    };
    let json = serde_json::to_string_pretty(capped).map_err(|e| e.to_string())?;
    crate::profiles::atomic_write(&path, &json)
}

/// 提取键值主题词（如 `年份下限 → 2021 起` 或 `引用格式：APA` 中的左侧主题），无分隔符时返回 None。
pub(crate) fn extract_topic_key(text: &str) -> Option<String> {
    let first_line = text.lines().next()?.trim();
    for sep in ["→", "->", "：", ":"] {
        if let Some((left, right)) = first_line.split_once(sep) {
            let key = left.trim();
            let val = right.trim();
            if !key.is_empty() && key.chars().count() <= 32 && !val.is_empty() {
                return Some(key.to_lowercase());
            }
        }
    }
    None
}

fn has_negation_polarity(text: &str) -> bool {
    ["不纳入", "不收", "不用", "禁止", "不得", "排除", "跳过", "不采用"]
        .iter()
        .any(|kw| text.contains(kw))
}

/// 提取用于粗粒度同主题反义冲突比对的连续中文/字母数字片段（过滤虚词后检查共享实词）。
fn shared_subject_anchor(a: &str, b: &str) -> bool {
    let anchors = [
        "测试时长",
        "预印本",
        "主表",
        "年份",
        "引用格式",
        "小数位",
        "样本量",
        "对照组",
        "开放全文",
        "综述",
        "单位",
        "摘要",
    ];
    anchors.iter().any(|kw| a.contains(kw) && b.contains(kw))
}

pub(crate) fn detect_conflict_at(
    root: &Path,
    doc: &MemoryDocument,
    text: &str,
    goal_name: &str,
    conflicts_with_id: Option<&str>,
) -> Option<MemoryConflictPreview> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(cid) = conflicts_with_id.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(entry) = doc
            .entries
            .iter()
            .find(|e| e.meta.state == "active" && e.meta.id == cid)
        {
            if entry.text.trim() != trimmed {
                return Some(MemoryConflictPreview {
                    target_kind: "memory".into(),
                    target_id: Some(entry.meta.id.clone()),
                    existing_text: entry.text.clone(),
                    existing_source: format!(
                        "项目长期知识（{} · {}）",
                        entry.meta.goal_name,
                        entry
                            .meta
                            .source_version
                            .as_deref()
                            .unwrap_or("人工确认")
                    ),
                });
            }
        }
    }

    let candidate_key = extract_topic_key(trimmed);
    let settings = crate::projects::read_config_at(root).config.settings;
    if let Some(ref key) = candidate_key {
        for line in &settings {
            let rule_trimmed = line.trim();
            if rule_trimmed.is_empty() || rule_trimmed == trimmed {
                continue;
            }
            if extract_topic_key(rule_trimmed).as_deref() == Some(key.as_str()) {
                return Some(MemoryConflictPreview {
                    target_kind: "rule".into(),
                    target_id: Some(key.clone()),
                    existing_text: rule_trimmed.to_string(),
                    existing_source: "项目规则（.ccode/project.toml）".into(),
                });
            }
        }
    }

    for entry in doc.entries.iter().rev() {
        if entry.meta.state != "active" {
            continue;
        }
        if entry.text.trim() == trimmed && entry.meta.goal_name == goal_name {
            continue;
        }
        let same_key = candidate_key.is_some()
            && extract_topic_key(&entry.text).as_deref() == candidate_key.as_deref();
        let polarity_clash = shared_subject_anchor(&entry.text, trimmed)
            && (has_negation_polarity(&entry.text) != has_negation_polarity(trimmed)
                || (matches!(entry.meta.goal_name.as_str(), "已定" | "不做")
                    && matches!(goal_name, "已定" | "不做")
                    && entry.meta.goal_name != goal_name)
                || entry.text.trim() != trimmed);
        if same_key || polarity_clash {
            return Some(MemoryConflictPreview {
                target_kind: "memory".into(),
                target_id: Some(entry.meta.id.clone()),
                existing_text: entry.text.clone(),
                existing_source: format!(
                    "项目长期知识（{} · {}）",
                    entry.meta.goal_name,
                    entry
                        .meta
                        .source_version
                        .as_deref()
                        .unwrap_or("人工确认")
                ),
            });
        }
    }
    None
}

const AFFECTED_LOG_CAP: usize = 12;
const AFFECTED_LIST_CAP: usize = 8;

/// 只读扫描当前项目内已存在的正式成果或验收记录路径，用于提示决定变更/撤回后哪些成果需人工复核（绝不自动改写）。
/// 只看最近 12 次验收、最多列 8 个；第二项为 true 表示到了上限，可能还有没列出来的。
pub(crate) fn scan_affected_accepted_artifacts(
    root: &Path,
    decision_text: &str,
) -> (Vec<String>, bool) {
    let mut found = Vec::<String>::new();
    let mut push_unique = |rel: String| {
        let norm = rel.replace('\\', "/");
        if !norm.is_empty() && !found.contains(&norm) {
            found.push(norm);
        }
    };

    let logs = crate::projects::read_acceptance_log_at(root);
    let logs_capped = logs.len() > AFFECTED_LOG_CAP;
    for entry in logs.into_iter().rev().take(AFFECTED_LOG_CAP) {
        for fp in entry.content_fingerprints {
            if root.join(&fp.path).is_file() {
                push_unique(fp.path);
            }
        }
    }

    let standard_candidates = [
        "papers/included.json",
        "notes/index.json",
        "outline.md",
        "manuscript.md",
        "manuscript.qmd",
    ];
    let lower = decision_text.to_lowercase();
    for rel in standard_candidates {
        let full = root.join(rel);
        if !full.is_file() {
            continue;
        }
        // 若已有明确关键词指向特定阶段则优先匹配，否则凡已落盘的正式成果均列入待人工复核提醒
        let relevant = if lower.contains("表") || lower.contains("纳入") || lower.contains("筛") {
            matches!(rel, "papers/included.json" | "notes/index.json" | "manuscript.md" | "manuscript.qmd")
        } else if lower.contains("大纲") {
            matches!(rel, "outline.md" | "manuscript.md" | "manuscript.qmd")
        } else {
            true
        };
        if relevant {
            push_unique(rel.to_string());
        }
    }
    let truncated = logs_capped || found.len() > AFFECTED_LIST_CAP;
    found.truncate(AFFECTED_LIST_CAP);
    (found, truncated)
}

pub(crate) fn list_pending_candidates_for_doc(root: &Path, doc: &MemoryDocument) -> Vec<MemoryCandidate> {
    load_all_candidates_at(root)
        .into_iter()
        .filter(|c| c.status == "pending")
        .map(|mut c| {
            c.conflict = detect_conflict_at(root, doc, &c.text, &c.goal_name, None)
                .or(c.conflict);
            (c.affected_artifacts, c.affected_artifacts_truncated) =
                scan_affected_accepted_artifacts(root, &c.text);
            c
        })
        .collect()
}

pub(crate) fn propose_candidate_at(
    root: &Path,
    input: ProposeMemoryInput,
) -> Result<MemoryCandidate, String> {
    let clean_text = validate_text(&input.text)?.to_string();
    let goal_name = input
        .goal_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("已定")
        .to_string();
    if goal_name.contains("-->") {
        return Err("知识分类包含非法标记".into());
    }
    let scope = match input.scope.as_deref().map(str::trim) {
        Some("turn_only") => "turn_only".to_string(),
        _ => "project".to_string(),
    };
    let source_label = input
        .source_label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("当前对话")
        .to_string();
    let source_version = input
        .source_version
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if source_version.as_deref().is_some_and(|v| v.contains("-->")) {
        return Err("来源版本包含非法标记".into());
    }

    fs::create_dir_all(root.join(".ccode/local")).map_err(|e| e.to_string())?;
    let _lock = crate::storage::lock_at(&root.join(".ccode/memory.lock"))?;
    let doc = read_at(root)?;
    let conflict = detect_conflict_at(
        root,
        &doc,
        &clean_text,
        &goal_name,
        input.conflicts_with_id.as_deref(),
    );
    let (affected_artifacts, affected_artifacts_truncated) =
        scan_affected_accepted_artifacts(root, &clean_text);
    let mut all = load_all_candidates_at(root);
    let now = crate::sessions::now_iso();

    if let Some(existing) = all
        .iter_mut()
        .find(|c| c.status == "pending" && c.text.trim() == clean_text && c.goal_name == goal_name)
    {
        existing.updated_at = now;
        existing.scope = scope;
        existing.source_label = source_label;
        if source_version.is_some() {
            existing.source_version = source_version;
        }
        existing.conflict = conflict;
        existing.affected_artifacts = affected_artifacts;
        existing.affected_artifacts_truncated = affected_artifacts_truncated;
        let out = existing.clone();
        save_all_candidates_at(root, &all)?;
        return Ok(out);
    }

    let short = uuid::Uuid::new_v4().simple().to_string();
    let candidate = MemoryCandidate {
        id: format!("mc-{}", &short[..8]),
        created_at: now.clone(),
        updated_at: now,
        text: clean_text,
        goal_name,
        scope,
        source_label,
        source_version,
        status: "pending".into(),
        conflict,
        affected_artifacts,
        affected_artifacts_truncated,
        resolved_reason: None,
    };
    all.push(candidate.clone());
    save_all_candidates_at(root, &all)?;
    Ok(candidate)
}

fn upsert_project_rule_line(root: &Path, rule_text: &str) -> Result<Vec<String>, String> {
    let clean = rule_text.trim();
    if clean.is_empty() {
        return Err("项目规则内容不能为空".into());
    }
    let _guard = crate::projects::project_config_lock(root)?;
    let mut cfg = crate::projects::read_config_at(root).config;
    let key = extract_topic_key(clean);
    let normalized_rule = if clean.contains('→') && !clean.contains('：') {
        if let Some((l, r)) = clean.split_once('→') {
            format!("{}：{}", l.trim(), r.trim())
        } else {
            clean.to_string()
        }
    } else {
        clean.to_string()
    };

    let mut replaced = false;
    let mut next_settings = Vec::with_capacity(cfg.settings.len() + 1);
    for line in &cfg.settings {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed == normalized_rule
            || (key.is_some() && extract_topic_key(trimmed).as_deref() == key.as_deref())
        {
            if !replaced {
                next_settings.push(normalized_rule.clone());
                replaced = true;
            }
            continue;
        }
        next_settings.push(trimmed.to_string());
    }
    if !replaced {
        next_settings.push(normalized_rule);
    }
    cfg.settings = next_settings.clone();
    cfg.rules_owned = true;
    crate::projects::write_config_at(root, &cfg)?;
    Ok(next_settings)
}

pub(crate) fn resolve_candidate_at(
    root: &Path,
    input: ResolveCandidateInput,
) -> Result<MemoryCandidateResolutionResult, String> {
    let resolution = input.resolution.trim();
    if !matches!(
        resolution,
        "confirm_memory"
            | "replace_next_turn"
            | "convert_to_rule"
            | "this_turn_only"
            | "keep_existing"
            | "dismiss"
    ) {
        return Err(format!("未知的候选处理动作：{resolution}"));
    }

    fs::create_dir_all(root.join(".ccode/local")).map_err(|e| e.to_string())?;
    let _lock = crate::storage::lock_at(&root.join(".ccode/memory.lock"))?;
    let mut all = load_all_candidates_at(root);
    let idx = all
        .iter()
        .position(|c| c.id == input.candidate_id.trim())
        .ok_or_else(|| "待确认的记忆提议不存在或已处理".to_string())?;
    if all[idx].status != "pending" {
        return Err("该记忆提议已处理，请刷新查看最新状态".into());
    }

    let final_text = match input.edited_text.as_deref().map(str::trim) {
        Some(s) if !s.is_empty() => validate_text(s)?.to_string(),
        _ => validate_text(&all[idx].text)?.to_string(),
    };
    let (affected_artifacts, affected_artifacts_truncated) =
        scan_affected_accepted_artifacts(root, &final_text);
    let now = crate::sessions::now_iso();
    let default_reason = format!("从{}人工确认", all[idx].source_label);
    let effective_reason = input
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&default_reason)
        .to_string();
    validate_text(&effective_reason).map_err(|_| "确认依据格式无效（不含内部标记）")?;

    let mut turn_only_text = None;
    let mut updated_rules = None;

    match resolution {
        "this_turn_only" => {
            all[idx].status = "turn_only".into();
            all[idx].text = final_text.clone();
            all[idx].updated_at = now;
            all[idx].resolved_reason = Some(effective_reason);
            turn_only_text = Some(final_text);
            save_all_candidates_at(root, &all)?;
        }
        "keep_existing" | "dismiss" => {
            all[idx].status = "dismissed".into();
            all[idx].updated_at = now;
            all[idx].resolved_reason = Some(effective_reason);
            save_all_candidates_at(root, &all)?;
        }
        "convert_to_rule" => {
            let before = read_raw(root)?;
            if let Some(exp) = input.expected_revision.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                if revision(&before) != exp {
                    return Err("项目知识已被修改，请重新读取后再确认".into());
                }
            }
            let mut doc = parse(&before)?;
            // 同一字段不在记忆与项目规则里重复存两份：若存在同主题有效记忆条目则标为已替代
            let live_conflict = detect_conflict_at(root, &doc, &final_text, &all[idx].goal_name, None)
                .or_else(|| all[idx].conflict.clone());
            if let Some(conf) = live_conflict {
                if conf.target_kind == "memory" {
                    if let Some(tid) = conf.target_id.as_deref() {
                        if let Some(old) = doc
                            .entries
                            .iter_mut()
                            .find(|e| e.meta.id == tid && e.meta.state == "active")
                        {
                            old.meta.state = "superseded".into();
                            old.meta.reason = "已转为项目规则，避免与项目长期知识重复存两份".into();
                            write_at(root, &before, &doc)?;
                        }
                    }
                }
            }
            let rules = upsert_project_rule_line(root, &final_text)?;
            updated_rules = Some(rules);
            all[idx].status = "promoted_rule".into();
            all[idx].text = final_text;
            all[idx].updated_at = now;
            all[idx].resolved_reason = Some(effective_reason);
            save_all_candidates_at(root, &all)?;
        }
        "confirm_memory" | "replace_next_turn" => {
            let before = read_raw(root)?;
            let current_rev = revision(&before);
            let expected = input
                .expected_revision
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "缺少当前项目知识版本号（expectedRevision）".to_string())?;
            if current_rev != expected {
                return Err("项目知识已被修改，请重新读取后再确认".into());
            }
            let mut doc = parse(&before)?;
            let live_conflict = detect_conflict_at(root, &doc, &final_text, &all[idx].goal_name, None)
                .or_else(|| all[idx].conflict.clone());
            if resolution == "confirm_memory" && live_conflict.is_some() {
                return Err("该提议与现有项目规则或有效知识冲突，请选择「仅本轮例外」「从下轮替换」或「保留原决定」".into());
            }

            let mut replaces = None;
            let mut rebound_files = Vec::new();
            if resolution == "replace_next_turn" {
                if let Some(ref conf) = live_conflict {
                    if conf.target_kind == "rule" {
                        // 冲突目标是项目规则时，选择「从下轮替换」同步更新项目规则且不重复写入记忆
                        let rules = upsert_project_rule_line(root, &final_text)?;
                        updated_rules = Some(rules);
                        all[idx].status = "promoted_rule".into();
                        all[idx].text = final_text;
                        all[idx].updated_at = now;
                        all[idx].resolved_reason = Some(effective_reason);
                        save_all_candidates_at(root, &all)?;
                        let refreshed = read_at(root)?;
                        return Ok(MemoryCandidateResolutionResult {
                            document: refreshed,
                            candidate: all[idx].clone(),
                            turn_only_text: None,
                            updated_rules,
                            affected_artifacts,
                            affected_artifacts_truncated,
                        });
                    }
                    if let Some(tid) = conf.target_id.as_deref() {
                        if let Some(old) = doc
                            .entries
                            .iter_mut()
                            .find(|e| e.meta.id == tid && e.meta.state == "active")
                        {
                            let root_canon =
                                crate::paths::canonicalize_plain(root).map_err(|e| e.to_string())?;
                            for file in &old.meta.files {
                                let p = root.join(&file.path);
                                if let Ok(canon_p) = crate::paths::canonicalize_plain(&p) {
                                    if crate::paths::path_within_path(&canon_p, &root_canon) {
                                        if let Ok(meta) = fs::metadata(&canon_p) {
                                            if meta.len() <= 8 * 1024 * 1024 {
                                                if let Ok(sha) = hash_file(&canon_p) {
                                                    rebound_files.push(
                                                        crate::projects::ContentFingerprint {
                                                            path: file.path.clone(),
                                                            size: meta.len(),
                                                            sha256: Some(sha),
                                                        },
                                                    );
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            old.meta.state = "superseded".into();
                            old.meta.reason = effective_reason.clone();
                            replaces = Some(tid.to_string());
                        }
                    }
                }
            }

            let source_ver = all[idx]
                .source_version
                .clone()
                .unwrap_or_else(|| format!("{}:{}", all[idx].source_label, &all[idx].id));
            doc.entries.push(MemoryEntry {
                meta: MemoryMeta {
                    id: uuid::Uuid::new_v4().to_string(),
                    created_at: now.clone(),
                    source_version: Some(source_ver),
                    goal_name: all[idx].goal_name.clone(),
                    state: "active".into(),
                    replaces,
                    reason: effective_reason.clone(),
                    files: rebound_files,
                },
                text: final_text.clone(),
                stale_paths: Vec::new(),
            });
            write_at(root, &before, &doc)?;
            all[idx].status = "confirmed_memory".into();
            all[idx].text = final_text;
            all[idx].updated_at = now;
            all[idx].resolved_reason = Some(effective_reason);
            save_all_candidates_at(root, &all)?;
        }
        _ => unreachable!(),
    }

    let refreshed = read_at(root)?;
    Ok(MemoryCandidateResolutionResult {
        document: refreshed,
        candidate: all[idx].clone(),
        turn_only_text,
        updated_rules,
        affected_artifacts,
        affected_artifacts_truncated,
    })
}

/// 供 `update_at` 在不抢重入锁的情况下直接补齐扩展文档元数据。
pub(crate) fn populate_doc_lifecycle_fields(root: &Path, doc: &mut MemoryDocument) {
    doc.project_id = read_project_id_at(root);
    doc.project_root = crate::paths::strip_verbatim(root.to_path_buf())
        .to_string_lossy()
        .into_owned();
    doc.history_backups_count = count_history_backups_at(root);
    doc.candidates = list_pending_candidates_for_doc(root, doc);
    let revoked_or_replaced: Vec<&str> = doc
        .entries
        .iter()
        .rev()
        .filter(|e| e.meta.state != "active")
        .take(3)
        .map(|e| e.text.as_str())
        .collect();
    (doc.affected_artifacts, doc.affected_artifacts_truncated) = revoked_or_replaced
        .first()
        .map(|latest| scan_affected_accepted_artifacts(root, latest))
        .unwrap_or_default();
    let usage = super::rule_usage::scan(root, doc);
    doc.outdated_saves = usage.outdated;
    doc.outdated_saves_truncated = usage.truncated;
    doc.unrecorded_saves = usage.unrecorded;
}

#[tauri::command]
pub async fn project_memory_propose(input: ProposeMemoryInput) -> Result<MemoryCandidate, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let raw = PathBuf::from(crate::sessions::expand_tilde(&input.path));
        let root = resolve_memory_project_root(&raw)?;
        propose_candidate_at(&root, input)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn project_memory_resolve_candidate(
    input: ResolveCandidateInput,
) -> Result<MemoryCandidateResolutionResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let raw = PathBuf::from(crate::sessions::expand_tilde(&input.path));
        let root = resolve_memory_project_root(&raw)?;
        resolve_candidate_at(&root, input)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn project_get_session_injection_backup(path: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let raw = PathBuf::from(crate::sessions::expand_tilde(&path));
        let root = resolve_memory_project_root(&raw)?;
        Ok(read_custom_session_template_backup(&root))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 供手机工作台添加项目规则：先解析主项目根并检测语义/规则冲突，未传 `force` 且冲突时返回 `Ok(Some(conflict))` 拦截。
pub(crate) fn add_project_rule_checked(
    raw_root: &Path,
    text: &str,
    source: &str,
    force: bool,
) -> Result<Option<MemoryConflictPreview>, String> {
    let canonical_root = resolve_memory_project_root(raw_root).unwrap_or_else(|_| raw_root.to_path_buf());
    if !force {
        if let Ok(doc) = super::read_at(&canonical_root) {
            if let Some(conflict) = detect_conflict_at(&canonical_root, &doc, text, "已定", None) {
                return Ok(Some(conflict));
            }
        }
    }
    super::add_project_rule(&canonical_root, text, source)?;
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::update_at;

    fn make_temp_project(label: &str, folder_name: &str, project_id: &str) -> (PathBuf, PathBuf) {
        let base = std::env::temp_dir().join(format!(
            "mesa-r10-{label}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let root = base.join(folder_name);
        fs::create_dir_all(root.join(".ccode")).unwrap();
        fs::write(
            crate::projects::config_path(&root),
            format!(
                "id = \"{project_id}\"\nwork_mode = \"research\"\ntopic = \"{label}\"\nsettings = [\"引用格式：APA\"]\nrules_owned = true\n"
            ),
        )
        .unwrap();
        (base, root)
    }

    #[test]
    fn r10_v10a_candidate_confirm_exposes_source_version_and_revoke_stops_future_attach_without_rewriting_artifacts() {
        let (base, root) = make_temp_project("v10a", "HER综述", "proj-v10a-001");
        fs::create_dir_all(root.join("papers")).unwrap();
        let original_included = "[{\"id\":\"p1\",\"title\":\"Catalyst A\"}]";
        fs::write(root.join("papers/included.json"), original_included).unwrap();
        fs::write(
            crate::projects::memory_path(&root),
            "人工手写旧笔记：保持电势统一换算为 RHE\n",
        )
        .unwrap();

        let initial_doc = read_at(&root).unwrap();
        // 1. 提出筛选条件候选：未确认前绝不进入 context_at / knowledge_for_ai
        let cand = propose_candidate_at(
            &root,
            ProposeMemoryInput {
                path: root.to_string_lossy().into_owned(),
                text: "只有明确报告测试时长的研究才进入主表".into(),
                goal_name: Some("已定".into()),
                scope: Some("project".into()),
                source_label: Some("当前对话".into()),
                source_version: Some("chat:turn-7".into()),
                conflicts_with_id: None,
            },
        )
        .unwrap();
        assert_eq!(cand.status, "pending");
        assert!(cand.affected_artifacts.contains(&"papers/included.json".to_string()));
        assert!(
            !super::super::context_at(&root)
                .unwrap()
                .contains("测试时长"),
            "未确认候选绝不能提前混入新会话上下文"
        );

        // 2. 确认记入：同项目新会话可见内容、来源版本与手写旧笔记，且生成历史备份
        let resolved = resolve_candidate_at(
            &root,
            ResolveCandidateInput {
                path: root.to_string_lossy().into_owned(),
                candidate_id: cand.id.clone(),
                resolution: "confirm_memory".into(),
                expected_revision: Some(initial_doc.revision.clone()),
                edited_text: None,
                reason: Some("课题组定下主表纳入门槛".into()),
            },
        )
        .unwrap();
        assert_eq!(resolved.candidate.status, "confirmed_memory");
        let new_session_ctx = super::super::context_at(&root).unwrap();
        assert!(new_session_ctx.contains("只有明确报告测试时长的研究才进入主表"));
        assert!(new_session_ctx.contains("chat:turn-7"), "新会话应可见来源版本: {new_session_ctx}");
        assert!(new_session_ctx.contains("保持电势统一换算为 RHE"), "人工维护的旧记忆保留");
        assert!(count_history_backups_at(&root) >= 1, "修改前保留历史副本");

        // 3. 撤回（作废）：新一轮不再自动附带，标出受影响已验收成果，且原文件一字节不改
        let active_id = resolved
            .document
            .entries
            .iter()
            .find(|e| e.meta.state == "active")
            .unwrap()
            .meta
            .id
            .clone();
        let after_revoke = update_at(
            &root,
            &resolved.document.revision,
            Some(&active_id),
            "revoke",
            "",
            "后续扩展为所有报道稳定性曲线的研究",
        )
        .unwrap();
        let next_round_ctx = super::super::context_at(&root).unwrap();
        assert!(
            !next_round_ctx.contains("只有明确报告测试时长的研究才进入主表"),
            "撤回后新一轮不得再自动附带"
        );
        assert!(
            after_revoke
                .affected_artifacts
                .contains(&"papers/included.json".to_string()),
            "撤回后应提示需人工复核的已验收成果位置"
        );
        assert_eq!(
            fs::read_to_string(root.join("papers/included.json")).unwrap(),
            original_included,
            "撤回只影响未来附带，严禁自动改写已验收成果文件"
        );

        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn r10_v10b_same_name_projects_subdirs_worktrees_conflicts_stale_revision_and_off_mode_isolated() {
        let (base_a, root_a) = make_temp_project("alpha", "HER综述", "proj-alpha-111");
        let (base_b, root_b) = make_temp_project("beta", "HER综述", "proj-beta-222");

        // 1. 同名跨项目 + 子目录 + 隔离 git worktree 身份解析严格隔离
        let sub_a = root_a.join("papers").join("2026");
        fs::create_dir_all(&sub_a).unwrap();
        let wt_a = base_a.join("wt-lit-search");
        fs::create_dir_all(root_a.join(".git/worktrees/wt-lit-search")).unwrap();
        fs::create_dir_all(wt_a.join(".ccode")).unwrap();
        // 模拟工作树中检出了 .ccode/project.toml，且 .git 是指向主仓 .git/worktrees/* 的文件
        fs::write(
            wt_a.join(".git"),
            format!(
                "gitdir: {}\n",
                root_a.join(".git/worktrees/wt-lit-search").display()
            ),
        )
        .unwrap();
        fs::write(
            crate::projects::config_path(&wt_a),
            "id = \"proj-alpha-111\"\nwork_mode = \"research\"\n",
        )
        .unwrap();

        let resolved_sub_a = resolve_memory_project_root(&sub_a).unwrap();
        let resolved_wt_a = resolve_memory_project_root(&wt_a).unwrap();
        assert!(crate::paths::same_path_canonical(
            &resolved_sub_a.to_string_lossy(),
            &root_a.to_string_lossy()
        ));
        assert!(
            crate::paths::same_path_canonical(
                &resolved_wt_a.to_string_lossy(),
                &root_a.to_string_lossy()
            ),
            "隔离工作树必须解析回主项目根而非工作树副本: {}",
            resolved_wt_a.display()
        );

        let doc_a0 = read_at(&root_a).unwrap();
        update_at(
            &resolved_sub_a,
            &doc_a0.revision,
            None,
            "add",
            "过电位统计点 → 统一取 10 mA/cm2",
            "Alpha 组会确认",
        )
        .unwrap();
        let ctx_a_from_wt = super::super::context_at(&resolved_wt_a).unwrap();
        let ctx_b = super::super::context_at(&root_b).unwrap();
        assert!(ctx_a_from_wt.contains("10 mA/cm2"));
        assert!(
            !ctx_b.contains("10 mA/cm2"),
            "同名项目 Beta 绝不能串入 Alpha 的记忆"
        );

        // 2. 旧版写入（stale expectedRevision）必须拒绝，不静默覆盖
        assert!(
            update_at(
                &root_a,
                &doc_a0.revision,
                None,
                "add",
                "过期的并发写入",
                "旧窗口提交"
            )
            .is_err(),
            "旧 revision 必须被乐观锁拒绝"
        );

        // 3. 冲突检测与三选一（仅本轮例外 / 从下轮替换 / 改成项目规则不双存）
        let clash_cand = propose_candidate_at(
            &root_a,
            ProposeMemoryInput {
                path: root_a.to_string_lossy().into_owned(),
                text: "过电位统计点 → 工业大电流段改取 500 mA/cm2".into(),
                goal_name: Some("已定".into()),
                scope: Some("project".into()),
                source_label: Some("当前对话".into()),
                source_version: Some("chat:turn-9".into()),
                conflicts_with_id: None,
            },
        )
        .unwrap();
        assert!(clash_cand.conflict.is_some(), "同主题键值冲突必须被检出");
        let doc_a1 = read_at(&root_a).unwrap();
        // 直接 confirm_memory 在存在冲突时必须被拦截，强制显式三选一
        assert!(resolve_candidate_at(
            &root_a,
            ResolveCandidateInput {
                path: root_a.to_string_lossy().into_owned(),
                candidate_id: clash_cand.id.clone(),
                resolution: "confirm_memory".into(),
                expected_revision: Some(doc_a1.revision.clone()),
                edited_text: None,
                reason: None,
            }
        )
        .is_err());

        // 选「仅本轮例外」：不改长期记忆，仅返回本轮文本
        let turn_only = resolve_candidate_at(
            &root_a,
            ResolveCandidateInput {
                path: root_a.to_string_lossy().into_owned(),
                candidate_id: clash_cand.id.clone(),
                resolution: "this_turn_only".into(),
                expected_revision: Some(doc_a1.revision.clone()),
                edited_text: None,
                reason: Some("仅本轮讨论高电流对照".into()),
            },
        )
        .unwrap();
        assert_eq!(
            turn_only.turn_only_text.as_deref(),
            Some("过电位统计点 → 工业大电流段改取 500 mA/cm2")
        );
        assert!(super::super::context_at(&root_a).unwrap().contains("10 mA/cm2"));

        // 再次提议并选「从下轮替换」：旧条目变 superseded，新条目生效
        let clash_cand2 = propose_candidate_at(
            &root_a,
            ProposeMemoryInput {
                path: root_a.to_string_lossy().into_owned(),
                text: "过电位统计点 → 统一取 100 mA/cm2".into(),
                goal_name: Some("已定".into()),
                scope: Some("project".into()),
                source_label: Some("当前对话".into()),
                source_version: Some("chat:turn-10".into()),
                conflicts_with_id: None,
            },
        )
        .unwrap();
        let doc_a2 = read_at(&root_a).unwrap();
        let replaced = resolve_candidate_at(
            &root_a,
            ResolveCandidateInput {
                path: root_a.to_string_lossy().into_owned(),
                candidate_id: clash_cand2.id,
                resolution: "replace_next_turn".into(),
                expected_revision: Some(doc_a2.revision),
                edited_text: None,
                reason: Some("从下一轮起统一改按 100 mA/cm2".into()),
            },
        )
        .unwrap();
        let ctx_after_replace = super::super::context_at(&root_a).unwrap();
        assert!(ctx_after_replace.contains("100 mA/cm2") && !ctx_after_replace.contains("10 mA/cm2"));
        assert!(replaced
            .document
            .entries
            .iter()
            .any(|e| e.meta.state == "superseded" && e.text.contains("10 mA/cm2")));

        // 提议与项目规则同键（引用格式：APA）并选「改成项目规则」：写入 project.toml 且不落入 memory.md
        let rule_cand = propose_candidate_at(
            &root_a,
            ProposeMemoryInput {
                path: root_a.to_string_lossy().into_owned(),
                text: "引用格式：Nature 编号制".into(),
                goal_name: Some("已定".into()),
                scope: Some("project".into()),
                source_label: Some("当前对话".into()),
                source_version: Some("chat:turn-11".into()),
                conflicts_with_id: None,
            },
        )
        .unwrap();
        assert_eq!(
            rule_cand.conflict.as_ref().map(|c| c.target_kind.as_str()),
            Some("rule")
        );
        let doc_a3 = read_at(&root_a).unwrap();
        let promoted_rule = resolve_candidate_at(
            &root_a,
            ResolveCandidateInput {
                path: root_a.to_string_lossy().into_owned(),
                candidate_id: rule_cand.id,
                resolution: "convert_to_rule".into(),
                expected_revision: Some(doc_a3.revision),
                edited_text: None,
                reason: Some("目标期刊切换为 Nature Catalysis".into()),
            },
        )
        .unwrap();
        assert_eq!(
            promoted_rule.updated_rules,
            Some(vec!["引用格式：Nature 编号制".to_string()])
        );
        assert!(
            !super::super::context_at(&root_a)
                .unwrap()
                .contains("Nature 编号制"),
            "转为项目规则后不得在记忆里重复存两份"
        );

        // 4. 自定义会话模板切自动/关闭前备份，且 off 模式下 session_auto_context_allowed 为 false
        crate::projects::set_session_injection_at(&root_a, "custom", "自定义首句模板：{{项目规则}}")
            .unwrap();
        assert!(session_auto_context_allowed(&root_a));
        crate::projects::set_session_injection_at(&root_a, "off", "").unwrap();
        assert!(!session_auto_context_allowed(&root_a));
        assert_eq!(
            read_custom_session_template_backup(&root_a).as_deref(),
            Some("自定义首句模板：{{项目规则}}"),
            "切走后应保留自定义模板备份以供一键恢复"
        );

        let _ = fs::remove_dir_all(base_a);
        let _ = fs::remove_dir_all(base_b);
    }

    #[test]
    fn affected_scan_reports_when_it_hits_its_limits() {
        let dir = std::env::temp_dir().join(format!("mesa-affected-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join(".ccode")).unwrap();
        let write_logs = |n: usize, files_each: usize| {
            let mut raw = String::new();
            for i in 0..n {
                let fps: Vec<_> = (0..files_each)
                    .map(|k| {
                        fs::write(dir.join(format!("out-{i}-{k}.md")), "x").unwrap();
                        serde_json::json!({"path":format!("out-{i}-{k}.md"),"size":1,"sha256":null})
                    })
                    .collect();
                let line = serde_json::json!({"goalId":"g","goalName":"g","runId":"r","paths":[],"note":"",
                    "frozen":false,"decidedAt":"2026-12-16T00:00:00Z","contentFingerprints":fps});
                raw.push_str(&format!("{line}\n"));
            }
            fs::write(dir.join(".ccode/acceptance-log.jsonl"), raw).unwrap();
        };
        write_logs(2, 1);
        assert_eq!(scan_affected_accepted_artifacts(&dir, "规则").1, false);
        write_logs(1, 9);
        let (found, truncated) = scan_affected_accepted_artifacts(&dir, "规则");
        assert_eq!((found.len(), truncated), (8, true));
        write_logs(13, 0);
        assert!(scan_affected_accepted_artifacts(&dir, "规则").1);
        fs::remove_dir_all(dir).unwrap();
    }
}
