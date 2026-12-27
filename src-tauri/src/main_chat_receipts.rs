//! 科研主对话回执台账与随用户发言附带的脱敏状态增量（T11，验收 A24、A25）。
//!
//! 规则边界：
//! - 回执属于 Mesa 原生界面状态记录，按项目存于 `.ccode/local/main-chat-receipts.json`（处于 Git 豁免目录，不污染版本库，绝不写进任何 CLI 会话文件）；
//! - 同一事件按 `idempotency_key`（项目 + 任务 + 事件种类 + 来源版本）幂等去重，台账最多保留最近 200 条；
//! - 用户在主对话发送下一句话前，由 `main_chat_state_delta` 在锁内将未告知模型的回执压成简短的 `〔Mesa 状态〕…` 抬头，
//!   统一经 `sessions::redact_sensitive_text` 脱敏并截断后返回前端拼接，同时标记这些条目为已告知（`notified_at`），不重复附带。

use mesa_session_parse::MESA_STATE_HEAD;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Component, Path, PathBuf};

use crate::sessions;

const MAIN_CHAT_RECEIPTS_REL: &str = ".ccode/local/main-chat-receipts.json";
const ADOPTION_INVITES_REL: &str = ".ccode/local/adoption-invites.json";

/// 每个项目回执台账保留的最近条目数硬上限。
pub const MAX_MAIN_CHAT_RECEIPTS: usize = 200;
/// 每个项目保留的采纳与下一步邀请记录硬上限。
const MAX_ADOPTION_INVITES: usize = 64;
/// 额外保留最近已见幂等键环大小，防止超过 200 条后旧事件重推再次入账。
const MAX_SEEN_IDEMPOTENCY_KEYS: usize = 512;
/// 单次附带给模型的 `〔Mesa 状态〕` 增量文字字节上限（UTF-8 字符边界安全截断）。
const STATE_DELTA_CAP: usize = 4 * 1024;
/// 单次增量摘要最多展开的最近回执条数，超出部分合并记数以保持抬头简短。
const STATE_DELTA_MAX_LINES: usize = 8;
/// 默认分页读取条数。
const DEFAULT_LIST_LIMIT: usize = 50;

const ALLOWED_RECEIPT_KINDS: &[&str] = &[
    "awaiting_answer",
    "completed",
    "review_ready",
    "failed",
    "conflict",
    "unknown_status",
    "adopted",
    "adopt_partial",
    "adopt_failed",
    "action_executed",
];

const ALLOWED_SOURCE_KINDS: &[&str] = &[
    "task_block",
    "checklist",
    "workspace",
    "help",
    "action_card",
];
const ALLOWED_ADOPTION_FACT_KINDS: &[&str] = &["search", "artifacts"];
const ALLOWED_ADOPTION_HANDLED_ACTIONS: &[&str] = &["discuss", "kickoff", "later"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MainChatReceiptInputDto {
    pub idempotency_key: String,
    pub kind: String,
    pub task_label: String,
    #[serde(default)]
    pub workspace_name: Option<String>,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub run_id: Option<String>,
    pub source_kind: String,
    #[serde(default)]
    pub source_ref: Option<String>,
    pub title: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub occurred_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MainChatReceiptDto {
    pub seq: u64,
    pub idempotency_key: String,
    pub kind: String,
    pub task_label: String,
    #[serde(default)]
    pub workspace_name: Option<String>,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub run_id: Option<String>,
    pub source_kind: String,
    #[serde(default)]
    pub source_ref: Option<String>,
    pub title: String,
    #[serde(default)]
    pub summary: String,
    pub occurred_at: String,
    #[serde(default)]
    pub notified_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MainChatReceiptListDto {
    pub entries: Vec<MainChatReceiptDto>,
    pub latest_seq: u64,
    pub unnotified_count: usize,
    pub has_more: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MainChatStateDeltaDto {
    /// 脱敏后的 `〔Mesa 状态〕…` 文字块（不含 `----` 与用户原话；无未告知条目时为空串）
    pub text: String,
    /// 本次纳入并标记为已告知的回执数量
    pub count: usize,
    /// 本次覆盖到的最大序号
    pub through_seq: u64,
    /// 本次新标记为已告知的序号列表
    pub notified_seqs: Vec<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReceiptLedgerFile {
    #[serde(default)]
    next_seq: u64,
    #[serde(default)]
    entries: Vec<MainChatReceiptDto>,
    #[serde(default)]
    seen_keys: Vec<String>,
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
        if matches!(part, Component::ParentDir) {
            return Err("回执台账内部路径越界，拒绝读写".into());
        }
        path.push(part);
        if fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err("回执台账路径经过符号链接，拒绝读写".into());
        }
    }
    Ok(())
}

fn read_ledger_at(root: &Path) -> Result<ReceiptLedgerFile, String> {
    ensure_no_symlink_along(root, MAIN_CHAT_RECEIPTS_REL)?;
    let path = root.join(MAIN_CHAT_RECEIPTS_REL);
    if !path.exists() {
        return Ok(ReceiptLedgerFile {
            next_seq: 1,
            entries: Vec::new(),
            seen_keys: Vec::new(),
        });
    }
    let bytes = fs::read(&path).map_err(|e| format!("读取主对话回执台账失败: {e}"))?;
    if bytes.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(ReceiptLedgerFile {
            next_seq: 1,
            entries: Vec::new(),
            seen_keys: Vec::new(),
        });
    }
    let mut ledger: ReceiptLedgerFile = match serde_json::from_slice(&bytes) {
        Ok(parsed) => parsed,
        Err(_) => {
            let entries: Vec<MainChatReceiptDto> = serde_json::from_slice(&bytes)
                .map_err(|e| format!("解析主对话回执台账失败: {e}"))?;
            ReceiptLedgerFile {
                next_seq: 0,
                entries,
                seen_keys: Vec::new(),
            }
        }
    };
    let max_seq = ledger.entries.iter().map(|e| e.seq).max().unwrap_or(0);
    if ledger.next_seq <= max_seq {
        ledger.next_seq = max_seq + 1;
    }
    if ledger.next_seq == 0 {
        ledger.next_seq = 1;
    }
    Ok(ledger)
}

fn write_ledger_at(root: &Path, ledger: &ReceiptLedgerFile) -> Result<(), String> {
    ensure_no_symlink_along(root, MAIN_CHAT_RECEIPTS_REL)?;
    let path = root.join(MAIN_CHAT_RECEIPTS_REL);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建回执台账目录失败: {e}"))?;
    }
    let body = serde_json::to_string_pretty(ledger).map_err(|e| e.to_string())?;
    crate::profiles::atomic_write(&path, &body)
}

fn collapse_single_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn redacted_dto(entry: &MainChatReceiptDto) -> MainChatReceiptDto {
    let mut out = entry.clone();
    out.task_label = sessions::redact_sensitive_text(&out.task_label);
    out.title = sessions::redact_sensitive_text(&out.title);
    out.summary = sessions::redact_sensitive_text(&out.summary);
    out
}

/// 全文脱敏后按 `STATE_DELTA_CAP` 截断（UTF-8 字符边界对齐），参照 `handoff::redact_and_cap`。
pub(crate) fn redact_and_cap_delta(text: &str) -> String {
    let redacted = sessions::redact_sensitive_text(text);
    if redacted.len() <= STATE_DELTA_CAP {
        return redacted;
    }
    let marker = "\n…（更多状态更新已截断）";
    let budget = STATE_DELTA_CAP.saturating_sub(marker.len());
    let cut = redacted
        .char_indices()
        .map(|(i, _)| i)
        .take_while(|i| *i <= budget)
        .last()
        .unwrap_or(0);
    format!("{}{marker}", redacted[..cut].trim_end())
}

fn receipt_kind_tag<'a>(kind: &'a str, title: &str) -> &'a str {
    match kind {
        "awaiting_answer" => "等你回答",
        "completed" => "完成",
        "review_ready" => "待审阅",
        "failed" => {
            if title.contains("已停止") {
                "已停止"
            } else {
                "失败"
            }
        }
        "conflict" => "有冲突",
        "unknown_status" => "状态未知",
        "adopted" => "已保存",
        "adopt_partial" => "登记未完",
        "adopt_failed" => "未保存",
        "action_executed" => "已执行操作",
        _ => "进展",
    }
}

fn format_receipt_delta_line(entry: &MainChatReceiptDto) -> String {
    let tag = receipt_kind_tag(&entry.kind, &entry.title);
    let task = collapse_single_line(&entry.task_label);
    let title = collapse_single_line(&entry.title);
    let summary = collapse_single_line(&entry.summary);

    let detail = match (title.is_empty(), summary.is_empty()) {
        (false, false) => {
            if summary.contains(&title) {
                summary
            } else if title.contains(&summary) {
                title
            } else {
                format!("{title}（{summary}）")
            }
        }
        (false, true) => title,
        (true, false) => summary,
        (true, true) => String::from("状态已更新"),
    };

    if task.is_empty() || detail.starts_with(&format!("「{task}」")) || detail.starts_with(&task)
    {
        format!("- [{tag}] {detail}")
    } else {
        format!("- [{tag}] {task}：{detail}")
    }
}

fn render_state_delta_block(selected: &[&MainChatReceiptDto]) -> String {
    if selected.is_empty() {
        return String::new();
    }
    let mut lines = Vec::with_capacity(selected.len().min(STATE_DELTA_MAX_LINES) + 2);
    lines.push(format!(
        "{MESA_STATE_HEAD}自上一条消息以来，项目有以下本地进展（按 ---- 下方用户本轮指示回应，无需逐条复述）："
    ));
    let omitted = selected.len().saturating_sub(STATE_DELTA_MAX_LINES);
    if omitted > 0 {
        lines.push(format!("- …另有 {omitted} 条更早状态记录已合并省略"));
    }
    for entry in selected.iter().skip(omitted) {
        lines.push(format_receipt_delta_line(entry));
    }
    redact_and_cap_delta(&lines.join("\n"))
}

pub(crate) fn record_main_chat_receipts_at(
    root: &Path,
    items: Vec<MainChatReceiptInputDto>,
) -> Result<Vec<MainChatReceiptDto>, String> {
    if items.is_empty() {
        return Ok(Vec::new());
    }
    let _guard = crate::projects::project_config_lock(root)?;
    let mut ledger = read_ledger_at(root)?;

    let mut known_keys: HashSet<String> = ledger
        .entries
        .iter()
        .map(|e| e.idempotency_key.clone())
        .chain(ledger.seen_keys.iter().cloned())
        .collect();

    let now = sessions::now_iso();
    let mut added = Vec::new();

    for raw in items {
        let idem = raw.idempotency_key.trim().to_string();
        if idem.is_empty() {
            return Err("回执幂等键不能为空".into());
        }
        let kind = raw.kind.trim();
        if !ALLOWED_RECEIPT_KINDS.contains(&kind) {
            return Err(format!("不支持的回执事件种类: {kind}"));
        }
        let source_kind = raw.source_kind.trim();
        if !ALLOWED_SOURCE_KINDS.contains(&source_kind) {
            return Err(format!("不支持的回执来源类型: {source_kind}"));
        }
        if known_keys.contains(&idem) {
            continue;
        }
        known_keys.insert(idem.clone());
        ledger.seen_keys.push(idem.clone());

        let seq = ledger.next_seq;
        ledger.next_seq += 1;

        let occurred_at = raw
            .occurred_at
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| now.clone());

        let entry = MainChatReceiptDto {
            seq,
            idempotency_key: idem,
            kind: kind.to_string(),
            task_label: sessions::redact_sensitive_text(raw.task_label.trim()),
            workspace_name: raw
                .workspace_name
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            worktree_path: raw
                .worktree_path
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            run_id: raw
                .run_id
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            source_kind: source_kind.to_string(),
            source_ref: raw
                .source_ref
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            title: sessions::redact_sensitive_text(raw.title.trim()),
            summary: sessions::redact_sensitive_text(raw.summary.trim()),
            occurred_at,
            notified_at: None,
        };
        ledger.entries.push(entry.clone());
        added.push(redacted_dto(&entry));
    }

    if added.is_empty() {
        return Ok(Vec::new());
    }

    if ledger.entries.len() > MAX_MAIN_CHAT_RECEIPTS {
        let drop_count = ledger.entries.len() - MAX_MAIN_CHAT_RECEIPTS;
        ledger.entries.drain(0..drop_count);
    }
    if ledger.seen_keys.len() > MAX_SEEN_IDEMPOTENCY_KEYS {
        let drop_count = ledger.seen_keys.len() - MAX_SEEN_IDEMPOTENCY_KEYS;
        ledger.seen_keys.drain(0..drop_count);
    }

    write_ledger_at(root, &ledger)?;
    Ok(added)
}

pub(crate) fn list_main_chat_receipts_at(
    root: &Path,
    after_seq: Option<u64>,
    limit: Option<usize>,
) -> Result<MainChatReceiptListDto, String> {
    let _guard = crate::projects::project_config_lock(root)?;
    let ledger = read_ledger_at(root)?;
    let latest_seq = ledger.entries.last().map(|e| e.seq).unwrap_or(0);
    let unnotified_count = ledger
        .entries
        .iter()
        .filter(|e| e.notified_at.is_none())
        .count();
    let cap = limit
        .unwrap_or(DEFAULT_LIST_LIMIT)
        .clamp(1, MAX_MAIN_CHAT_RECEIPTS);

    let (slice, has_more): (Vec<MainChatReceiptDto>, bool) = if let Some(after) = after_seq {
        let filtered: Vec<&MainChatReceiptDto> =
            ledger.entries.iter().filter(|e| e.seq > after).collect();
        let more = filtered.len() > cap;
        let items = filtered
            .into_iter()
            .take(cap)
            .map(redacted_dto)
            .collect();
        (items, more)
    } else {
        let total = ledger.entries.len();
        let start = total.saturating_sub(cap);
        let items = ledger.entries[start..]
            .iter()
            .map(redacted_dto)
            .collect();
        (items, start > 0)
    };

    Ok(MainChatReceiptListDto {
        entries: slice,
        latest_seq,
        unnotified_count,
        has_more,
    })
}

pub(crate) fn main_chat_state_delta_at(
    root: &Path,
    until_seq: Option<u64>,
) -> Result<MainChatStateDeltaDto, String> {
    let _guard = crate::projects::project_config_lock(root)?;
    let mut ledger = read_ledger_at(root)?;
    let latest_seq = ledger.entries.last().map(|e| e.seq).unwrap_or(0);

    let selected_indices: Vec<usize> = ledger
        .entries
        .iter()
        .enumerate()
        .filter(|(_, e)| {
            e.notified_at.is_none() && until_seq.map_or(true, |bound| e.seq <= bound)
        })
        .map(|(idx, _)| idx)
        .collect();

    if selected_indices.is_empty() {
        return Ok(MainChatStateDeltaDto {
            text: String::new(),
            count: 0,
            through_seq: until_seq.map_or(latest_seq, |u| u.min(latest_seq)),
            notified_seqs: Vec::new(),
        });
    }

    let selected_refs: Vec<&MainChatReceiptDto> = selected_indices
        .iter()
        .map(|&idx| &ledger.entries[idx])
        .collect();
    let text = render_state_delta_block(&selected_refs);
    let now = sessions::now_iso();
    let mut notified_seqs = Vec::with_capacity(selected_indices.len());
    let mut through_seq = 0;

    for idx in selected_indices {
        let entry = &mut ledger.entries[idx];
        entry.notified_at = Some(now.clone());
        notified_seqs.push(entry.seq);
        if entry.seq > through_seq {
            through_seq = entry.seq;
        }
    }

    write_ledger_at(root, &ledger)?;
    Ok(MainChatStateDeltaDto {
        text,
        count: notified_seqs.len(),
        through_seq,
        notified_seqs,
    })
}

/// 按幂等键去重写入主对话回执台账，仅返回本次新增的回执列表。
#[tauri::command]
pub async fn record_main_chat_receipts(
    project_root: String,
    items: Vec<MainChatReceiptInputDto>,
) -> Result<Vec<MainChatReceiptDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = resolve_project_root(&project_root)?;
        record_main_chat_receipts_at(&root, items)
    })
    .await
    .map_err(|e| format!("记录主对话回执失败: {e}"))?
}

/// 按序号或最近分页读取项目主对话回执台账。
#[tauri::command]
pub async fn list_main_chat_receipts(
    project_root: String,
    after_seq: Option<u64>,
    limit: Option<usize>,
) -> Result<MainChatReceiptListDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = resolve_project_root(&project_root)?;
        list_main_chat_receipts_at(&root, after_seq, limit)
    })
    .await
    .map_err(|e| format!("读取主对话回执失败: {e}"))?
}

/// 生成随用户下一句附带的脱敏 `〔Mesa 状态〕` 增量文字，并将已涵盖条目标记为已告知。
#[tauri::command]
pub async fn main_chat_state_delta(
    project_root: String,
    until_seq: Option<u64>,
) -> Result<MainChatStateDeltaDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = resolve_project_root(&project_root)?;
        main_chat_state_delta_at(&root, until_seq)
    })
    .await
    .map_err(|e| format!("生成主对话状态增量失败: {e}"))?
}

// ===== T13 采纳成功正式版本与 S11 下一步邀请持久化（.ccode/local/adoption-invites.json） =====

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AdoptionSavedFactsDto {
    pub kind: String,
    #[serde(default)]
    pub included_count: Option<u64>,
    #[serde(default)]
    pub fulltext_count: Option<u64>,
    #[serde(default)]
    pub abstract_only_count: Option<u64>,
    #[serde(default)]
    pub missing_fulltext_count: Option<u64>,
    #[serde(default)]
    pub abstract_only_titles: Vec<String>,
    #[serde(default)]
    pub artifact_facts: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AdoptionInviteInputDto {
    pub invite_id: String,
    pub version_id: String,
    #[serde(default)]
    pub version_number: Option<u32>,
    #[serde(default)]
    pub saved_at: Option<String>,
    pub saved_step_name: String,
    #[serde(default)]
    pub saved_workspace_name: Option<String>,
    #[serde(default)]
    pub next_step_name: Option<String>,
    #[serde(default)]
    pub next_workspace_name: Option<String>,
    pub facts: AdoptionSavedFactsDto,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AdoptionInviteDto {
    pub invite_id: String,
    pub version_id: String,
    #[serde(default)]
    pub version_number: Option<u32>,
    pub saved_at: String,
    pub saved_step_name: String,
    #[serde(default)]
    pub saved_workspace_name: Option<String>,
    #[serde(default)]
    pub next_step_name: Option<String>,
    #[serde(default)]
    pub next_workspace_name: Option<String>,
    pub facts: AdoptionSavedFactsDto,
    #[serde(default)]
    pub handled_action: Option<String>,
    #[serde(default)]
    pub handled_at: Option<String>,
}

impl AdoptionInviteDto {
    pub(crate) fn formal_result_version(&self) -> String {
        match self.version_number.filter(|v| *v >= 1) {
            Some(v) => format!("v{v} · {}", self.version_id),
            None => self.version_id.clone(),
        }
    }

    pub(crate) fn format_upstream_scope(&self) -> String {
        if self.facts.kind == "search" && self.facts.included_count.unwrap_or(0) > 0 {
            let inc = self.facts.included_count.unwrap_or(0);
            let ft = self.facts.fulltext_count.unwrap_or(0);
            let abs = self.facts.abstract_only_count.unwrap_or(0);
            let mut scope = format!("正式版本已保存：纳入 {inc} 篇，其中 {ft} 篇有全文");
            if abs > 0 {
                scope.push_str(&format!(
                    "、{abs} 篇仅摘要；以下 {abs} 篇只有摘要，只能引用摘要层面的结论"
                ));
                if !self.facts.abstract_only_titles.is_empty() {
                    scope.push_str(&format!("（{}）", self.facts.abstract_only_titles.join("；")));
                }
            }
            return scope;
        }
        if !self.facts.artifact_facts.is_empty() {
            return format!("正式版本已保存：{}", self.facts.artifact_facts.join("；"));
        }
        "正式版本已保存进项目".into()
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AdoptionInviteLedgerFile {
    #[serde(default)]
    entries: Vec<AdoptionInviteDto>,
}

fn read_invites_at(root: &Path) -> Result<AdoptionInviteLedgerFile, String> {
    ensure_no_symlink_along(root, ADOPTION_INVITES_REL)?;
    let path = root.join(ADOPTION_INVITES_REL);
    if !path.exists() {
        return Ok(AdoptionInviteLedgerFile::default());
    }
    let bytes = fs::read(&path).map_err(|e| format!("读取下一步邀请记录失败: {e}"))?;
    if bytes.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(AdoptionInviteLedgerFile::default());
    }
    serde_json::from_slice(&bytes).map_err(|e| format!("解析下一步邀请记录失败: {e}"))
}

fn write_invites_at(root: &Path, ledger: &AdoptionInviteLedgerFile) -> Result<(), String> {
    ensure_no_symlink_along(root, ADOPTION_INVITES_REL)?;
    let path = root.join(ADOPTION_INVITES_REL);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建下一步邀请记录目录失败: {e}"))?;
    }
    let body = serde_json::to_string_pretty(ledger).map_err(|e| e.to_string())?;
    crate::profiles::atomic_write(&path, &body)
}

fn redact_invite_dto(entry: &AdoptionInviteDto) -> AdoptionInviteDto {
    let mut out = entry.clone();
    out.saved_step_name = sessions::redact_sensitive_text(&out.saved_step_name);
    out.next_step_name = out
        .next_step_name
        .as_deref()
        .map(sessions::redact_sensitive_text);
    out.facts.abstract_only_titles = out
        .facts
        .abstract_only_titles
        .iter()
        .map(|t| sessions::redact_sensitive_text(t))
        .collect();
    out.facts.artifact_facts = out
        .facts
        .artifact_facts
        .iter()
        .map(|t| sessions::redact_sensitive_text(t))
        .collect();
    out
}

pub(crate) fn record_adoption_invite_at(
    root: &Path,
    raw: AdoptionInviteInputDto,
) -> Result<AdoptionInviteDto, String> {
    let invite_id = raw.invite_id.trim().to_string();
    if invite_id.is_empty() {
        return Err("下一步邀请标识不能为空".into());
    }
    let version_id = raw.version_id.trim().to_string();
    if version_id.is_empty() {
        return Err("正式版本号不能为空".into());
    }
    let saved_step_name = raw.saved_step_name.trim().to_string();
    if saved_step_name.is_empty() {
        return Err("已保存步骤名不能为空".into());
    }
    let fact_kind = raw.facts.kind.trim();
    if !ALLOWED_ADOPTION_FACT_KINDS.contains(&fact_kind) {
        return Err(format!("不支持的成果事实类型: {fact_kind}"));
    }

    let _guard = crate::projects::project_config_lock(root)?;
    let mut ledger = read_invites_at(root)?;
    if let Some(existing) = ledger.entries.iter().find(|e| e.invite_id == invite_id) {
        return Ok(redact_invite_dto(existing));
    }

    let now = sessions::now_iso();
    let saved_at = raw
        .saved_at
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or(now);

    let entry = AdoptionInviteDto {
        invite_id,
        version_id,
        version_number: raw.version_number.filter(|v| *v >= 1),
        saved_at,
        saved_step_name: sessions::redact_sensitive_text(&saved_step_name),
        saved_workspace_name: raw
            .saved_workspace_name
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        next_step_name: raw
            .next_step_name
            .map(|s| sessions::redact_sensitive_text(s.trim()))
            .filter(|s| !s.is_empty()),
        next_workspace_name: raw
            .next_workspace_name
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        facts: AdoptionSavedFactsDto {
            kind: fact_kind.to_string(),
            included_count: raw.facts.included_count,
            fulltext_count: raw.facts.fulltext_count,
            abstract_only_count: raw.facts.abstract_only_count,
            missing_fulltext_count: raw.facts.missing_fulltext_count,
            abstract_only_titles: raw
                .facts
                .abstract_only_titles
                .into_iter()
                .map(|t| sessions::redact_sensitive_text(t.trim()))
                .filter(|t| !t.is_empty())
                .collect(),
            artifact_facts: raw
                .facts
                .artifact_facts
                .into_iter()
                .map(|t| sessions::redact_sensitive_text(t.trim()))
                .filter(|t| !t.is_empty())
                .collect(),
        },
        handled_action: None,
        handled_at: None,
    };

    ledger.entries.push(entry.clone());
    if ledger.entries.len() > MAX_ADOPTION_INVITES {
        let drop_count = ledger.entries.len() - MAX_ADOPTION_INVITES;
        ledger.entries.drain(0..drop_count);
    }
    write_invites_at(root, &ledger)?;
    Ok(redact_invite_dto(&entry))
}

pub(crate) fn get_active_adoption_invite_at(
    root: &Path,
) -> Result<Option<AdoptionInviteDto>, String> {
    let _guard = crate::projects::project_config_lock(root)?;
    let ledger = read_invites_at(root)?;
    let Some(latest) = ledger.entries.last() else {
        return Ok(None);
    };
    // 没有下一步的（流程最后一步）也给：能不能接投稿返修由界面按项目现在的步骤判断
    Ok(latest.handled_action.is_none().then(|| redact_invite_dto(latest)))
}

pub(crate) fn resolve_adoption_invite_at(
    root: &Path,
    invite_id: &str,
    action: &str,
) -> Result<Option<AdoptionInviteDto>, String> {
    let clean_id = invite_id.trim();
    if clean_id.is_empty() {
        return Err("下一步邀请标识不能为空".into());
    }
    let clean_action = action.trim();
    if !ALLOWED_ADOPTION_HANDLED_ACTIONS.contains(&clean_action) {
        return Err(format!("不支持的邀请处理动作: {clean_action}"));
    }
    let _guard = crate::projects::project_config_lock(root)?;
    let mut ledger = read_invites_at(root)?;
    let Some(entry) = ledger
        .entries
        .iter_mut()
        .rev()
        .find(|e| e.invite_id == clean_id)
    else {
        return Ok(None);
    };
    if entry.handled_action.is_none() {
        entry.handled_action = Some(clean_action.to_string());
        entry.handled_at = Some(sessions::now_iso());
        let cloned = redact_invite_dto(entry);
        write_invites_at(root, &ledger)?;
        return Ok(Some(cloned));
    }
    Ok(Some(redact_invite_dto(entry)))
}

pub(crate) fn latest_adoption_for_step_at(
    root: &Path,
    step_name: &str,
    workspace_name: &str,
) -> Option<AdoptionInviteDto> {
    let ledger = read_invites_at(root).ok()?;
    ledger
        .entries
        .iter()
        .rev()
        .find(|e| {
            e.saved_step_name == step_name
                || (!workspace_name.is_empty()
                    && e.saved_workspace_name.as_deref() == Some(workspace_name))
        })
        .map(redact_invite_dto)
}

#[tauri::command]
pub async fn record_adoption_invite(
    project_root: String,
    invite: AdoptionInviteInputDto,
) -> Result<AdoptionInviteDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = resolve_project_root(&project_root)?;
        record_adoption_invite_at(&root, invite)
    })
    .await
    .map_err(|e| format!("记录下一步邀请失败: {e}"))?
}

#[tauri::command]
pub async fn get_active_adoption_invite(
    project_root: String,
) -> Result<Option<AdoptionInviteDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = resolve_project_root(&project_root)?;
        get_active_adoption_invite_at(&root)
    })
    .await
    .map_err(|e| format!("读取下一步邀请失败: {e}"))?
}

#[tauri::command]
pub async fn resolve_adoption_invite(
    project_root: String,
    invite_id: String,
    action: String,
) -> Result<Option<AdoptionInviteDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = resolve_project_root(&project_root)?;
        resolve_adoption_invite_at(&root, &invite_id, &action)
    })
    .await
    .map_err(|e| format!("更新下一步邀请处理状态失败: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

    /// 共读 tests/fixtures/mesa-state-prompts.json：前端 stripMesaStatePrompt 同口径
    #[test]
    fn state_head_strip_matches_frontend_fixture() {
        #[derive(Deserialize)]
        struct Case {
            name: String,
            text: String,
            said: String,
        }
        let cases: Vec<Case> =
            serde_json::from_str(include_str!("../../tests/fixtures/mesa-state-prompts.json"))
                .unwrap();
        assert!(!cases.is_empty());
        for c in cases {
            assert_eq!(
                mesa_session_parse::strip_mesa_launch_pack(&c.text),
                c.said,
                "{}",
                c.name
            );
        }
    }

    fn temp_project_dir(tag: &str) -> PathBuf {
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "mesa-t11-receipts-{tag}-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join(".ccode")).expect("创建临时项目目录失败");
        dir
    }

    fn sample_input(
        idem: &str,
        kind: &str,
        task_label: &str,
        title: &str,
        summary: &str,
    ) -> MainChatReceiptInputDto {
        MainChatReceiptInputDto {
            idempotency_key: idem.to_string(),
            kind: kind.to_string(),
            task_label: task_label.to_string(),
            workspace_name: Some("lit-search".into()),
            worktree_path: Some("/tmp/wt/lit-search".into()),
            run_id: Some("run-1".into()),
            source_kind: "task_block".into(),
            source_ref: Some("/tmp/wt/lit-search".into()),
            title: title.to_string(),
            summary: summary.to_string(),
            occurred_at: Some("2026-12-16T04:00:00Z".into()),
        }
    }

    #[test]
    fn record_receipts_deduplicates_by_idempotency_key_within_and_across_calls() {
        let dir = temp_project_dir("dedup");
        let first_batch = vec![
            sample_input(
                "proj::lit-search::awaiting_answer::help:q1",
                "awaiting_answer",
                "文献检索",
                "「文献检索」有 1 个问题等你回答",
                "是否纳入未报告测试时长的短期实验？",
            ),
            // 同批次重复推送同一幂等键
            sample_input(
                "proj::lit-search::awaiting_answer::help:q1",
                "awaiting_answer",
                "文献检索",
                "「文献检索」有 1 个问题等你回答（重复推送）",
                "重复内容不应再次入账",
            ),
            sample_input(
                "proj::lit-search::review_ready::run:run-1:done",
                "review_ready",
                "文献检索",
                "「文献检索」执行完成 · 待审阅",
                "已生成纳入清单与检索报告",
            ),
        ];

        let added1 = record_main_chat_receipts_at(&dir, first_batch).unwrap();
        assert_eq!(added1.len(), 2, "同批次重复幂等键只应入账 1 条");
        assert_eq!(added1[0].seq, 1);
        assert_eq!(added1[1].seq, 2);

        // 第二次跨调用重复推送相同事件：应返回空数组且序号不推进
        let added2 = record_main_chat_receipts_at(
            &dir,
            vec![
                sample_input(
                    "proj::lit-search::awaiting_answer::help:q1",
                    "awaiting_answer",
                    "文献检索",
                    "重复 help",
                    "",
                ),
                sample_input(
                    "proj::lit-search::review_ready::run:run-1:done",
                    "review_ready",
                    "文献检索",
                    "重复完成",
                    "",
                ),
            ],
        )
        .unwrap();
        assert!(added2.is_empty(), "已入账事件重复推送不得产生新回执");

        let listed = list_main_chat_receipts_at(&dir, None, Some(50)).unwrap();
        assert_eq!(listed.entries.len(), 2);
        assert_eq!(listed.latest_seq, 2);
        assert_eq!(listed.unnotified_count, 2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ledger_retains_at_most_latest_200_entries_and_supports_after_seq_listing() {
        let dir = temp_project_dir("cap200");
        let batch: Vec<MainChatReceiptInputDto> = (1..=245)
            .map(|i| {
                sample_input(
                    &format!("proj::step::completed::v{i}"),
                    "completed",
                    "文献检索",
                    &format!("阶段结果 #{i}"),
                    &format!("第 {i} 次批次完成"),
                )
            })
            .collect();

        let added = record_main_chat_receipts_at(&dir, batch).unwrap();
        assert_eq!(added.len(), 245);

        let all = list_main_chat_receipts_at(&dir, None, Some(200)).unwrap();
        assert_eq!(all.entries.len(), MAX_MAIN_CHAT_RECEIPTS);
        assert_eq!(all.entries.first().unwrap().seq, 46);
        assert_eq!(all.entries.last().unwrap().seq, 245);
        assert_eq!(all.latest_seq, 245);
        assert!(!all.has_more);

        // 即使第 10 条已滑出 200 条展示窗口，仍在最近 seen_keys 环内，重推也不得回魂重复入账
        let replay_old = record_main_chat_receipts_at(
            &dir,
            vec![sample_input(
                "proj::step::completed::v10",
                "completed",
                "文献检索",
                "旧事件重放",
                "",
            )],
        )
        .unwrap();
        assert!(replay_old.is_empty());

        let page_after = list_main_chat_receipts_at(&dir, Some(240), Some(3)).unwrap();
        assert_eq!(
            page_after.entries.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![241, 242, 243]
        );
        assert!(page_after.has_more);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn state_delta_redacts_secret_tokens_even_from_raw_seeded_ledger() {
        let dir = temp_project_dir("redact");
        let raw_openai_tok = "sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz123456";
        let raw_gh_tok = "ghp_1234567890abcdef1234567890abcdef1234";

        // 1) 直接在磁盘桩入含明文 token 的回执 JSON（验证 main_chat_state_delta 出站前必过脱敏）
        let ledger_path = dir.join(MAIN_CHAT_RECEIPTS_REL);
        fs::create_dir_all(ledger_path.parent().unwrap()).unwrap();
        let seeded = serde_json::json!({
            "nextSeq": 2,
            "entries": [{
                "seq": 1,
                "idempotencyKey": "proj::exp::failed::run-secret",
                "kind": "failed",
                "taskLabel": "检索接口测试",
                "workspaceName": "lit-search",
                "worktreePath": "/tmp/wt/lit-search",
                "runId": "run-secret",
                "sourceKind": "task_block",
                "sourceRef": null,
                "title": "「检索接口测试」失败",
                "summary": format!("上游网关鉴权报错 Authorization: Bearer {raw_openai_tok}"),
                "occurredAt": "2026-12-16T04:10:00Z",
                "notifiedAt": null
            }],
            "seenKeys": ["proj::exp::failed::run-secret"]
        });
        fs::write(&ledger_path, serde_json::to_string_pretty(&seeded).unwrap()).unwrap();

        // 2) 再经命令写入另一条带 GitHub PAT 样式串的回执
        record_main_chat_receipts_at(
            &dir,
            vec![sample_input(
                "proj::exp::failed::run-gh",
                "failed",
                "仓库拉取",
                "「仓库拉取」已停止",
                &format!("远端凭据 {raw_gh_tok} 已失效，进程退出码 128"),
            )],
        )
        .unwrap();

        let listed = list_main_chat_receipts_at(&dir, None, Some(10)).unwrap();
        for item in &listed.entries {
            assert!(!item.summary.contains(raw_openai_tok), "列表 DTO 不得泄露明文 token");
            assert!(!item.summary.contains(raw_gh_tok), "列表 DTO 不得泄露明文 GitHub token");
        }

        let delta = main_chat_state_delta_at(&dir, None).unwrap();
        assert_eq!(delta.count, 2);
        assert!(delta.text.starts_with(MESA_STATE_HEAD));
        assert!(
            !delta.text.contains(raw_openai_tok),
            "增量文字必须遮掉 OpenAI token: {}",
            delta.text
        );
        assert!(
            !delta.text.contains(raw_gh_tok),
            "增量文字必须遮掉 GitHub token: {}",
            delta.text
        );
        assert!(
            delta.text.contains("[已隐藏密钥"),
            "脱敏后应保留打码标记: {}",
            delta.text
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn state_delta_marks_entries_notified_and_never_repeats_them() {
        let dir = temp_project_dir("notified");
        record_main_chat_receipts_at(
            &dir,
            vec![
                sample_input(
                    "proj::lit-search::awaiting_answer::help:q1",
                    "awaiting_answer",
                    "文献检索",
                    "有 1 个问题等你回答",
                    "是否排除纯 DFT 计算无实验验证的文献？",
                ),
                sample_input(
                    "proj::lit-search::completed::run:r1",
                    "completed",
                    "文献检索",
                    "检索执行完成",
                    "共筛出 96 篇纳入与 12 篇待定",
                ),
                sample_input(
                    "proj::lit-notes::unknown_status::run:r2",
                    "unknown_status",
                    "文献精读",
                    "状态未知 · 可核对",
                    "未检测到存活进程与退出码凭据",
                ),
            ],
        )
        .unwrap();

        // 先按 until_seq = 2 消费前两条
        let delta1 = main_chat_state_delta_at(&dir, Some(2)).unwrap();
        assert_eq!(delta1.count, 2);
        assert_eq!(delta1.through_seq, 2);
        assert_eq!(delta1.notified_seqs, vec![1, 2]);
        assert!(delta1.text.contains("[等你回答]"));
        assert!(delta1.text.contains("[完成]"));
        assert!(!delta1.text.contains("[状态未知]"));

        // 再次取 until_seq = 2：已告知的不重复返回
        let delta1_repeat = main_chat_state_delta_at(&dir, Some(2)).unwrap();
        assert_eq!(delta1_repeat.count, 0);
        assert_eq!(delta1_repeat.text, "");

        // 下一句不限 until_seq：仅附带尚未告知的第 3 条
        let delta2 = main_chat_state_delta_at(&dir, None).unwrap();
        assert_eq!(delta2.count, 1);
        assert_eq!(delta2.notified_seqs, vec![3]);
        assert!(delta2.text.contains("[状态未知]"));
        assert!(!delta2.text.contains("[等你回答]"));

        // 全部告知后再次调用返回空串
        let delta3 = main_chat_state_delta_at(&dir, None).unwrap();
        assert_eq!(delta3.count, 0);
        assert!(delta3.text.is_empty());

        // 与会话标题清洗函数交叉比对：拼上 ---- 与用户原话后，strip_mesa_launch_pack 精确还原用户原话
        let composed = format!("{}\n----\n请先帮我核对文献精读的状态", delta2.text);
        assert_eq!(
            mesa_session_parse::strip_mesa_launch_pack(&composed),
            "请先帮我核对文献精读的状态"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn t13_adoption_receipt_kinds_and_persistent_invite_lifecycle() {
        let dir = temp_project_dir("t13-adopt");
        let added = record_main_chat_receipts_at(
            &dir,
            vec![
                sample_input(
                    "proj::ws:lit-search::adopt_failed::fail:verify_blocked:t1",
                    "adopt_failed",
                    "文献检索",
                    "「文献检索」未保存进项目（核验阻断）",
                    "候选存在阻塞项，未写入项目",
                ),
                sample_input(
                    "proj::ws:lit-search::adopt_partial::partial:abc12345:ledger",
                    "adopt_partial",
                    "文献检索",
                    "「文献检索」文件已进入项目，验收记录未写下",
                    "Git 已合入，验收台账未写下，可点击补记验收记录重试",
                ),
                sample_input(
                    "proj::ws:lit-search::adopted::ver:abc12345",
                    "adopted",
                    "文献检索",
                    "「文献检索」已保存 · v2 · abc12345",
                    "纳入 104 篇，其中 102 篇有全文、2 篇仅摘要",
                ),
            ],
        )
        .unwrap();
        assert_eq!(added.len(), 3);
        let delta = main_chat_state_delta_at(&dir, None).unwrap();
        assert!(delta.text.contains("[未保存]"), "{}", delta.text);
        assert!(delta.text.contains("[登记未完]"), "{}", delta.text);
        assert!(delta.text.contains("[已保存]"), "{}", delta.text);

        let inv = record_adoption_invite_at(
            &dir,
            AdoptionInviteInputDto {
                invite_id: "文献检索::abc1234567890".into(),
                version_id: "abc1234567890".into(),
                version_number: Some(2),
                saved_at: Some("2026-12-16T07:00:00Z".into()),
                saved_step_name: "文献检索".into(),
                saved_workspace_name: Some("lit-search".into()),
                next_step_name: Some("文献精读".into()),
                next_workspace_name: Some("lit-notes".into()),
                facts: AdoptionSavedFactsDto {
                    kind: "search".into(),
                    included_count: Some(104),
                    fulltext_count: Some(102),
                    abstract_only_count: Some(2),
                    missing_fulltext_count: Some(0),
                    abstract_only_titles: vec![
                        "Operando NiFe LDH durability".into(),
                        "Industrial alkaline HER degradation".into(),
                    ],
                    artifact_facts: Vec::new(),
                },
            },
        )
        .unwrap();
        assert_eq!(inv.formal_result_version(), "v2 · abc1234567890");
        assert!(inv.format_upstream_scope().contains("只能引用摘要层面的结论"));

        // 关窗重开（重新读取磁盘）：邀请仍在且内容一致
        let active = get_active_adoption_invite_at(&dir).unwrap().unwrap();
        assert_eq!(active.invite_id, "文献检索::abc1234567890");
        assert_eq!(active.facts.included_count, Some(104));
        assert_eq!(active.facts.abstract_only_titles.len(), 2);

        // 用户点「稍后」标记已处理后，再次读取不再弹出；重复记录同一 invite_id 也不重置已处理状态
        let resolved = resolve_adoption_invite_at(&dir, &active.invite_id, "later")
            .unwrap()
            .unwrap();
        assert_eq!(resolved.handled_action.as_deref(), Some("later"));
        assert!(get_active_adoption_invite_at(&dir).unwrap().is_none());

        let replay = record_adoption_invite_at(
            &dir,
            AdoptionInviteInputDto {
                invite_id: "文献检索::abc1234567890".into(),
                version_id: "abc1234567890".into(),
                version_number: Some(2),
                saved_at: Some("2026-12-16T07:00:00Z".into()),
                saved_step_name: "文献检索".into(),
                saved_workspace_name: Some("lit-search".into()),
                next_step_name: Some("文献精读".into()),
                next_workspace_name: Some("lit-notes".into()),
                facts: AdoptionSavedFactsDto {
                    kind: "search".into(),
                    included_count: Some(104),
                    fulltext_count: Some(102),
                    abstract_only_count: Some(2),
                    missing_fulltext_count: Some(0),
                    abstract_only_titles: Vec::new(),
                    artifact_facts: Vec::new(),
                },
            },
        )
        .unwrap();
        assert_eq!(replay.handled_action.as_deref(), Some("later"));
        assert!(get_active_adoption_invite_at(&dir).unwrap().is_none());

        // 流程最后一步没有下一步，也要给出来（界面据此问要不要接投稿）；处理过就不再给
        let last = AdoptionInviteInputDto {
            invite_id: "润色与定稿::fff1234567890".into(),
            version_id: "fff1234567890".into(),
            version_number: Some(1),
            saved_at: Some("2026-12-17T07:00:00Z".into()),
            saved_step_name: "润色与定稿".into(),
            saved_workspace_name: Some("polish".into()),
            next_step_name: None,
            next_workspace_name: None,
            facts: AdoptionSavedFactsDto {
                kind: "artifacts".into(),
                included_count: None,
                fulltext_count: None,
                abstract_only_count: None,
                missing_fulltext_count: None,
                abstract_only_titles: Vec::new(),
                artifact_facts: Vec::new(),
            },
        };
        record_adoption_invite_at(&dir, last).unwrap();
        let done = get_active_adoption_invite_at(&dir).unwrap().unwrap();
        assert_eq!(done.next_step_name, None);
        resolve_adoption_invite_at(&dir, &done.invite_id, "later").unwrap();
        assert!(get_active_adoption_invite_at(&dir).unwrap().is_none());

        let _ = fs::remove_dir_all(&dir);
    }
}
