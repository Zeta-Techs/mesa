//! 负责人待办箱、交前自查、下游自动通知与工位事实计数（docs/design-expert-roster.md §7.2–§7.9，P1b）。
//!
//! 边界与红线：
//! - 落盘路径：`<项目根>/.ccode/local/owner-inbox/<步骤键>.jsonl`（2026-12-02 拍板第 72 条，
//!   天然落在 `git_exemptions.rs` `.ccode/local/` 豁免目录下，不进 Git、不污染 `.gitignore`、无需老项目升级）。
//! - 只追加（append-only JSONL）：新增与状态变更均追加记录，重放得出当前视图；保留完整审计轨迹供研究过程报告回溯。
//! - 读改写均持 `crate::storage::lock_at` 进程锁 + OS 文件锁，失败绝不无锁继续。
//! - 出站脱敏：所有待办摘要、详情、自查提示在离开 Rust 前均经 `redact_sensitive_text`。
//! - 交前自查最多自动交回 2 次；崩溃退出 / 撞额度 / 手动停下不扣自查次数（§7.5）；「待你判断」永不自动改。

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::projects::{read_acceptance_log_at, read_config_at, StepDto};
use crate::research_record::{read_checks_at, CheckItem};
use crate::sessions::{expand_tilde, now_iso, redact_sensitive_text};
use crate::step_loop::{list_reworks_at, read_rounds_at};

const INBOX_REL_DIR: &str = ".ccode/local/owner-inbox";
const INBOX_LOCK_FILE: &str = ".inbox.lock";
const SUMMARY_MAX_CHARS: usize = 400;
const DETAIL_MAX_CHARS: usize = 2000;
pub(crate) const MAX_SELF_CHECK_ATTEMPTS: u8 = 2;

const VALID_KINDS: [&str; 7] = [
    "instruction",
    "rework",
    "upstream_saved",
    "new_fulltext",
    "verify_blocked",
    "peer_ask",
    "schedule",
];

// ===== DTO =====

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OwnerInboxItemDto {
    pub id: String,
    pub at: String,
    pub step_key: String,
    pub step_name: String,
    /// you | owner:<步骤名> | assistant | mesa
    pub source: String,
    /// instruction | rework | upstream_saved | new_fulltext | verify_blocked
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dedupe_key: Option<String>,
    /// pending | in_round | done
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub round_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerInboxAddInput {
    pub step_key: String,
    pub step_name: String,
    pub source: String,
    pub kind: String,
    #[serde(default)]
    pub thread_id: Option<String>,
    pub summary: String,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub dedupe_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OwnerSelfCheckBlockedDto {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OwnerSelfCheckEvalDto {
    /// handback | retry | handback_with_blockers | paused_no_charge
    pub action: String,
    pub attempt: u8,
    pub max_attempts: u8,
    pub blocked: Vec<OwnerSelfCheckBlockedDto>,
    pub needs_human_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_prompt: Option<String>,
    pub summary: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OwnerFactStatsDto {
    pub delivered_rounds: usize,
    pub accepted_as_is: usize,
    pub returned_count: usize,
    pub verify_blocked_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum InboxEvent {
    Add {
        item: OwnerInboxItemDto,
    },
    Update {
        id: String,
        status: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        round_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
        at: String,
    },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SelfCheckState {
    round_id: String,
    attempt: u8,
    exhausted: bool,
    updated_at: String,
}

// ===== 辅助函数 =====

fn clip(s: &str, max_chars: usize) -> String {
    let trimmed = s.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(max_chars).collect();
    out.push('…');
    out
}

/// 稳定步骤键：优先工作区名（步骤改名不丢待办），否则由步骤名派生安全文件名；严禁路径穿越
pub(crate) fn step_key_for(step: &StepDto) -> String {
    let raw = if !step.workspace_name.trim().is_empty() {
        step.workspace_name.trim()
    } else {
        step.name.trim()
    };
    sanitize_step_key(raw).unwrap_or_else(|_| "step".into())
}

pub(crate) fn sanitize_step_key(raw: &str) -> Result<String, String> {
    let t = raw.trim();
    if t.is_empty() || t.contains("..") || t.contains('/') || t.contains('\\') || t.contains('\0') {
        return Err("无效的步骤待办键".into());
    }
    let cleaned: String = t
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || (!c.is_ascii() && !c.is_whitespace()) {
                c
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('-');
    if trimmed.is_empty() {
        return Err("无效的步骤待办键".into());
    }
    Ok(clip(trimmed, 80))
}

fn inbox_dir(root: &Path) -> PathBuf {
    root.join(INBOX_REL_DIR)
}

fn inbox_file(root: &Path, step_key: &str) -> Result<PathBuf, String> {
    let safe = sanitize_step_key(step_key)?;
    Ok(inbox_dir(root).join(format!("{safe}.jsonl")))
}

fn self_check_file(root: &Path, step_key: &str) -> Result<PathBuf, String> {
    let safe = sanitize_step_key(step_key)?;
    Ok(inbox_dir(root).join(format!("{safe}.self-check.json")))
}

fn valid_source(source: &str) -> bool {
    source == "you"
        || source == "assistant"
        || source == "mesa"
        || (source.starts_with("owner:") && source.len() > "owner:".len())
}

fn redact_item(mut item: OwnerInboxItemDto) -> OwnerInboxItemDto {
    item.summary = redact_sensitive_text(&item.summary);
    item.detail = item.detail.map(|d| redact_sensitive_text(&d));
    item
}

fn new_item_id(step_key: &str) -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(1);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("ibx-{step_key}-{nanos:x}-{seq}")
}

fn append_event(path: &Path, ev: &InboxEvent) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建待办箱目录失败：{e}"))?;
    }
    let line = serde_json::to_string(ev).map_err(|e| format!("序列化待办事件失败：{e}"))?;
    let mut f = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| format!("打开待办箱文件失败：{e}"))?;
    writeln!(f, "{line}").map_err(|e| format!("写入待办箱失败：{e}"))
}

fn replay_events(path: &Path) -> Vec<OwnerInboxItemDto> {
    let Ok(text) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let mut items: Vec<OwnerInboxItemDto> = Vec::new();
    let mut idx_by_id: HashMap<String, usize> = HashMap::new();
    for line in text.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        let Ok(ev) = serde_json::from_str::<InboxEvent>(t) else {
            continue;
        };
        match ev {
            InboxEvent::Add { item } => {
                let id = item.id.clone();
                if let Some(&pos) = idx_by_id.get(&id) {
                    items[pos] = item;
                } else {
                    idx_by_id.insert(id, items.len());
                    items.push(item);
                }
            }
            InboxEvent::Update {
                id,
                status,
                round_id,
                summary,
                detail,
                at,
            } => {
                if let Some(&pos) = idx_by_id.get(&id) {
                    let cur = &mut items[pos];
                    cur.status = status;
                    cur.round_id = round_id;
                    if let Some(s) = summary {
                        cur.summary = s;
                    }
                    if let Some(d) = detail {
                        cur.detail = Some(d);
                    }
                    cur.updated_at = Some(at);
                }
            }
        }
    }
    items.into_iter().map(redact_item).collect()
}

// ===== 核心读写与生命周期 =====

pub(crate) fn read_inbox_at(root: &Path, step_key: &str) -> Result<Vec<OwnerInboxItemDto>, String> {
    let path = inbox_file(root, step_key)?;
    Ok(replay_events(&path))
}

pub(crate) fn add_inbox_item_at(
    root: &Path,
    input: OwnerInboxAddInput,
) -> Result<OwnerInboxItemDto, String> {
    let safe_key = sanitize_step_key(&input.step_key)?;
    if !valid_source(&input.source) {
        return Err(format!("不支持的待办来源：{}", input.source));
    }
    if !VALID_KINDS.contains(&input.kind.as_str()) {
        return Err(format!("不支持的待办类别：{}", input.kind));
    }
    let summary = clip(&redact_sensitive_text(&input.summary), SUMMARY_MAX_CHARS);
    if summary.is_empty() {
        return Err("待办内容不能为空".into());
    }
    let detail = input
        .detail
        .as_deref()
        .map(|d| clip(&redact_sensitive_text(d), DETAIL_MAX_CHARS))
        .filter(|d| !d.is_empty());

    let dir = inbox_dir(root);
    fs::create_dir_all(&dir).map_err(|e| format!("创建待办箱目录失败：{e}"))?;
    let _lock = crate::storage::lock_at(&dir.join(INBOX_LOCK_FILE))?;
    let path = inbox_file(root, &safe_key)?;
    let existing = replay_events(&path);
    let now = now_iso();

    if let Some(dk) = input.dedupe_key.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        // 新全文与补料单：只要出现过（无论 pending / in_round / done），绝不重复塞
        if matches!(input.kind.as_str(), "new_fulltext" | "rework") {
            if let Some(hit) = existing.iter().find(|it| it.dedupe_key.as_deref() == Some(dk)) {
                return Ok(hit.clone());
            }
        }
        // 上游已保存 / 核验拦下：已有待处理的同键条目时合并更新摘要与详情，不另起一条
        if let Some(hit) = existing
            .iter()
            .find(|it| it.status == "pending" && it.dedupe_key.as_deref() == Some(dk))
        {
            append_event(
                &path,
                &InboxEvent::Update {
                    id: hit.id.clone(),
                    status: "pending".into(),
                    round_id: None,
                    summary: Some(summary.clone()),
                    detail: detail.clone(),
                    at: now.clone(),
                },
            )?;
            let mut updated = hit.clone();
            updated.summary = summary;
            updated.detail = detail.or(updated.detail);
            updated.updated_at = Some(now);
            return Ok(updated);
        }
    }

    let item = OwnerInboxItemDto {
        id: new_item_id(&safe_key),
        at: now,
        step_key: safe_key,
        step_name: input.step_name.trim().to_string(),
        source: input.source,
        kind: input.kind,
        thread_id: input.thread_id.filter(|s| !s.trim().is_empty()),
        summary,
        detail,
        dedupe_key: input.dedupe_key.filter(|s| !s.trim().is_empty()),
        status: "pending".into(),
        round_id: None,
        updated_at: None,
    };
    append_event(&path, &InboxEvent::Add { item: item.clone() })?;
    Ok(item)
}

/// 开待办轮时把选中的 pending 条目标为 in_round；返回实际认领的条目
pub(crate) fn claim_inbox_items_at(
    root: &Path,
    step_key: &str,
    item_ids: &[String],
    round_id: &str,
) -> Result<Vec<OwnerInboxItemDto>, String> {
    let safe_key = sanitize_step_key(step_key)?;
    if round_id.trim().is_empty() {
        return Err("轮次编号不能为空".into());
    }
    let dir = inbox_dir(root);
    fs::create_dir_all(&dir).map_err(|e| format!("创建待办箱目录失败：{e}"))?;
    let _lock = crate::storage::lock_at(&dir.join(INBOX_LOCK_FILE))?;
    let path = inbox_file(root, &safe_key)?;
    let existing = replay_events(&path);
    let wanted: HashSet<&str> = item_ids.iter().map(String::as_str).collect();
    let now = now_iso();
    let mut claimed = Vec::new();
    for mut it in existing {
        if it.status == "pending" && (wanted.is_empty() || wanted.contains(it.id.as_str())) {
            append_event(
                &path,
                &InboxEvent::Update {
                    id: it.id.clone(),
                    status: "in_round".into(),
                    round_id: Some(round_id.to_string()),
                    summary: None,
                    detail: None,
                    at: now.clone(),
                },
            )?;
            it.status = "in_round".into();
            it.round_id = Some(round_id.to_string());
            it.updated_at = Some(now.clone());
            claimed.push(it);
        }
    }
    Ok(claimed)
}

/// 启动失败或零产出中断时，自动把本轮 in_round 条目释放回 pending（不丢件，拍板第 74 条）
pub(crate) fn release_round_at(
    root: &Path,
    step_key: &str,
    round_id: &str,
) -> Result<usize, String> {
    let safe_key = sanitize_step_key(step_key)?;
    let dir = inbox_dir(root);
    if !dir.is_dir() {
        return Ok(0);
    }
    let _lock = crate::storage::lock_at(&dir.join(INBOX_LOCK_FILE))?;
    let path = inbox_file(root, &safe_key)?;
    let existing = replay_events(&path);
    let now = now_iso();
    let mut count = 0usize;
    for it in existing {
        if it.status == "in_round" && it.round_id.as_deref() == Some(round_id) {
            append_event(
                &path,
                &InboxEvent::Update {
                    id: it.id,
                    status: "pending".into(),
                    round_id: None,
                    summary: None,
                    detail: None,
                    at: now.clone(),
                },
            )?;
            count += 1;
        }
    }
    Ok(count)
}

/// 交付或保存进项目后，把对应轮次（或该步全部 in_round）条目标为 done
pub(crate) fn complete_round_at(
    root: &Path,
    step_key: &str,
    round_id: Option<&str>,
) -> Result<usize, String> {
    let safe_key = sanitize_step_key(step_key)?;
    let dir = inbox_dir(root);
    if !dir.is_dir() {
        return Ok(0);
    }
    let _lock = crate::storage::lock_at(&dir.join(INBOX_LOCK_FILE))?;
    let path = inbox_file(root, &safe_key)?;
    let existing = replay_events(&path);
    let now = now_iso();
    let mut count = 0usize;
    for it in existing {
        let matches = match round_id {
            Some(rid) => it.status == "in_round" && it.round_id.as_deref() == Some(rid),
            None => it.status == "in_round",
        };
        if matches {
            append_event(
                &path,
                &InboxEvent::Update {
                    id: it.id,
                    status: "done".into(),
                    round_id: it.round_id,
                    summary: None,
                    detail: None,
                    at: now.clone(),
                },
            )?;
            count += 1;
        }
    }
    Ok(count)
}

// ===== 自动来源：Mesa 发现的新全文 / 上游保存 / 核验拦下 =====

fn looks_like_notes_step(step: &StepDto) -> bool {
    step.skills.iter().any(|s| s == "lit-notes")
        || step.workspace_name == "lit-notes"
        || step.name.contains("精读")
}

/// 扫描项目根 `papers/` 新到的 PDF 与 `papers/to-fetch.md` 对照，为精读负责人自动补入 `new_fulltext`（去重）
pub(crate) fn sync_new_fulltext_at(root: &Path) -> usize {
    let cfg = read_config_at(root).config;
    let Some(notes_step) = cfg.steps.iter().find(|s| looks_like_notes_step(s)) else {
        return 0;
    };
    let papers_dir = root.join("papers");
    if !papers_dir.is_dir() {
        return 0;
    }
    let to_fetch_text = fs::read_to_string(papers_dir.join("to-fetch.md")).unwrap_or_default();
    if to_fetch_text.trim().is_empty() {
        return 0;
    }
    let key = step_key_for(notes_step);
    let existing_keys: HashSet<String> = read_inbox_at(root, &key)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|i| i.dedupe_key)
        .collect();

    let Ok(entries) = fs::read_dir(&papers_dir) else {
        return 0;
    };
    let lower_fetch = to_fetch_text.to_lowercase();
    let mut added = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
        if !ext.eq_ignore_ascii_case("pdf") {
            continue;
        }
        let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let stem = path
            .file_stem()
            .and_then(|n| n.to_str())
            .unwrap_or(file_name)
            .trim();
        if stem.len() < 4 {
            continue;
        }
        // 只对在 to-fetch.md 里出现过关键词（词干前 12 字符或去掉连接符后命中）的 PDF 报新全文
        let norm_stem: String = stem
            .to_lowercase()
            .chars()
            .filter(|c| c.is_alphanumeric() || !c.is_ascii())
            .collect();
        let needle: String = norm_stem.chars().take(12).collect();
        let norm_fetch: String = lower_fetch
            .chars()
            .filter(|c| c.is_alphanumeric() || !c.is_ascii())
            .collect();
        if needle.len() < 4 || !norm_fetch.contains(&needle) {
            continue;
        }
        let dk = format!("fulltext:{}", file_name.to_lowercase());
        if existing_keys.contains(&dk) {
            continue;
        }
        if add_inbox_item_at(
            root,
            OwnerInboxAddInput {
                step_key: key.clone(),
                step_name: notes_step.name.clone(),
                source: "mesa".into(),
                kind: "new_fulltext".into(),
                thread_id: None,
                summary: format!("新到全文 PDF：{file_name}"),
                detail: Some(format!(
                    "已落盘到 papers/{file_name}，可在下一轮补读全文并更新对应笔记与引文。"
                )),
                dedupe_key: Some(dk),
            },
        )
        .is_ok()
        {
            added += 1;
        }
    }
    added
}

/// 某步保存进项目后（§7.6）：
/// 1) 将本步仍在 `in_round` 的待办标为 `done`；
/// 2) 向下游所有步骤的待办箱写入去重后的 `upstream_saved`（「上游变了：<文件>；<对下游影响>」）。
pub(crate) fn on_step_merged_at(
    root: &Path,
    workspace_name: &str,
    saved_paths: &[String],
    downstream_impact: Option<&str>,
) -> Result<usize, String> {
    let cfg = read_config_at(root).config;
    let Some(idx) = cfg
        .steps
        .iter()
        .position(|s| !s.workspace_name.is_empty() && s.workspace_name == workspace_name)
    else {
        return Ok(0);
    };
    let merged_step = &cfg.steps[idx];
    let merged_key = step_key_for(merged_step);
    let _ = complete_round_at(root, &merged_key, None);

    // 同步清理自查计数状态（本轮已保存过关）
    if let Ok(sc_path) = self_check_file(root, &merged_key) {
        let _ = fs::remove_file(sc_path);
    }

    let files_preview = if saved_paths.is_empty() {
        "已保存本步最新成果".to_string()
    } else {
        let shown: Vec<&str> = saved_paths.iter().take(4).map(String::as_str).collect();
        if saved_paths.len() > 4 {
            format!("{} 等 {} 份文件", shown.join("、"), saved_paths.len())
        } else {
            shown.join("、")
        }
    };

    let impact_clean = downstream_impact
        .map(|s| clip(&redact_sensitive_text(s), 240))
        .filter(|s| !s.is_empty());

    let summary = match &impact_clean {
        Some(imp) => format!("上游「{}」已保存：{}；{}", merged_step.name, files_preview, imp),
        None => format!("上游「{}」已保存：{}", merged_step.name, files_preview),
    };
    let detail = if saved_paths.is_empty() {
        impact_clean.clone()
    } else {
        let list = saved_paths.iter().take(12).cloned().collect::<Vec<_>>().join("\n");
        Some(match &impact_clean {
            Some(imp) => format!("变更文件：\n{list}\n\n对下游的影响：{imp}"),
            None => format!("变更文件：\n{list}"),
        })
    };

    let mut notified = 0usize;
    for down in cfg.steps.iter().skip(idx + 1) {
        let down_key = step_key_for(down);
        let res = add_inbox_item_at(
            root,
            OwnerInboxAddInput {
                step_key: down_key,
                step_name: down.name.clone(),
                source: "mesa".into(),
                kind: "upstream_saved".into(),
                thread_id: None,
                summary: summary.clone(),
                detail: detail.clone(),
                dedupe_key: Some(format!("upstream:{}", merged_step.workspace_name)),
            },
        );
        if res.is_ok() {
            notified += 1;
        }
    }
    Ok(notified)
}

/// 合并命令后台回调：自动查最新验收日志里的已保存文件清单并通知下游
pub(crate) fn on_step_merged_from_workspace(repo_path: &str, workspace_name: &str) {
    let root = Path::new(repo_path);
    if !root.is_dir() {
        return;
    }
    let cfg = read_config_at(root).config;
    let step_name = cfg
        .steps
        .iter()
        .find(|s| s.workspace_name == workspace_name)
        .map(|s| s.name.clone())
        .unwrap_or_default();
    let logs = read_acceptance_log_at(root);
    // 步骤保存进项目记的是 pipeline_merge，goal_name 形如「<工作区名> / <分支>」（workspaces.rs），按它认
    let merge_prefix = format!("{workspace_name} / ");
    let saved_paths = logs
        .iter()
        .rev()
        .find(|e| {
            (e.kind == crate::review_contract::KIND_PIPELINE_MERGE && e.goal_name.starts_with(&merge_prefix))
                || e.goal_name == step_name
                || e.goal_name == workspace_name
        })
        .map(|e| e.paths.clone())
        .unwrap_or_default();
    let _ = on_step_merged_at(root, workspace_name, &saved_paths, None);
}

// ===== 交前自查（§7.5：最多 2 次，崩溃/撞额度/手动停下不扣次） =====

fn read_self_check_state(root: &Path, step_key: &str) -> SelfCheckState {
    let Ok(path) = self_check_file(root, step_key) else {
        return SelfCheckState::default();
    };
    fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

fn write_self_check_state(root: &Path, step_key: &str, state: &SelfCheckState) -> Result<(), String> {
    let dir = inbox_dir(root);
    fs::create_dir_all(&dir).map_err(|e| format!("创建待办箱目录失败：{e}"))?;
    let path = self_check_file(root, step_key)?;
    let json = serde_json::to_string_pretty(state).map_err(|e| e.to_string())?;
    fs::write(path, json).map_err(|e| format!("保存自查状态失败：{e}"))
}

fn blocked_items_from_checks(items: &[CheckItem]) -> (Vec<OwnerSelfCheckBlockedDto>, usize) {
    let mut blocked = Vec::new();
    let mut needs_human = 0usize;
    for it in items {
        match it.status.as_str() {
            "blocked" => blocked.push(OwnerSelfCheckBlockedDto {
                id: it.id.clone(),
                title: redact_sensitive_text(&it.title),
                target_path: it.target.as_ref().map(|t| t.file.clone()),
            }),
            "needs_human" => needs_human += 1,
            _ => {}
        }
    }
    (blocked, needs_human)
}

pub(crate) fn eval_self_check_at(
    root: &Path,
    step_key: &str,
    step_name: &str,
    worktree_path: &Path,
    round_id: &str,
    exit_kind: &str,
    dry_run: bool,
) -> Result<OwnerSelfCheckEvalDto, String> {
    let safe_key = sanitize_step_key(step_key)?;
    let dir = inbox_dir(root);
    if !dry_run {
        fs::create_dir_all(&dir).map_err(|e| format!("创建待办箱目录失败：{e}"))?;
    }
    let _lock = if dry_run {
        None
    } else {
        Some(crate::storage::lock_at(&dir.join(INBOX_LOCK_FILE))?)
    };

    let mut state = read_self_check_state(root, &safe_key);
    if state.round_id != round_id {
        state = SelfCheckState {
            round_id: round_id.to_string(),
            attempt: 0,
            exhausted: false,
            updated_at: now_iso(),
        };
    }

    // 崩溃退出 / 撞额度 / 手动停下不扣自查次数（§7.5 硬约束）
    if matches!(exit_kind, "crash" | "quota" | "stopped") {
        let reason = match exit_kind {
            "crash" => "本轮异常退出，未计入交前自查次数",
            "quota" => "本轮撞到额度限制，未计入交前自查次数",
            _ => "你手动停下了本轮，未计入交前自查次数",
        };
        return Ok(OwnerSelfCheckEvalDto {
            action: "paused_no_charge".into(),
            attempt: state.attempt,
            max_attempts: MAX_SELF_CHECK_ATTEMPTS,
            blocked: Vec::new(),
            needs_human_count: 0,
            retry_prompt: None,
            summary: reason.into(),
        });
    }

    let checks = read_checks_at(worktree_path).items;
    let (blocked, needs_human_count) = blocked_items_from_checks(&checks);

    if blocked.is_empty() {
        if !dry_run {
            let _ = fs::remove_file(self_check_file(root, &safe_key)?);
        }
        let summary = if needs_human_count > 0 {
            format!("交前自查通过（另有 {needs_human_count} 条「待你判断」留给你评审）")
        } else {
            "交前自查全部通过，可以交差评审".into()
        };
        return Ok(OwnerSelfCheckEvalDto {
            action: "handback".into(),
            attempt: state.attempt,
            max_attempts: MAX_SELF_CHECK_ATTEMPTS,
            blocked,
            needs_human_count,
            retry_prompt: None,
            summary,
        });
    }

    let titles: Vec<String> = blocked
        .iter()
        .map(|b| match &b.target_path {
            Some(p) if !p.trim().is_empty() => format!("{}（{}）", b.title, p),
            _ => b.title.clone(),
        })
        .collect();

    if state.attempt < MAX_SELF_CHECK_ATTEMPTS {
        let next_attempt = state.attempt + 1;
        let retry_prompt = format!(
            "交前自查第 {}/{} 次发现以下拦下项（只改本步预期产物，不要改别的步骤文件；「待你判断」项留给人决定）：\n{}\n\n改完后请再次核对，并在结尾用固定三段（做了什么 / 要你判断的 / 对下游的影响）说明结果。",
            next_attempt,
            MAX_SELF_CHECK_ATTEMPTS,
            titles.iter().map(|t| format!("- {t}")).collect::<Vec<_>>().join("\n")
        );

        if !dry_run {
            state.attempt = next_attempt;
            state.updated_at = now_iso();
            write_self_check_state(root, &safe_key, &state)?;

            // 记录核验拦下事件到待办箱（留痕供事实计数与研究过程报告回溯）
            drop(_lock);
            let _ = add_inbox_item_at(
                root,
                OwnerInboxAddInput {
                    step_key: safe_key,
                    step_name: step_name.to_string(),
                    source: "mesa".into(),
                    kind: "verify_blocked".into(),
                    thread_id: None,
                    summary: format!(
                        "交前自查第 {} 次拦下 {} 条：{}",
                        state.attempt,
                        blocked.len(),
                        titles.first().cloned().unwrap_or_default()
                    ),
                    detail: Some(titles.join("\n")),
                    dedupe_key: Some(format!("verify:{round_id}:{}", state.attempt)),
                },
            );
        }

        return Ok(OwnerSelfCheckEvalDto {
            action: "retry".into(),
            attempt: if dry_run { state.attempt } else { next_attempt },
            max_attempts: MAX_SELF_CHECK_ATTEMPTS,
            blocked,
            needs_human_count,
            retry_prompt: Some(retry_prompt),
            summary: if dry_run {
                format!(
                    "核验拦下 {} 条，可交回「{}」自查修改（已返工 {}/{} 次）",
                    titles.len(),
                    step_name,
                    state.attempt,
                    MAX_SELF_CHECK_ATTEMPTS
                )
            } else {
                format!(
                    "交前自查拦下 {} 条，正在交回「{}」修改（第 {}/{} 次）",
                    titles.len(),
                    step_name,
                    next_attempt,
                    MAX_SELF_CHECK_ATTEMPTS
                )
            },
        });
    }

    if !dry_run {
        state.exhausted = true;
        state.updated_at = now_iso();
        write_self_check_state(root, &safe_key, &state)?;
    }
    Ok(OwnerSelfCheckEvalDto {
        action: "handback_with_blockers".into(),
        attempt: state.attempt,
        max_attempts: MAX_SELF_CHECK_ATTEMPTS,
        blocked,
        needs_human_count,
        retry_prompt: None,
        summary: format!(
            "已自动返工 {} 次仍有 {} 条核验拦下，现交由你评审决定：{}",
            MAX_SELF_CHECK_ATTEMPTS,
            titles.len(),
            titles.join("；")
        ),
    })
}

// ===== 工位事实计数（§7.9 / 拍板第 64 条：从现有记录现算，不打分、不排名） =====

pub(crate) fn compute_owner_fact_stats_at(
    root: &Path,
    step: &StepDto,
    active_ahead: u32,
) -> OwnerFactStatsDto {
    let key = step_key_for(step);
    let acceptances = read_acceptance_log_at(root);
    let rounds = read_rounds_at(root);
    let reworks = list_reworks_at(root);
    let inbox_items = read_inbox_at(root, &key).unwrap_or_default();

    let step_accepts: Vec<_> = acceptances
        .iter()
        .filter(|a| {
            a.goal_name == step.name
                || (!step.workspace_name.is_empty() && a.goal_name == step.workspace_name)
        })
        .collect();

    // 退回次数：发向本步的补料单 + 退回/批注/自查返工轮
    let rework_hits = reworks.iter().filter(|r| r.draft.to_step == step.name).count();
    let return_rounds = rounds
        .iter()
        .filter(|r| r.step == step.name && matches!(r.kind.as_str(), "rework" | "comments"))
        .count();
    let returned_count = rework_hits.max(return_rounds);

    // 原样保存次数：总保存次减去本步退回修改后再保存的次数（不小于 0）
    let accepted_total = step_accepts.len();
    let accepted_as_is = accepted_total.saturating_sub(returned_count.min(accepted_total));

    // 已交付轮次：已保存次 + 当前待审未合并的 1 轮
    let delivered_rounds = accepted_total + usize::from(active_ahead > 0);

    let verify_blocked_count = inbox_items
        .iter()
        .filter(|it| it.kind == "verify_blocked")
        .count();

    OwnerFactStatsDto {
        delivered_rounds,
        accepted_as_is,
        returned_count,
        verify_blocked_count,
    }
}

/// 汇总全项目所有步骤待办里「早于本次进程启动时刻」的未处理待办（拍板第 70 条重启确认卡数据源）
pub(crate) fn pending_inbox_before_start_at(
    root: &Path,
    steps: &[StepDto],
    process_started_at: &str,
) -> Vec<(usize, String, Vec<OwnerInboxItemDto>)> {
    let mut out = Vec::new();
    for (idx, step) in steps.iter().enumerate() {
        let key = step_key_for(step);
        let items: Vec<OwnerInboxItemDto> = read_inbox_at(root, &key)
            .unwrap_or_default()
            .into_iter()
            .filter(|it| it.status == "pending" && it.at.as_str() < process_started_at)
            .collect();
        if !items.is_empty() {
            out.push((idx, step.name.clone(), items));
        }
    }
    out
}

// ===== Tauri 命令 =====

#[tauri::command]
pub async fn owner_inbox_list(
    project_root: String,
    step_key: String,
) -> Result<Vec<OwnerInboxItemDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        let _ = sync_new_fulltext_at(&root);
        read_inbox_at(&root, &step_key)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn owner_inbox_add(
    project_root: String,
    input: OwnerInboxAddInput,
) -> Result<OwnerInboxItemDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        add_inbox_item_at(&root, input)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn owner_inbox_claim(
    project_root: String,
    step_key: String,
    item_ids: Vec<String>,
    round_id: String,
) -> Result<Vec<OwnerInboxItemDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        claim_inbox_items_at(&root, &step_key, &item_ids, &round_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn owner_inbox_release(
    project_root: String,
    step_key: String,
    round_id: String,
) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        release_round_at(&root, &step_key, &round_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn owner_self_check_eval(
    project_root: String,
    step_key: String,
    step_name: String,
    worktree_path: String,
    round_id: String,
    exit_kind: String,
    dry_run: Option<bool>,
) -> Result<OwnerSelfCheckEvalDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(expand_tilde(project_root.trim()));
        let wt = PathBuf::from(expand_tilde(worktree_path.trim()));
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        eval_self_check_at(
            &root,
            &step_key,
            &step_name,
            &wt,
            &round_id,
            &exit_kind,
            dry_run.unwrap_or(false),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projects::{write_config_at, ProjectConfigDto};

    struct TempDirGuard(PathBuf);
    impl TempDirGuard {
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn tempdir() -> Result<TempDirGuard, String> {
        use std::sync::atomic::{AtomicU64, Ordering};
        static N: AtomicU64 = AtomicU64::new(1);
        let dir = std::env::temp_dir().join(format!(
            "mesa-owner-inbox-test-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        Ok(TempDirGuard(dir))
    }

    fn sample_step(name: &str, ws: &str, skills: &[&str]) -> StepDto {
        StepDto {
            name: name.into(),
            workspace_name: ws.into(),
            brief: "test".into(),
            skills: skills.iter().map(|s| s.to_string()).collect(),
            ..Default::default()
        }
    }

    #[test]
    fn four_sources_dedupe_and_secret_redaction() {
        let tmp = tempdir().unwrap();
        let root = tmp.path();

        // 1. 来源 you（携带疑似密钥应自动脱敏）
        let a = add_inbox_item_at(
            root,
            OwnerInboxAddInput {
                step_key: "lit-notes".into(),
                step_name: "文献精读与笔记".into(),
                source: "you".into(),
                kind: "instruction".into(),
                thread_id: None,
                summary: "补读 Smith 2025，顺手别带 sk-ant-api03-secretvalue1234567890abcdef".into(),
                detail: None,
                dedupe_key: None,
            },
        )
        .unwrap();
        assert!(!a.summary.contains("secretvalue1234567890"));

        // 2. 来源 owner:<步骤>（补料单，同 dedupe_key 不重复加）
        let b1 = add_inbox_item_at(
            root,
            OwnerInboxAddInput {
                step_key: "lit-notes".into(),
                step_name: "文献精读与笔记".into(),
                source: "owner:综述大纲".into(),
                kind: "rework".into(),
                thread_id: Some("rw:1".into()),
                summary: "补读第 3 节机制篇".into(),
                detail: None,
                dedupe_key: Some("rework:rw1".into()),
            },
        )
        .unwrap();
        let b2 = add_inbox_item_at(
            root,
            OwnerInboxAddInput {
                step_key: "lit-notes".into(),
                step_name: "文献精读与笔记".into(),
                source: "owner:综述大纲".into(),
                kind: "rework".into(),
                thread_id: Some("rw:1".into()),
                summary: "补读第 3 节机制篇（重复）".into(),
                detail: None,
                dedupe_key: Some("rework:rw1".into()),
            },
        )
        .unwrap();
        assert_eq!(b1.id, b2.id);

        // 3. 来源 assistant
        let _c = add_inbox_item_at(
            root,
            OwnerInboxAddInput {
                step_key: "lit-notes".into(),
                step_name: "文献精读与笔记".into(),
                source: "assistant".into(),
                kind: "instruction".into(),
                thread_id: Some("disp:1".into()),
                summary: "把补充表格字段补齐".into(),
                detail: None,
                dedupe_key: None,
            },
        )
        .unwrap();

        // 4. 来源 mesa（同一上游两次保存合并为一条）
        let u1 = add_inbox_item_at(
            root,
            OwnerInboxAddInput {
                step_key: "lit-notes".into(),
                step_name: "文献精读与笔记".into(),
                source: "mesa".into(),
                kind: "upstream_saved".into(),
                thread_id: None,
                summary: "上游「文献检索」第 1 次保存".into(),
                detail: None,
                dedupe_key: Some("upstream:lit-search".into()),
            },
        )
        .unwrap();
        let u2 = add_inbox_item_at(
            root,
            OwnerInboxAddInput {
                step_key: "lit-notes".into(),
                step_name: "文献精读与笔记".into(),
                source: "mesa".into(),
                kind: "upstream_saved".into(),
                thread_id: None,
                summary: "上游「文献检索」第 2 次保存".into(),
                detail: None,
                dedupe_key: Some("upstream:lit-search".into()),
            },
        )
        .unwrap();
        assert_eq!(u1.id, u2.id);

        let all = read_inbox_at(root, "lit-notes").unwrap();
        assert_eq!(all.len(), 4);
        let upstream = all.iter().find(|i| i.id == u1.id).unwrap();
        assert!(upstream.summary.contains("第 2 次保存"));
    }

    #[test]
    fn claim_release_on_failure_and_complete_lifecycle() {
        let tmp = tempdir().unwrap();
        let root = tmp.path();
        let item = add_inbox_item_at(
            root,
            OwnerInboxAddInput {
                step_key: "outline".into(),
                step_name: "综述大纲".into(),
                source: "you".into(),
                kind: "instruction".into(),
                thread_id: None,
                summary: "把第 2 节拆成催化机理与稳定性".into(),
                detail: None,
                dedupe_key: None,
            },
        )
        .unwrap();

        let claimed = claim_inbox_items_at(root, "outline", &[item.id.clone()], "round-1").unwrap();
        assert_eq!(claimed.len(), 1);
        assert_eq!(claimed[0].status, "in_round");

        // 模拟启动失败 / 零产出中断 -> 自动释放回 pending
        let released = release_round_at(root, "outline", "round-1").unwrap();
        assert_eq!(released, 1);
        let after_release = read_inbox_at(root, "outline").unwrap();
        assert_eq!(after_release[0].status, "pending");
        assert_eq!(after_release[0].round_id, None);

        // 重新认领并在保存后完结
        let _ = claim_inbox_items_at(root, "outline", &[item.id.clone()], "round-2").unwrap();
        let completed = complete_round_at(root, "outline", Some("round-2")).unwrap();
        assert_eq!(completed, 1);
        let after_done = read_inbox_at(root, "outline").unwrap();
        assert_eq!(after_done[0].status, "done");
    }

    #[test]
    fn self_check_caps_at_two_and_ignores_crash_quota_stopped() {
        let tmp = tempdir().unwrap();
        let root = tmp.path();
        let wt = tmp.path().join("wt-draft");
        fs::create_dir_all(wt.join(".ccode/checks")).unwrap();
        let line1 = serde_json::json!({
            "id": "c1", "kind": "bib", "status": "blocked",
            "title": "有 2 条引用未在 references.bib 中找到",
            "checker": "mesa", "at": "2026-12-02T01:00:00Z"
        })
        .to_string();
        let line2 = serde_json::json!({
            "id": "c2", "kind": "fig", "status": "needs_human",
            "title": "图 3 来自综述，请人确认是否保留",
            "checker": "mesa", "at": "2026-12-02T01:00:00Z"
        })
        .to_string();
        fs::write(
            wt.join(".ccode/checks/draft.jsonl"),
            format!("{line1}\n{line2}\n"),
        )
        .unwrap();

        // dry_run 只读窥探不扣次
        let peek = eval_self_check_at(root, "draft", "综述初稿", &wt, "r1", "normal", true).unwrap();
        assert_eq!(peek.action, "retry");
        assert_eq!(peek.attempt, 0);

        // 崩溃 / 撞额度 / 手动停下不扣次
        for kind in ["crash", "quota", "stopped"] {
            let r = eval_self_check_at(root, "draft", "综述初稿", &wt, "r1", kind, false).unwrap();
            assert_eq!(r.action, "paused_no_charge");
            assert_eq!(r.attempt, 0);
        }

        // 第 1 次自查拦下 -> retry (1/2)
        let r1 = eval_self_check_at(root, "draft", "综述初稿", &wt, "r1", "normal", false).unwrap();
        assert_eq!(r1.action, "retry");
        assert_eq!(r1.attempt, 1);
        assert_eq!(r1.needs_human_count, 1);
        assert!(r1.retry_prompt.as_deref().unwrap().contains("有 2 条引用"));

        // 第 2 次仍拦下 -> retry (2/2)
        let r2 = eval_self_check_at(root, "draft", "综述初稿", &wt, "r1", "normal", false).unwrap();
        assert_eq!(r2.action, "retry");
        assert_eq!(r2.attempt, 2);

        // 第 3 次（两次返工后仍拦下）-> 照交并写明未改好项
        let r3 = eval_self_check_at(root, "draft", "综述初稿", &wt, "r1", "normal", false).unwrap();
        assert_eq!(r3.action, "handback_with_blockers");
        assert_eq!(r3.attempt, 2);
        assert_eq!(r3.blocked.len(), 1);
    }

    #[test]
    fn downstream_notify_and_fulltext_sync() {
        let tmp = tempdir().unwrap();
        let root = tmp.path();
        let cfg = ProjectConfigDto {
            work_mode: "research".into(),
            steps: vec![
                sample_step("文献检索与筛选", "lit-search", &["lit-search"]),
                sample_step("文献精读与笔记", "lit-notes", &["lit-notes"]),
                sample_step("综述大纲", "outline", &["review-framework"]),
            ],
            ..Default::default()
        };
        write_config_at(root, &cfg).unwrap();

        // 检索保存 -> 通知下游 2 步（精读 + 大纲），不通知自己
        let n = on_step_merged_at(
            root,
            "lit-search",
            &["papers/included.md".into(), "papers/to-fetch.md".into()],
            Some("新增 3 篇高影响因子机制论文"),
        )
        .unwrap();
        assert_eq!(n, 2);
        assert!(read_inbox_at(root, "lit-search").unwrap().is_empty());
        let notes_ibx = read_inbox_at(root, "lit-notes").unwrap();
        assert_eq!(notes_ibx.len(), 1);
        assert!(notes_ibx[0].summary.contains("新增 3 篇高影响因子机制论文"));

        // papers/ 放入匹配 to-fetch.md 的新全文 PDF -> 精读待办加 1 条且再次同步不重复
        fs::create_dir_all(root.join("papers")).unwrap();
        fs::write(
            root.join("papers/to-fetch.md"),
            "1. Smith 2025 Catalyst Stability — https://doi.org/10.1000/test\n",
        )
        .unwrap();
        fs::write(root.join("papers/Smith_2025_Catalyst_Stability.pdf"), b"%PDF-1.4").unwrap();
        assert_eq!(sync_new_fulltext_at(root), 1);
        assert_eq!(sync_new_fulltext_at(root), 0);
        assert_eq!(read_inbox_at(root, "lit-notes").unwrap().len(), 2);
    }

    #[test]
    fn merged_hook_reads_saved_files_from_pipeline_merge_fact() {
        let tmp = tempdir().unwrap();
        let root = tmp.path();
        let cfg = ProjectConfigDto {
            work_mode: "research".into(),
            steps: vec![
                sample_step("文献检索与筛选", "lit-search", &["lit-search"]),
                sample_step("文献精读与笔记", "lit-notes", &["lit-notes"]),
            ],
            ..Default::default()
        };
        write_config_at(root, &cfg).unwrap();
        // workspaces.rs 保存进项目时记的事实：goal_name =「<工作区名> / <分支>」
        crate::projects::append_acceptance_log_at(
            root,
            &crate::projects::AcceptanceLogEntry {
                goal_name: "lit-search / ws/lit-search".into(),
                kind: crate::review_contract::KIND_PIPELINE_MERGE.into(),
                paths: vec!["papers/included.md".into()],
                decided_at: crate::sessions::now_iso(),
                scene_ref: Some("ws-lit-search".into()),
                ..Default::default()
            },
        )
        .unwrap();
        on_step_merged_from_workspace(&root.to_string_lossy(), "lit-search");
        let notes = read_inbox_at(root, "lit-notes").unwrap();
        assert_eq!(notes.len(), 1);
        assert!(notes[0].summary.contains("papers/included.md"), "{}", notes[0].summary);
    }

    #[test]
    fn rejects_path_traversal_step_key() {
        assert!(sanitize_step_key("../etc/passwd").is_err());
        assert!(sanitize_step_key("a/b").is_err());
        assert!(sanitize_step_key("  ").is_err());
    }

    #[test]
    fn concurrent_claim_returns_only_remaining_pending_and_release_is_round_scoped() {
        let tmp = tempdir().unwrap();
        let root = tmp.path();
        let a = add_inbox_item_at(
            root,
            OwnerInboxAddInput {
                step_key: "lit-notes".into(),
                step_name: "精读".into(),
                source: "you".into(),
                kind: "instruction".into(),
                thread_id: None,
                summary: "补记第一篇".into(),
                detail: None,
                dedupe_key: None,
            },
        )
        .unwrap();
        let b = add_inbox_item_at(
            root,
            OwnerInboxAddInput {
                step_key: "lit-notes".into(),
                step_name: "精读".into(),
                source: "you".into(),
                kind: "instruction".into(),
                thread_id: None,
                summary: "补记第二篇".into(),
                detail: None,
                dedupe_key: None,
            },
        )
        .unwrap();

        // 第一方认领 a，第二方同时想认领 [a, b] 时只应拿到 b，第三方全为空
        let c1 = claim_inbox_items_at(root, "lit-notes", std::slice::from_ref(&a.id), "r-1").unwrap();
        assert_eq!(c1.len(), 1);
        assert_eq!(c1[0].id, a.id);

        let c2 = claim_inbox_items_at(root, "lit-notes", &[a.id.clone(), b.id.clone()], "r-2").unwrap();
        assert_eq!(c2.len(), 1);
        assert_eq!(c2[0].id, b.id);

        let c3 = claim_inbox_items_at(root, "lit-notes", &[a.id.clone(), b.id.clone()], "r-3").unwrap();
        assert!(c3.is_empty());

        // 释放 r-1 不影响 r-2 持有的 b
        assert_eq!(release_round_at(root, "lit-notes", "r-1").unwrap(), 1);
        let items = read_inbox_at(root, "lit-notes").unwrap();
        assert_eq!(items.iter().find(|x| x.id == a.id).unwrap().status, "pending");
        assert_eq!(items.iter().find(|x| x.id == b.id).unwrap().status, "in_round");
    }
}
