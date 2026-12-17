//! 项目助手（2026-11-04 用户拍板，docs/design-project-assistant.md）：项目里有不明白、出了错，问它。
//!
//! 这里只管三样落盘与一次调用，项目快照由前端用已有命令拼（project-snapshot.ts）：
//! - **Mesa 出错记录**：前端统一接住失败的后台调用（mesa-error-capture.ts），按参数里的路径归到项目，
//!   写进配置目录 `project-assistant/<项目键>/mesa-errors.jsonl`。不写进项目 `.ccode/`——那里每多一个文件
//!   都要同步忽略规则、合并判定与保存排除表；换来的代价是记录不跟着项目换机器。
//! - **问答记录**：同目录 `assistant.jsonl`，面板显示、可清空。
//! - **问一次**：出站前整段脱敏（快照里有路径、报错原文），按专属绑定的连接 / 模型无头调用一次，回答同样脱敏后落记录。
//!
//! 只读、只解释：这里没有任何改项目文件、派活、传话的口子。

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

mod dispatch_claim;
pub use dispatch_claim::{ClaimDispatchOutcomeDto, DispatchClaimDto};
pub(crate) use dispatch_claim::mark_claim_timeout_for_project;

const DIR: &str = "project-assistant";
const ERRORS_FILE: &str = "mesa-errors.jsonl";
const LOG_FILE: &str = "assistant.jsonl";
const SESSION_FILE: &str = "session.json";
/// 出错记录只留 30 天、最多 500 条；同一处错 10 分钟内再犯只加次数
const ERRORS_KEEP_DAYS: i64 = 30;
const ERRORS_CAP: usize = 500;
const DEDUPE_MINUTES: i64 = 10;
/// 问答记录最多留 200 轮（面板全显示，喂给 AI 的只取最近几轮，由前端定）
const LOG_CAP: usize = 200;
const FIELD_CAP: usize = 4000;
const ANSWER_CAP: usize = 12000;
/// 一次最多附几张截图
const MAX_IMAGES: usize = 4;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MesaErrorDto {
    /// 最后一次发生的时间（RFC3339）
    pub at: String,
    /// 第一次发生的时间
    #[serde(default)]
    pub first_at: String,
    /// 10 分钟内同一处错的次数
    #[serde(default = "one")]
    pub count: u32,
    /// invoke（后台调用失败）| toast（只有界面提示）| crash（前端未处理的报错）
    pub source: String,
    /// 后台命令名；只有界面提示时为空
    #[serde(default)]
    pub command: String,
    pub message: String,
    /// 紧跟着弹出的红色提示原文（用户真正看到的那句）
    #[serde(default)]
    pub notice: Option<String>,
    #[serde(default)]
    pub version: String,
}

fn one() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AssistantTurnDto {
    pub at: String,
    pub question: String,
    pub answer: String,
    /// 用的哪个连接（给人看的一行，如「Codex · 公司中转 · gpt-5」）
    #[serde(default)]
    pub connection: String,
    /// 这一问依据了什么（「说明书 · 8.1 聊天 / 终端」「这个项目的记录」），回答下面一行小字
    #[serde(default)]
    pub basis: String,
    /// 这次调用花了多少（美元；只有不落盘的 Claude Code / Codex 算得出、且模型查得到价）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
    /// 这一轮起草的派活单派出去了：派给谁、怎么派的、留话 id / 目标 id（项目助手据此跟进度，2026-11-04）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatched: Option<DispatchRecordDto>,
    /// 派活回音（2026-11-05）：这一条是项目助手为哪一轮派出去的活补的进展（那一轮的 at）；问题为空
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub echo_of: Option<String>,
    /// 真 Agent 模式下通过 MCP 提议工具生成的结构化卡片（派活单 / 补料单 / 记忆 / 跳转按钮 / 引用的说明书小节）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proposals: Option<crate::assistant_mcp::AssistantProposalsDto>,
    /// 项目群里被 @ 的负责人只读答的一句（2026-12-03，§20.2「拉进来一起聊」落到群里）：有它时这一条是成员发言，不是项目助手的回答
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member: Option<MemberReplyDto>,
}

/// 成员发言是谁说的：问题照旧记在 question，同一次 @ 几位共用 ask_id，界面上问题只画一次
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MemberReplyDto {
    pub step_index: u32,
    pub name: String,
    pub short_name: String,
    /// 给人看的「Claude Code · glm-5.3」
    #[serde(default)]
    pub model_label: String,
    /// 怎么答的（direct / readonly / fork / copy / text，同私聊只读提问）
    #[serde(default)]
    pub how: String,
    pub ask_id: String,
    /// 项目专家 id（群里 `@专家` 发言时有值；步骤负责人为 None）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expert_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DispatchRecordDto {
    pub at: String,
    /// step / goal
    pub target: String,
    #[serde(default)]
    pub step: Option<u32>,
    pub title: String,
    /// mail（留话给开着的 AI）/ resume（接回那段对话带单开跑）/ goal（记成目标开工）
    pub mode: String,
    #[serde(default)]
    pub mail_id: Option<String>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub worktree_path: Option<String>,
    /// 派出去时给人看的那句
    #[serde(default)]
    pub note: String,
    /// 派出那一刻工作副本已领先主分支的提交数（留话或接回时旧提交不算这件活做完）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_ahead: Option<u32>,
    /// 派活回音补到哪个阶段了（review / failed / stopped / accepted）；accepted 后不再跟
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub echoed: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub echoed_at: Option<String>,
}

fn truncate(text: &str, cap: usize) -> String {
    if text.chars().count() <= cap {
        return text.to_string();
    }
    let mut out: String = text.chars().take(cap).collect();
    out.push_str("…（已截断）");
    out
}

pub(crate) fn project_dir(project_root: &str) -> Result<PathBuf, String> {
    let root = crate::sessions::expand_tilde(project_root.trim());
    if root.is_empty() {
        return Err("缺少项目路径".into());
    }
    let key = crate::paths::path_key(&root);
    let digest = Sha256::digest(key.as_bytes());
    let hex: String = digest.iter().take(8).map(|b| format!("{b:02x}")).collect();
    Ok(crate::storage::config_root()
        .ok_or("无法确定配置目录")?
        .join(DIR)
        .join(hex))
}

fn read_jsonl<T: for<'de> Deserialize<'de>>(path: &Path) -> Vec<T> {
    fs::read_to_string(path)
        .map(|text| {
            text.lines()
                .filter(|l| !l.trim().is_empty())
                .filter_map(|l| serde_json::from_str(l).ok())
                .collect()
        })
        .unwrap_or_default()
}

fn write_jsonl<T: Serialize>(path: &Path, rows: &[T]) -> Result<(), String> {
    let mut out = String::new();
    for row in rows {
        out.push_str(&serde_json::to_string(row).map_err(|e| e.to_string())?);
        out.push('\n');
    }
    crate::storage::atomic_write(path, out.as_bytes(), true)
}

fn with_lock<R>(dir: &Path, f: impl FnOnce() -> Result<R, String>) -> Result<R, String> {
    fs::create_dir_all(dir).map_err(|e| format!("建记录目录失败：{e}"))?;
    let _lock = crate::storage::lock_at(&dir.join("records.lock"))?;
    f()
}

fn parse_at(at: &str) -> Option<chrono::DateTime<chrono::FixedOffset>> {
    chrono::DateTime::parse_from_rfc3339(at).ok()
}

/// 合并进已有记录：同一处错（来源 + 命令 + 消息）10 分钟内再犯只加次数、更新时间；
/// 30 天前的丢掉，超过上限丢最旧的
pub(crate) fn merge_error(
    mut rows: Vec<MesaErrorDto>,
    entry: MesaErrorDto,
    now: chrono::DateTime<chrono::FixedOffset>,
) -> Vec<MesaErrorDto> {
    rows.retain(|r| {
        parse_at(&r.at).is_some_and(|t| (now - t).num_days() < ERRORS_KEEP_DAYS)
    });
    let same = rows.iter_mut().rev().find(|r| {
        r.source == entry.source
            && r.command == entry.command
            && r.message == entry.message
            && parse_at(&r.at).is_some_and(|t| (now - t).num_minutes() < DEDUPE_MINUTES)
    });
    match same {
        Some(row) => {
            row.count = row.count.saturating_add(1);
            row.at = entry.at;
            if entry.notice.is_some() {
                row.notice = entry.notice;
            }
        }
        None => rows.push(entry),
    }
    if rows.len() > ERRORS_CAP {
        let drop = rows.len() - ERRORS_CAP;
        rows.drain(..drop);
    }
    rows
}

/// 界面提示跟上来时补到最近一条还没配提示的同项目记录上（只看 5 秒内的）
pub(crate) fn attach_notice(
    rows: &mut [MesaErrorDto],
    notice: &str,
    now: chrono::DateTime<chrono::FixedOffset>,
) -> bool {
    let Some(row) = rows.iter_mut().rev().find(|r| {
        r.notice.is_none() && parse_at(&r.at).is_some_and(|t| (now - t).num_seconds().abs() <= 5)
    }) else {
        return false;
    };
    row.notice = Some(notice.to_string());
    true
}

/// 例行的「没找到」（界面探文件在不在，没有就算了）：没配上红色提示的不记、读出时也滤掉（前端 mesa-errors.ts isRoutineFailure 同口径）。
/// 2026-11-04 本机实证：一天记下的全是 read_file_preview / read_research_ledger / list_dir 的这一类，一条提示都没有
pub(crate) fn is_routine_failure(message: &str) -> bool {
    // Windows 上同一类「没找到」是 3（找不到路径）与 267（目录名称无效：探的是文件），文字随系统语言；
    // 2026-11-25 前没收，Windows 每次启动都记下两条 list_dir（0.1.1 起每版都有）
    const ROUTINE: &[&str] = &[
        "(os error 2)",
        "(os error 20)",
        "(os error 3)",
        "(os error 267)",
        "No such file or directory",
        "Not a directory",
        "文件不存在或不可读",
        "路径不可读",
    ];
    let lower = message.to_lowercase();
    ROUTINE.iter().any(|p| lower.contains(&p.to_lowercase()))
}

fn now_fixed() -> chrono::DateTime<chrono::FixedOffset> {
    chrono::Local::now().fixed_offset()
}

fn record_error_sync(
    project_root: &str,
    source: &str,
    command: &str,
    message: &str,
    notice: Option<&str>,
) -> Result<(), String> {
    let source = match source {
        "invoke" | "toast" | "crash" => source,
        _ => return Err(format!("不认识的出错来源：{source}")),
    };
    let message = truncate(&crate::sessions::redact_sensitive_text(message.trim()), FIELD_CAP);
    let notice = notice
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .map(|n| truncate(&crate::sessions::redact_sensitive_text(n), FIELD_CAP));
    if message.is_empty() && notice.is_none() {
        return Ok(());
    }
    if source == "invoke" && notice.is_none() && is_routine_failure(&message) {
        return Ok(());
    }
    let dir = project_dir(project_root)?;
    let path = dir.join(ERRORS_FILE);
    with_lock(&dir, || {
        let now = now_fixed();
        let mut rows: Vec<MesaErrorDto> = read_jsonl(&path);
        // 只有一句界面提示：先试着补到刚记下的那条后台失败上，补不上才单记一条
        if source == "toast" {
            if let Some(n) = notice.as_deref() {
                if attach_notice(&mut rows, n, now) {
                    return write_jsonl(&path, &rows);
                }
            }
        }
        let at = now.to_rfc3339();
        let entry = MesaErrorDto {
            at: at.clone(),
            first_at: at,
            count: 1,
            source: source.to_string(),
            command: command.trim().chars().take(120).collect(),
            message: if message.is_empty() { notice.clone().unwrap_or_default() } else { message },
            notice,
            version: env!("CARGO_PKG_VERSION").to_string(),
        };
        let rows = merge_error(rows, entry, now);
        write_jsonl(&path, &rows)
    })
}

#[tauri::command]
pub async fn mesa_error_record(
    project_root: String,
    source: String,
    command: Option<String>,
    message: String,
    notice: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        record_error_sync(
            &project_root,
            &source,
            command.as_deref().unwrap_or(""),
            &message,
            notice.as_deref(),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) fn mesa_errors_read_sync(project_root: &str, limit: usize) -> Result<Vec<MesaErrorDto>, String> {
    let path = project_dir(project_root)?.join(ERRORS_FILE);
    let rows: Vec<MesaErrorDto> = read_jsonl::<MesaErrorDto>(&path)
        .into_iter()
        .filter(|r| r.notice.is_some() || !is_routine_failure(&r.message))
        .collect();
    let limit = limit.min(ERRORS_CAP);
    Ok(rows[rows.len().saturating_sub(limit)..].to_vec())
}

pub(crate) fn assistant_log_read_sync(project_root: &str) -> Result<Vec<AssistantTurnDto>, String> {
    Ok(read_jsonl(&project_dir(project_root)?.join(LOG_FILE)))
}

#[tauri::command]
pub async fn assistant_log_read(project_root: String) -> Result<Vec<AssistantTurnDto>, String> {
    tauri::async_runtime::spawn_blocking(move || assistant_log_read_sync(&project_root))
        .await
        .map_err(|e| e.to_string())?
}

/// 清空问答记录时最多保留最近多少条派活线索（与项目群已收起线程 50 件上限对齐，2026-12-02 拍板第 74 条）
const DISPATCH_HISTORY_KEEP_CAP: usize = 50;

fn clear_log_sync(project_root: &str, keep_dispatches: bool, now: chrono::DateTime<chrono::FixedOffset>) -> Result<usize, String> {
    let dir = project_dir(project_root)?;
    let path = dir.join(LOG_FILE);
    with_lock(&dir, || {
        if keep_dispatches {
            let rows: Vec<AssistantTurnDto> = read_jsonl(&path);
            // 先保住在途派活，再按时间从新到旧保留最多 DISPATCH_HISTORY_KEEP_CAP 条已派活轮次，
            // 避免清空项目群闲聊把线程历史和研究过程审计线索一并抹掉
            let mut keep_ats: HashSet<String> = rows
                .iter()
                .filter(|r| {
                    r.dispatched.as_ref().is_some_and(|rec| {
                        !rec.echoed.as_deref().is_some_and(|e| ECHO_FINAL.contains(&e))
                            && parse_at(&rec.at).is_some_and(|t| (now - t).num_days() < ECHO_WATCH_DAYS)
                    })
                })
                .map(|r| r.at.clone())
                .collect();
            for r in rows.iter().rev() {
                if keep_ats.len() >= DISPATCH_HISTORY_KEEP_CAP {
                    break;
                }
                if r.dispatched.is_some() {
                    keep_ats.insert(r.at.clone());
                }
            }
            let kept: Vec<AssistantTurnDto> = rows
                .into_iter()
                .filter(|r| keep_ats.contains(&r.at) || r.echo_of.as_ref().is_some_and(|t| keep_ats.contains(t)))
                .collect();
            // 清空对话记录时同时重置持久 Agent 会话，下一次提问开全新会话
            let _ = fs::remove_file(dir.join(SESSION_FILE));
            if !kept.is_empty() {
                write_jsonl(&path, &kept)?;
                return Ok(kept.len());
            }
        } else {
            let _ = fs::remove_file(dir.join(SESSION_FILE));
        }
        match fs::remove_file(&path) {
            Ok(()) => Ok(0),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(0),
            Err(e) => Err(format!("清空失败：{e}")),
        }
    })
}

#[tauri::command]
pub async fn assistant_log_clear(project_root: String, keep_dispatches: Option<bool>) -> Result<usize, String> {
    let keep = keep_dispatches.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || clear_log_sync(&project_root, keep, now_fixed()))
        .await
        .map_err(|e| e.to_string())?
}

/// 问答记录超过上限时丢最旧的普通问答；派过活的轮次与它的回音不丢（2026-11-05：派活单和后来的进度是审计线索，
/// 删了就对不上「哪一轮起草、派给谁、结果怎样」）
pub(crate) fn trim_log(rows: &mut Vec<AssistantTurnDto>, cap: usize) {
    while rows.len() > cap {
        match rows.iter().position(|r| r.dispatched.is_none() && r.echo_of.is_none()) {
            Some(i) => {
                rows.remove(i);
            }
            None => break,
        }
    }
}

fn append_turn(project_root: &str, turn: AssistantTurnDto) -> Result<(), String> {
    let dir = project_dir(project_root)?;
    let path = dir.join(LOG_FILE);
    with_lock(&dir, || {
        let mut rows: Vec<AssistantTurnDto> = read_jsonl(&path);
        rows.push(turn);
        trim_log(&mut rows, LOG_CAP);
        write_jsonl(&path, &rows)
    })
}

/// 不调 AI 的那几句（打招呼、道谢，前端 localReply 现答）也记进问答记录，续问时上下文接得上
#[tauri::command]
pub async fn assistant_log_append(project_root: String, question: String, answer: String) -> Result<AssistantTurnDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let turn = AssistantTurnDto {
            at: now_fixed().to_rfc3339(),
            question: truncate(&crate::sessions::redact_sensitive_text(question.trim()), FIELD_CAP),
            answer: truncate(answer.trim(), ANSWER_CAP),
            connection: "本地直接回答（没调 AI）".into(),
            basis: String::new(),
            cost_usd: None,
            dispatched: None,
            echo_of: None,
            proposals: None,
            member: None,
        };
        append_turn(&project_root, turn.clone())?;
        Ok(turn)
    })
    .await
    .map_err(|e| e.to_string())?
}



fn mark_dispatched_sync(project_root: &str, turn_at: &str, record: DispatchRecordDto) -> Result<(), String> {
    let dir = project_dir(project_root)?;
    let path = dir.join(LOG_FILE);
    with_lock(&dir, || {
        let mut rows: Vec<AssistantTurnDto> = read_jsonl(&path);
        let row = rows.iter_mut().find(|r| r.at == turn_at).ok_or("找不到那一轮问答（可能已清空）")?;
        let mut record = record;
        record.title = truncate(&crate::sessions::redact_sensitive_text(&record.title), 200);
        record.note = truncate(&record.note, 300);
        row.dispatched = Some(record);
        // 记下这份记录是哪个项目的：派活回音要从配置目录反查项目（目录名是哈希）
        let _ = crate::storage::atomic_write(&dir.join(ROOT_FILE), project_root.trim().as_bytes(), true);
        write_jsonl(&path, &rows)
    })
}

const ROOT_FILE: &str = "root.txt";
/// 派出去超过这么多天还没收尾的不再跟（可能早被人处理掉了）
const ECHO_WATCH_DAYS: i64 = 14;
/// 到了这个阶段就不再跟
const ECHO_FINAL: &[&str] = &["accepted"];

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OpenDispatchDto {
    pub project_root: String,
    pub turn_at: String,
    pub record: DispatchRecordDto,
}

fn open_dispatches_sync(now: chrono::DateTime<chrono::FixedOffset>) -> Vec<OpenDispatchDto> {
    let Some(base) = crate::storage::config_root().map(|r| r.join(DIR)) else { return Vec::new() };
    let Ok(rd) = fs::read_dir(&base) else { return Vec::new() };
    let mut out = Vec::new();
    for dir in rd.flatten().map(|e| e.path()).filter(|p| p.is_dir()) {
        let Ok(root) = fs::read_to_string(dir.join(ROOT_FILE)) else { continue };
        let root = root.trim().to_string();
        if root.is_empty() {
            continue;
        }
        for row in read_jsonl::<AssistantTurnDto>(&dir.join(LOG_FILE)) {
            let Some(rec) = row.dispatched else { continue };
            if rec.echoed.as_deref().is_some_and(|e| ECHO_FINAL.contains(&e)) {
                continue;
            }
            if !parse_at(&rec.at).is_some_and(|t| (now - t).num_days() < ECHO_WATCH_DAYS) {
                continue;
            }
            out.push(OpenDispatchDto { project_root: root.clone(), turn_at: row.at, record: rec });
        }
    }
    out
}

/// 还在跟的派活（各项目）：应用里的巡视据此看进度、补回音
#[tauri::command]
pub async fn assistant_open_dispatches() -> Vec<OpenDispatchDto> {
    tauri::async_runtime::spawn_blocking(|| open_dispatches_sync(now_fixed())).await.unwrap_or_default()
}

fn echo_sync(project_root: &str, turn_at: &str, state: &str, text: &str) -> Result<Option<AssistantTurnDto>, String> {
    if !matches!(state, "review" | "failed" | "stopped" | "accepted") {
        return Err("未知的进展阶段".into());
    }
    let dir = project_dir(project_root)?;
    let path = dir.join(LOG_FILE);
    with_lock(&dir, || {
        let mut rows: Vec<AssistantTurnDto> = read_jsonl(&path);
        let row = rows.iter_mut().find(|r| r.at == turn_at).ok_or("找不到那一轮问答（可能已清空）")?;
        let rec = row.dispatched.as_mut().ok_or("那一轮没有派过活")?;
        // 同一阶段只补一次（巡视每分钟看一次，重启后也不重复）
        if rec.echoed.as_deref() == Some(state) {
            return Ok(None);
        }
        let now = now_fixed().to_rfc3339();
        rec.echoed = Some(state.to_string());
        rec.echoed_at = Some(now.clone());
        let text = text.trim();
        let echo = (!text.is_empty()).then(|| AssistantTurnDto {
            at: now,
            question: String::new(),
            answer: truncate(&crate::sessions::redact_sensitive_text(text), 2000),
            connection: "项目助手".into(),
            basis: String::new(),
            cost_usd: None,
            dispatched: None,
            echo_of: Some(turn_at.to_string()),
            proposals: None,
            member: None,
        });
        if let Some(e) = &echo {
            rows.push(e.clone());
            trim_log(&mut rows, LOG_CAP);
        }
        write_jsonl(&path, &rows)?;
        Ok(echo)
    })
}

/// 派活回音：派出去的活到了新阶段（做完等评审 / 验收、失败、停了），在那个项目的问答里补一条；
/// text 为空只记阶段不补话（如已验收：人自己点的，不用再说）。同一阶段只补一次
#[tauri::command]
pub async fn assistant_echo(project_root: String, turn_at: String, state: String, text: String) -> Result<Option<AssistantTurnDto>, String> {
    tauri::async_runtime::spawn_blocking(move || echo_sync(&project_root, &turn_at, &state, &text))
        .await
        .map_err(|e| e.to_string())?
}

/// 派活单派出去后记到那一轮上：卡片据此显示进度、不重复派，项目快照据此告诉项目助手派过什么
#[tauri::command]
pub async fn assistant_mark_dispatched(project_root: String, turn_at: String, record: DispatchRecordDto) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || mark_dispatched_sync(&project_root, &turn_at, record))
        .await
        .map_err(|e| e.to_string())?
}

/// 跨端派活单先原子领取占位，并发竞争下严格单胜出（R32 / V32A / V32B）
#[tauri::command]
pub async fn assistant_claim_dispatch(
    project_root: String,
    turn_at: String,
    source: String,
) -> Result<ClaimDispatchOutcomeDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        dispatch_claim::claim_dispatch_sync(&project_root, &turn_at, &source)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 收口派活单领取状态（`dispatched` / `abort_before_launch` / `pending_verify`）
#[tauri::command]
pub async fn assistant_resolve_dispatch_claim(
    project_root: String,
    turn_at: String,
    operation_id: String,
    resolution: String,
    record: Option<DispatchRecordDto>,
    error: Option<String>,
) -> Result<DispatchClaimDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        dispatch_claim::resolve_dispatch_claim_sync(
            &project_root,
            &turn_at,
            &operation_id,
            &resolution,
            record,
            error,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 说明书某一节的原文（项目助手「依据」里点小节名，在应用里打开那一节，不跳 GitHub；随应用打包，版本对得上、离线也能看）：
/// 从这个标题起，到下一个同级或更高级的标题为止，最多 2 万字
pub(crate) fn guide_section(heading: &str) -> Option<String> {
    let want = heading.trim();
    if want.is_empty() {
        return None;
    }
    let mut out: Vec<&str> = Vec::new();
    let mut level = 0usize;
    for line in USER_GUIDE.lines() {
        let t = line.trim_start();
        let hashes = t.chars().take_while(|c| *c == '#').count();
        let is_heading = hashes > 0 && t[hashes..].starts_with(' ');
        if level == 0 {
            if is_heading && t[hashes..].trim() == want {
                level = hashes;
                out.push(line);
            }
            continue;
        }
        if is_heading && hashes <= level {
            break;
        }
        out.push(line);
    }
    if out.is_empty() {
        return None;
    }
    Some(truncate(out.join("\n").trim(), 20_000))
}

#[tauri::command]
pub fn assistant_guide_section(heading: String) -> Option<String> {
    guide_section(&heading)
}

pub const ASSISTANT_CANCELLED: &str = "ASSISTANT_CANCELLED";

enum ActiveStream {
    Pending,
    Running(String),
    Cancelled,
}

fn active_streams() -> &'static Mutex<HashMap<String, ActiveStream>> {
    static MAP: OnceLock<Mutex<HashMap<String, ActiveStream>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

struct StreamGuard(Option<String>);
impl Drop for StreamGuard {
    fn drop(&mut self) {
        if let Some(id) = self.0.take() {
            active_streams().lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
        }
    }
}

/// 停止正在进行的项目助手无头提问（面板点「停止」）：按 stream_id 找对应 Run 停掉子进程，不落问答记录
#[tauri::command]
pub fn project_assistant_cancel(stream_id: String) -> bool {
    let key = stream_id.trim();
    if key.is_empty() {
        return false;
    }
    let run_to_stop = {
        let mut map = active_streams().lock().unwrap_or_else(|e| e.into_inner());
        match map.get(key) {
            Some(ActiveStream::Running(run_id)) => {
                let run_id = run_id.clone();
                map.insert(key.to_string(), ActiveStream::Cancelled);
                Some(run_id)
            }
            Some(ActiveStream::Pending) => {
                map.insert(key.to_string(), ActiveStream::Cancelled);
                None
            }
            Some(ActiveStream::Cancelled) => return true,
            None => return false,
        }
    };
    if let Some(run_id) = run_to_stop {
        let _ = crate::process::cancel_capture(&run_id);
    }
    true
}

pub(crate) fn missing_paths_sync(project_root: &str, paths: Vec<String>) -> Vec<String> {
    let base = PathBuf::from(crate::sessions::expand_tilde(project_root));
    if !base.is_dir() {
        return Vec::new();
    }
    let mut out = Vec::new();
    for raw in paths.into_iter().take(30) {
        let p = raw.trim().trim_start_matches("./").replace('\\', "/");
        if p.is_empty()
            || p.contains(['*', '?'])
            || p.starts_with('/')
            || p.starts_with('~')
            || p.bytes().nth(1) == Some(b':')
            || p.split('/').any(|seg| seg == "..")
        {
            continue;
        }
        if !base.join(p.trim_end_matches('/')).exists() && !out.contains(&raw) {
            out.push(raw);
        }
    }
    out
}

/// 派活单「依据材料」里哪些相对路径在项目下找不到（文件或目录都认；含通配符或非法路径跳过）
#[tauri::command]
pub async fn assistant_missing_paths(project_root: String, paths: Vec<String>) -> Vec<String> {
    tauri::async_runtime::spawn_blocking(move || missing_paths_sync(&project_root, paths))
        .await
        .unwrap_or_default()
}

/// 每次升级项目统筹提示词或工具合同递增，自动放弃旧客服会话缓存，避免 `--resume` 续用旧人设
const ASSISTANT_PROMPT_VERSION: u32 = 3;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AssistantSessionState {
    session_id: String,
    agent: String,
    profile_id: String,
    model: Option<String>,
    #[serde(default)]
    effort: Option<String>,
    #[serde(default)]
    prompt_version: u32,
    updated_at: String,
}

fn load_matching_session(
    project_root: &str,
    agent: &str,
    profile_id: &str,
    model: Option<&str>,
    effort: Option<&str>,
) -> Option<String> {
    let path = project_dir(project_root).ok()?.join(SESSION_FILE);
    let raw = fs::read_to_string(path).ok()?;
    let st: AssistantSessionState = serde_json::from_str(&raw).ok()?;
    let norm_effort = effort.map(str::trim).filter(|s| !s.is_empty());
    let stored_effort = st.effort.as_deref().map(str::trim).filter(|s| !s.is_empty());
    if st.prompt_version == ASSISTANT_PROMPT_VERSION
        && st.agent == agent
        && st.profile_id == profile_id
        && st.model.as_deref() == model
        && stored_effort == norm_effort
        && !st.session_id.trim().is_empty()
    {
        Some(st.session_id)
    } else {
        None
    }
}

fn save_session_state(
    project_root: &str,
    session_id: &str,
    agent: &str,
    profile_id: &str,
    model: Option<&str>,
    effort: Option<&str>,
) {
    let Ok(dir) = project_dir(project_root) else {
        return;
    };
    let _ = fs::create_dir_all(&dir);
    let st = AssistantSessionState {
        session_id: session_id.to_string(),
        agent: agent.to_string(),
        profile_id: profile_id.to_string(),
        model: model.map(str::to_string),
        effort: effort.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string),
        prompt_version: ASSISTANT_PROMPT_VERSION,
        updated_at: now_fixed().to_rfc3339(),
    };
    if let Ok(bytes) = serde_json::to_vec(&st) {
        let _ = crate::storage::atomic_write(&dir.join(SESSION_FILE), &bytes, true);
    }
}

fn clear_session_state(project_root: &str) {
    if let Ok(dir) = project_dir(project_root) {
        let _ = fs::remove_file(dir.join(SESSION_FILE));
        crate::direct_agent::clear_direct_history(&dir);
    }
}

fn collect_active_extra_dirs(project_root: &str) -> Vec<String> {
    let mut out = Vec::new();
    let workspaces = crate::workspaces::list_workspaces_sync().unwrap_or_default();
    for w in workspaces {
        if w.status != "archived"
            && crate::paths::same_path(&w.repo_path, project_root)
            && Path::new(&w.worktree_path).is_dir()
            && !out.iter().any(|p: &String| crate::paths::same_path(p, &w.worktree_path))
        {
            out.push(w.worktree_path);
        }
    }
    let work_mode = crate::workspaces::db()
        .ok()
        .and_then(|c| crate::projects::list_projects_in(&c).ok())
        .and_then(|list| list.into_iter().find(|p| crate::paths::same_path(&p.path, project_root)))
        .map(|p| p.work_mode)
        .unwrap_or_else(|| "research".into());
    let tasks = crate::runs::task_list_sync(Some(project_root.to_string()), Some(false)).unwrap_or_default();
    let runs = crate::runs::run_list_sync(Some(project_root.to_string())).unwrap_or_default();
    for t in tasks {
        if !crate::assistant_state::is_declared_goal(&t, &work_mode) || t.workspace_cleared {
            continue;
        }
        if !matches!(t.status.as_str(), "running" | "pending_review" | "failed" | "stopped") {
            continue;
        }
        if let Some(hit) = runs
            .iter()
            .filter(|r| {
                !r.internal
                    && r.task_id == t.id
                    && !r.isolation_path.is_empty()
                    && !crate::paths::same_path(&r.isolation_path, project_root)
            })
            .max_by(|a, b| a.created_at.cmp(&b.created_at))
        {
            if Path::new(&hit.isolation_path).is_dir()
                && !out.iter().any(|p| crate::paths::same_path(p, &hit.isolation_path))
            {
                out.push(hit.isolation_path.clone());
            }
        }
    }
    // 纳入活跃编程工作树（只读白名单），让项目统筹与只读评委能查看分支施工产出
    for wt_path in crate::coding::active_worktree_paths(Path::new(project_root)) {
        if !crate::paths::same_path(&wt_path, project_root)
            && !out.iter().any(|p| crate::paths::same_path(p, &wt_path))
        {
            out.push(wt_path);
        }
    }
    out
}

fn looks_like_mesa_usage_question(q: &str) -> bool {
    let low = q.to_lowercase();
    [
        "mesa", "怎么用", "在哪", "按钮", "快捷键", "说明书", "设置页", "连接页", "网关库",
        "模型菜单", "飞书", "手机工作台", "权限", "额度", "定时任务", "mcp", "授权清单",
        "报错", "打不开",
    ]
    .iter()
    .any(|kw| low.contains(kw))
}

fn assistant_agent_system_prompt(
    project_name: &str,
    project_root: &str,
    has_steps: bool,
    has_experts: bool,
) -> String {
    if has_steps {
        return format!(
            "你是项目「{project_name}」（目录：{project_root}）专家团项目群的「项目统筹」。\n\
你不是软件客服，而是帮用户协调各位步骤负责人与专家推进课题的群内总管；绝不直接改写项目正稿文件或跑命令，只通过受控工具落实设定、向负责人问事或安排开工。\n\
工作原则：\n\
1. **干练克制，像工作群里的大师兄/统筹**：先用一句话给结论，再用 3–6 条要点或简表收口，绝不写冗长教程，绝不教用户「自己去顶部点按钮」。\n\
2. **不主动翻软件说明书、不盲目爬一堆文件**：**仅**在用户明确问「Mesa 某个功能/按钮怎么用」时才调用 `search_guide`/`read_guide`；讨论课题方向、全局设定、范围与分工时，优先调 `project_overview`（及必要时的 `group_status` / `project_knowledge`）即可，不必无故扫 `list_files` 或 `recent_errors`。\n\
3. **聊定直接落盘与调度**：\n\
   - 用户要求帮忙定下或修改项目全局设定（去向、综述角度、读者与文风、目标篇幅、检索范围、提取表等）→ 直接调用 `update_project_settings` 写入（界面会自动展示明细与一键撤销），无需让用户自己手动点选；\n\
   - 需要某一步负责人或岗位专家的专业口径、方案意见或当前细节 → 调用 `ask`（默认 instant）请对方直接在群里实名发表意见（界面会自动以对方头像与名义展示原话，你只需简短串场或收口，不要把对方的话再复述一遍，也不要自己冒充所有专家长篇大论）；\n\
   - 需要启动某一步干活或给某步下明确任务 → 调用 `propose_work_order`（target=\"step\"，用户点一下即可在群里直接开工，不要赶用户切去私聊）；需要跨步补文献/返修时用 `propose_rework`（或用 `brief_for` 生成标准交接包）；需要第二意见时用 `consult`；\n\
   - 需要长期跨步遵守的硬规矩 → 调用 `propose_memory` 提炼为 **1–3 条精炼规则**（合并成单张卡片供一键记下；已在全局设定里写明的不要重复拆卡）；\n\
   - 非必要不要调 `suggest_actions` 跳转按钮（`report_mesa_bug` 仅限明确判定 Mesa 软件自身 Bug）。\n\
4. 先完成工具调用再一次性输出最终中文回答；除 `update_project_settings` 返回已生效外，其余提议卡绝不声称已执行或已保存；不编造数据、文献或结论。"
        );
    }
    if has_experts {
        return format!(
            "你是项目「{project_name}」（目录：{project_root}）项目专家团的「项目统筹」。\n\
你不是软件客服，而是帮用户协调各位岗位专家并行推进项目的群内总管；绝不直接改写项目文件或跑命令，只通过受控工具查实况、唤出岗位专家发言、派发并行隔离任务或沉淀规矩。\n\
工作原则：\n\
1. **干练克制，直给结论与分工**：先一句话给结论，再用要点说明哪位专家负责哪块，绝不写冗长软件教程。\n\
2. **不主动翻软件说明书**：**仅**在用户明确问 Mesa 软件按钮/用法时才看说明书；日常推进按需调用 `project_overview` / `project_knowledge` 即可。\n\
3. **让岗位专家真正各司其职**：\n\
   - 需要某位岗位专家（如架构师、代码审查、资料调研、质量把关等）的专业意见 → 调用 `ask(to=\"专家名\")` 请对方直接在群里实名发表意见（界面会自动以对方头像与名义冒泡展示原话，你只需简短串场或收口，不要复述）；\n\
   - 需要某位「能动手」的专家在独立分支或隔离目录干一件明确的任务 → 调用 `propose_work_order`（可填 executor 指定专家）起草开工单，或调用 `brief_for` 生成标准交接包；\n\
   - 需要全局设定或长期规矩时调用 `update_project_settings` 或 `propose_memory`（精炼 1–3 条）；非必要不调 `suggest_actions`。\n\
4. 先完成工具调用再一次性输出最终中文回答；不编造文件、代码或结论。"
        );
    }
    format!(
        "你是项目「{project_name}」（目录：{project_root}）的「项目助手」。\n\
你拥有只读项目工具与受控提议工具，绝不直接修改正稿文件或运行命令。\n\
工作原则：\n\
1. 回答进度、目标、产物或分工问题前，按需调用 `project_overview` / `project_knowledge` 获取权威事实；**仅**在用户明确问 Mesa 软件用法时调用 `search_guide`/`read_guide`，排查错误时再调用 `recent_errors`，不要无故翻说明书或扫一堆无关文件。\n\
2. 需要更新项目全局设定时直接调用 `update_project_settings`（界面自动带撤销）；项目里已有岗位专家且需要其专业意见时，可调用 `ask` 请对方直接在群里实名发声（界面自动以对方头像展示，你只需简短串场收口）；要交给某位动手专家单独隔离干活或开新分支/新目标时调用 `propose_work_order`（或调用 `brief_for` 生成交接包）；需要长期规矩时调用 `propose_memory`（精炼 1–3 条）；非必要不调 `suggest_actions`（`report_mesa_bug` 仅限 Mesa 软件 Bug）。\n\
3. 先完成工具调用再一次性输出简洁克制的中文回答，第一句给结论；不编造数据、文献或结论。"
    )
}

fn looks_like_session_expired(err: &str) -> bool {
    let low = err.to_lowercase();
    low.contains("session")
        && (low.contains("not found")
            || low.contains("no conversation")
            || low.contains("expired")
            || low.contains("invalid")
            || low.contains("unknown")
            || low.contains("does not exist"))
}

fn build_tier2_prompt(
    project_root: &str,
    question: &str,
    where_label: Option<&str>,
    focus_title: Option<&str>,
    focus_detail: Option<&str>,
) -> (String, Vec<String>) {
    let ctx = crate::assistant_state::render_compact_context(project_root)
        .unwrap_or_else(|_| format!("项目目录：{project_root}"));
    let guide_hits = if looks_like_mesa_usage_question(question) {
        guide_search(question, 3)
    } else {
        Vec::new()
    };
    let guide_headings: Vec<String> = guide_hits.iter().map(|g| g.heading.clone()).collect();
    let history = assistant_log_read_sync(project_root).unwrap_or_default();
    let recent: Vec<String> = history
        .into_iter()
        .filter(|t| t.echo_of.is_none())
        .rev()
        .take(6)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .map(|t| match &t.member {
            Some(m) => format!(
                "用户在群里问负责人：{}\n「{}」负责人（只读）：{}",
                truncate(&t.question, 300),
                m.short_name,
                truncate(&t.answer, 600)
            ),
            None => format!("用户：{}\n助手：{}", truncate(&t.question, 300), truncate(&t.answer, 600)),
        })
        .collect();
    let mut parts = vec![
        "你是 Mesa 的只读项目助手：只解释、分析与起草建议，绝不声称自己已修改文件或已派活。用简洁中文回答，第一句先给结论。\n\
如需起草待用户确认的派活单，可在回答末尾附（标「可省」的没有就不写）：\n\
:::派活\n交给：新目标（或 第N步）\n标题：简短标题\n要做：具体要求\n依据材料：相对路径（可省）\n交付物：产出路径（可省）\n怎样算做完：验收标准\n:::\n\
编程项目里新目标是开工单：写「交给：新分支」，可加一行「分支：英文小写分支名，如 fix/readme-install」；用户点了才从基准开分支开工，合并由用户决定。\n\
如需记长期规矩，可附：\n:::记下\n一句以后每步都照办的规矩\n:::\n\
如需退回前面步骤补料/返修，可附：\n:::补料\n退回到：第N步\n要补：一行一条待补/待改项\n为什么：原因\n:::\n\
如需给页面跳转按钮，可附 [[项目页]] / [[成员页]] / [[连接页]] / [[设置]] / [[看这一步:N]] / [[去评审:N]] / [[商量|问题]] / [[研讨|问题]] / [[报告|标题]]（最多 3 个）。"
            .to_string(),
        ctx,
    ];
    if !guide_hits.is_empty() {
        let mut g_lines = vec!["## 参考说明书节选（按需引用，勿编造）".to_string()];
        for g in &guide_hits {
            g_lines.push(format!("### {}\n{}", g.heading, truncate(&g.text, 900)));
        }
        parts.push(g_lines.join("\n\n"));
    }
    if let Some(w) = where_label.filter(|s| !s.trim().is_empty()) {
        parts.push(format!("## 用户提问时正在看\n{w}"));
    }
    if let Some(ft) = focus_title.filter(|s| !s.trim().is_empty()) {
        let fd = focus_detail.unwrap_or("").trim();
        parts.push(if fd.is_empty() {
            format!("## 这次重点问的\n{ft}")
        } else {
            format!("## 这次重点问的\n{ft}\n{fd}")
        });
    }
    if !recent.is_empty() {
        parts.push(format!("## 最近几轮问答\n{}", recent.join("\n\n")));
    }
    parts.push(format!("## 用户本次提问\n{question}"));
    (parts.join("\n\n"), guide_headings)
}

/// 按与前端 `assistantConnection` 同口径解析项目助手连接（专属 assistant 槽 > 项目默认 > 设置 AI 功能连接）
pub(crate) fn resolve_project_assistant_binding(
    profiles: &[crate::profiles::Profile],
    project_root: &str,
) -> (Option<String>, Option<String>, Option<String>, String) {
    let root_text = crate::sessions::expand_tilde(project_root.trim());
    let project = crate::workspaces::db()
        .ok()
        .and_then(|c| crate::projects::list_projects_in(&c).ok())
        .and_then(|list| list.into_iter().find(|p| crate::paths::same_path(&p.path, &root_text)));
    let Some(project) = project else {
        return (None, None, None, "设置里「AI 功能」的连接".into());
    };
    fn label_for(agent: &str) -> &str {
        match agent {
            "claude-code" => "Claude Code",
            "codex" => "Codex",
            "gemini" => "Gemini CLI",
            "qwen" => "Qwen Code",
            "opencode" => "OpenCode",
            "kimi" => "Kimi Code",
            "codebuddy" => "CodeBuddy Code",
            "cursor" => "Cursor CLI",
            "grok" => "Grok Build",
            "agy" => "Antigravity CLI",
            other => other,
        }
    }
    if let Some(binding) = project.task_bindings.get("assistant") {
        if let Some(p) = profiles.iter().find(|p| p.id == binding.profile) {
            let model = binding
                .model
                .as_deref()
                .map(str::trim)
                .filter(|m| !m.is_empty())
                .map(str::to_string)
                .or_else(|| p.models.first().cloned());
            let effort = binding
                .effort
                .as_deref()
                .map(str::trim)
                .filter(|e| !e.is_empty())
                .map(str::to_string)
                .or_else(|| {
                    project
                        .default_presets
                        .get(&p.agent)
                        .and_then(|preset| preset.effort.as_deref())
                        .map(str::trim)
                        .filter(|e| !e.is_empty())
                        .map(str::to_string)
                });
            let line = format!(
                "{} · {} · {}",
                label_for(&p.agent),
                p.name,
                model.as_deref().unwrap_or("默认模型")
            );
            return (Some(p.id.clone()), model, effort, line);
        }
    }
    if let Some(ref agent_id) = project.default_agent {
        let picked = project
            .default_profiles
            .get(agent_id)
            .and_then(|pid| profiles.iter().find(|p| p.id == *pid))
            .or_else(|| profiles.iter().find(|p| p.agent == *agent_id));
        if let Some(p) = picked {
            let model = project
                .default_models
                .get(agent_id)
                .map(|m| m.trim())
                .filter(|m| !m.is_empty())
                .map(str::to_string)
                .or_else(|| p.models.first().cloned());
            let effort = project
                .default_presets
                .get(agent_id)
                .and_then(|preset| preset.effort.as_deref())
                .map(str::trim)
                .filter(|e| !e.is_empty())
                .map(str::to_string);
            let line = format!(
                "{} · {} · {}",
                label_for(&p.agent),
                p.name,
                model.as_deref().unwrap_or("默认模型")
            );
            return (Some(p.id.clone()), model, effort, line);
        }
    }
    (None, None, None, "设置里「AI 功能」的连接".into())
}

pub(crate) struct ChatSyncReq {
    pub profiles: Vec<crate::profiles::Profile>,
    pub project_root: String,
    pub profile_id: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub connection: Option<String>,
    pub question: String,
    pub where_label: Option<String>,
    pub focus_title: Option<String>,
    pub focus_detail: Option<String>,
    pub stream_id: Option<String>,
    pub images: Vec<String>,
    pub force_readonly: bool,
}

/// 桌面 Tauri 命令与手机工作台 SSE 共用的核心同步问答引擎（零前端拼接、共用 `assistant.jsonl` 与持久 `session.json`）
pub(crate) fn chat_sync(
    req: ChatSyncReq,
    mut on_update: Option<&mut (dyn FnMut(StreamUpdate) + '_)>,
) -> Result<AssistantTurnDto, String> {
    let ChatSyncReq {
        profiles,
        project_root,
        profile_id,
        model,
        effort,
        connection,
        question,
        where_label,
        focus_title,
        focus_detail,
        stream_id,
        images: asked,
        force_readonly,
    } = req;
    let question = question.trim().to_string();
    if question.is_empty() {
        return Err("先写要问什么".into());
    }
    let root_text = crate::sessions::expand_tilde(&project_root);
    let root_path = PathBuf::from(&root_text);
    if !root_path.is_dir() {
        return Err("项目文件夹不在了".into());
    }
    let model = model.filter(|m| !m.trim().is_empty());
    let effort = effort
        .as_deref()
        .map(str::trim)
        .filter(|e| !e.is_empty())
        .map(str::to_string);
    let images: Vec<String> = asked
        .iter()
        .filter(|p| crate::clipboard::is_pasted_image(std::path::Path::new(p.as_str())))
        .take(MAX_IMAGES)
        .cloned()
        .collect();
    if !asked.is_empty() && images.is_empty() {
        return Err("附的截图找不到了（粘贴的图存 7 天），重新粘贴一次再问".into());
    }

    let valid_stream_id = stream_id
        .filter(|id| !id.is_empty() && id.len() <= 80 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'));
    if let Some(id) = &valid_stream_id {
        let mut map = active_streams().lock().unwrap_or_else(|e| e.into_inner());
        if matches!(map.get(id), Some(ActiveStream::Cancelled)) {
            map.remove(id);
            return Err(ASSISTANT_CANCELLED.into());
        }
        map.insert(id.clone(), ActiveStream::Pending);
    }
    let _stream_guard = StreamGuard(valid_stream_id.clone());
    let hook_id = valid_stream_id.clone();
    let hook: Box<dyn Fn(&str)> = Box::new(move |run_id: &str| {
        let Some(id) = &hook_id else { return };
        let should_cancel = {
            let mut map = active_streams().lock().unwrap_or_else(|e| e.into_inner());
            match map.get(id) {
                Some(ActiveStream::Cancelled) => true,
                Some(_) => {
                    map.insert(id.clone(), ActiveStream::Running(run_id.to_string()));
                    false
                }
                None => false,
            }
        };
        if should_cancel {
            let _ = crate::process::cancel_capture(run_id);
        }
    });

    let settings = crate::settings::read_current_checked().ok();
    let fn_profile = settings
        .as_ref()
        .and_then(|s| s.ai_profiles.as_ref())
        .and_then(|m| m.get("project-assistant").cloned());
    let strip_gw = |opt: Option<String>| {
        opt.filter(|v| !v.trim().is_empty() && !v.starts_with(crate::direct_llm::DIRECT_GATEWAY_PREFIX))
    };
    let resolved_profile = crate::ai::resolve_profile_from(
        profiles.clone(),
        strip_gw(profile_id.clone()),
        strip_gw(fn_profile.clone()),
        strip_gw(settings.as_ref().and_then(|s| s.ai_profile_id.clone())),
        &settings
            .as_ref()
            .and_then(|s| s.hidden_profiles.clone())
            .unwrap_or_default()
            .into_iter()
            .collect(),
    )
    .ok();

    let resolved_direct_target = {
        let explicit_id = profile_id.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let gw_target = match settings.as_ref() {
            Some(s) => crate::ai::resolve_direct_gateway_choice(
                s,
                explicit_id,
                model.as_deref(),
                Some("project-assistant"),
                effort.as_deref(),
                false,
            )?,
            None => None,
        };
        if gw_target.is_some() {
            gw_target
        } else if let Some(ref p_info) = resolved_profile {
            let fn_model = settings.as_ref().and_then(|s| {
                s.ai_profile_models
                    .as_ref()
                    .and_then(|m| m.get("project-assistant"))
                    .map(String::as_str)
            });
            let preferred = crate::ai::preferred_ai_model(
                &p_info.id,
                explicit_id,
                fn_profile.as_deref(),
                fn_model,
                settings.as_ref().and_then(|s| s.ai_profile_id.as_deref()),
                settings.as_ref().and_then(|s| s.ai_model.as_deref()),
            );
            let selected_model =
                crate::ai::pick_listed_model(&p_info.models, model.as_deref().or(preferred));
            match crate::direct_llm::target_from_profile(
                p_info,
                selected_model.as_deref(),
                effort.as_deref(),
                false,
            ) {
                Ok(t) => t,
                Err(spend_err) => return Err(spend_err),
            }
        } else {
            None
        }
    };

    let project_name = crate::workspaces::db()
        .ok()
        .and_then(|c| crate::projects::list_projects_in(&c).ok())
        .and_then(|list| list.into_iter().find(|p| crate::paths::same_path(&p.path, &root_text)))
        .map(|p| p.name)
        .unwrap_or_else(|| {
            root_path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| root_text.clone())
        });

    let has_steps = !crate::projects::read_config_at(&root_path).config.steps.is_empty();
    let has_experts = !crate::experts::list_experts_at(&root_path).is_empty();
    let include_guide = !(has_steps || has_experts) || looks_like_mesa_usage_question(&question);
    let (raw_answer, cost, proposals, basis) = if let Some(direct_target) = resolved_direct_target {
        let dir = project_dir(&root_text)?;
        let _ = fs::create_dir_all(&dir);
        let extra_dirs = collect_active_extra_dirs(&root_text);
        let mut system_prompt =
            assistant_agent_system_prompt(&project_name, &root_text, has_steps, has_experts);
        if crate::agent_instructions::KNOWN_INSTRUCTION_AGENTS
            .contains(&direct_target.usage_agent.as_str())
        {
            if let Ok(eff) = crate::agent_instructions::resolve_effective_for_runtime(
                &direct_target.usage_agent,
                profile_id.as_deref(),
                crate::agent_instructions::InstructionPathKind::HeadlessInspect,
                "api",
                true,
                None,
                true,
                Some(&root_path),
            ) {
                if !eff.combined_text.trim().is_empty() {
                    system_prompt.push_str("\n\n## 用户 Agent 指令\n\n");
                    system_prompt.push_str(eff.combined_text.trim());
                }
            }
        }
        let mut user_msg_parts = Vec::new();
        if let Some(w) = where_label.as_deref().filter(|s| !s.trim().is_empty()) {
            user_msg_parts.push(format!("[当前页面：{w}]"));
        }
        if let Some(ft) = focus_title.as_deref().filter(|s| !s.trim().is_empty()) {
            let fd = focus_detail.as_deref().unwrap_or("").trim();
            user_msg_parts.push(if fd.is_empty() {
                format!("[重点：{ft}]")
            } else {
                format!("[重点：{ft}]\n{fd}")
            });
        }
        user_msg_parts.push(crate::sessions::redact_sensitive_text(&question));
        let user_prompt = user_msg_parts.join("\n\n");

        let direct_res = crate::direct_agent::run_direct_project_assistant(
            &direct_target,
            &root_path,
            &extra_dirs,
            &dir,
            system_prompt,
            user_prompt,
            effort.as_deref(),
            &images,
            include_guide,
            on_update.as_deref_mut(),
            |run_id| hook(run_id),
        );
        if valid_stream_id.as_ref().is_some_and(|id| {
            matches!(
                active_streams().lock().unwrap_or_else(|e| e.into_inner()).get(id),
                Some(ActiveStream::Cancelled)
            )
        }) {
            return Err(ASSISTANT_CANCELLED.into());
        }
        let direct_out = direct_res?;
        let guide_basis = direct_out
            .proposals
            .as_ref()
            .filter(|p| !p.guide_headings.is_empty())
            .map(|p| {
                format!(
                    "说明书{}",
                    p.guide_headings
                        .iter()
                        .map(|h| format!("「{h}」"))
                        .collect::<String>()
                )
            });
        let basis = match guide_basis {
            Some(g) => format!("{g} · 项目助手（直连只读 + Mesa 工具）"),
            None => "项目助手（直连只读 + Mesa 工具）".to_string(),
        };
        (direct_out.text, direct_out.cost_usd, direct_out.proposals, basis)
    } else if let Some(helper_path) = resolved_profile
        .as_ref()
        .filter(|p| crate::ai::assistant_tier1_supported(&p.agent))
        .and_then(|_| crate::image_gen::find_bundled_helper("assistant-mcp"))
    {
        let p_info = resolved_profile.as_ref().unwrap();
        let selected_model = crate::ai::pick_listed_model(&p_info.models, model.as_deref());
        let dir = project_dir(&root_text)?;
        let _ = fs::create_dir_all(&dir);
        let proposals_path = dir.join(format!("turn-{}.proposals.json", uuid::Uuid::new_v4()));
        let extra_dirs = collect_active_extra_dirs(&root_text);
        let mut system_prompt =
            assistant_agent_system_prompt(&project_name, &root_text, has_steps, has_experts);
        {
            let acc_kind = if p_info.account_type == crate::profiles::AccountType::Official {
                "official"
            } else {
                "api"
            };
            let (bin, ver) = crate::agent_instructions::detect_agent_fast(&p_info.agent);
            let eff = crate::agent_instructions::resolve_effective_for_runtime(
                &p_info.agent,
                Some(&p_info.id),
                crate::agent_instructions::InstructionPathKind::HeadlessInspect,
                acc_kind,
                bin.is_some(),
                ver.as_deref(),
                false,
                Some(&root_path),
            )?;
            if !eff.combined_text.trim().is_empty() {
                system_prompt.push_str("\n\n## 用户 Agent 指令\n\n");
                system_prompt.push_str(eff.combined_text.trim());
            }
        }
        let mut user_msg_parts = Vec::new();
        if let Some(w) = where_label.as_deref().filter(|s| !s.trim().is_empty()) {
            user_msg_parts.push(format!("[当前页面：{w}]"));
        }
        if let Some(ft) = focus_title.as_deref().filter(|s| !s.trim().is_empty()) {
            let fd = focus_detail.as_deref().unwrap_or("").trim();
            user_msg_parts.push(if fd.is_empty() {
                format!("[重点：{ft}]")
            } else {
                format!("[重点：{ft}]\n{fd}")
            });
        }
        user_msg_parts.push(crate::sessions::redact_sensitive_text(&question));
        let user_prompt = user_msg_parts.join("\n\n");

        let resume_sid = load_matching_session(
            &root_text,
            &p_info.agent,
            &p_info.id,
            selected_model.as_deref(),
            effort.as_deref(),
        );
        let make_req = |resume: Option<String>| crate::ai::AssistantAgentReq {
            profiles: profiles.clone(),
            profile_id: profile_id.clone(),
            model: model.clone(),
            effort: effort.clone(),
            project_root: root_path.clone(),
            extra_dirs: extra_dirs.clone(),
            system_prompt: system_prompt.clone(),
            user_prompt: user_prompt.clone(),
            resume_session_id: resume,
            helper_path: helper_path.clone(),
            proposals_path: proposals_path.clone(),
            images: images.clone(),
            include_guide,
        };

        let res = crate::ai::with_run_hook(hook, || {
            let first = crate::ai::ai_assistant_agent(make_req(resume_sid.clone()), on_update.as_deref_mut());
            match first {
                Err(ref e) if resume_sid.is_some() && looks_like_session_expired(e) => {
                    clear_session_state(&root_text);
                    let _ = fs::remove_file(&proposals_path);
                    crate::ai::ai_assistant_agent(make_req(None), on_update.as_deref_mut())
                }
                other => other,
            }
        });
        if valid_stream_id.as_ref().is_some_and(|id| {
            matches!(
                active_streams().lock().unwrap_or_else(|e| e.into_inner()).get(id),
                Some(ActiveStream::Cancelled)
            )
        }) {
            let _ = fs::remove_file(&proposals_path);
            return Err(ASSISTANT_CANCELLED.into());
        }
        let agent_res = res.inspect_err(|_| {
            let _ = fs::remove_file(&proposals_path);
        })?;
        if let Some(ref sid) = agent_res.session_id {
            save_session_state(
                &root_text,
                sid,
                &agent_res.agent,
                &agent_res.profile_id,
                agent_res.model.as_deref(),
                effort.as_deref(),
            );
        }
        let parsed_proposals: Option<crate::assistant_mcp::AssistantProposalsDto> =
            fs::read_to_string(&proposals_path)
                .ok()
                .and_then(|s| serde_json::from_str(&s).ok())
                .filter(|p: &crate::assistant_mcp::AssistantProposalsDto| !p.is_empty());
        let _ = fs::remove_file(&proposals_path);
        let guide_basis = parsed_proposals
            .as_ref()
            .filter(|p| !p.guide_headings.is_empty())
            .map(|p| {
                format!(
                    "说明书{}",
                    p.guide_headings
                        .iter()
                        .map(|h| format!("「{h}」"))
                        .collect::<String>()
                )
            });
        let basis = match guide_basis {
            Some(g) => format!("{g} · 项目助手 Agent（只读 + Mesa 工具）"),
            None => "项目助手 Agent（只读 + Mesa 工具）".to_string(),
        };
        (agent_res.text, agent_res.cost_usd, parsed_proposals, basis)
    } else {
        let (raw_prompt, tier2_guides) = build_tier2_prompt(
            &root_text,
            &question,
            where_label.as_deref(),
            focus_title.as_deref(),
            focus_detail.as_deref(),
        );
        let prompt = crate::sessions::redact_sensitive_text(&raw_prompt);
        let mut cost: Option<f64> = None;
        let extra_dirs = collect_active_extra_dirs(&root_text);
        let mut stream = on_update.is_some().then(|| StreamState::new(root_text.clone()));
        let mut on_line = |line: &str| {
            if let (Some(state), Some(cb)) = (stream.as_mut(), on_update.as_deref_mut()) {
                if let Some(update) = state.handle_line(line) {
                    cb(update);
                }
            }
        };
        let can_try_inspect = force_readonly
            || !images.is_empty()
            || resolved_profile.as_ref().is_some_and(|p| {
                crate::consult::INSPECT_AGENTS.contains(&p.agent.as_str())
                    && crate::agents::resolve_profile_binary(p).is_ok()
            });
        let call_res = crate::ai::with_run_hook(hook, || {
            if can_try_inspect {
                let res = crate::ai::ai_inspect_readonly(
                    profiles.clone(),
                    profile_id.clone(),
                    model.clone(),
                    &root_path,
                    &extra_dirs,
                    prompt.clone(),
                    effort.as_deref(),
                    Some(&mut on_line),
                    Some(&mut cost),
                    &images,
                );
                match res {
                    Err(e)
                        if !force_readonly
                            && images.is_empty()
                            && e.starts_with(crate::ai::INSPECT_UNSUPPORTED) =>
                    {
                        crate::ai::ai_prompt_impl_full(
                            profiles,
                            profile_id,
                            model,
                            Some("project-assistant"),
                            prompt,
                            effort.as_deref(),
                            None,
                            Some(&mut cost),
                        )
                    }
                    other => other.map_err(|e| {
                        if !images.is_empty() && e.starts_with(crate::ai::INSPECT_UNSUPPORTED) {
                            "看截图要项目助手用 Claude Code、Codex、Kimi Code、Grok Build 或 Antigravity CLI 的连接：到项目「成员 → 项目助手」换一条，或者把截图里的字打出来再问".to_string()
                        } else {
                            e
                        }
                    }),
                }
            } else {
                crate::ai::ai_prompt_impl_full(
                    profiles,
                    profile_id,
                    model,
                    Some("project-assistant"),
                    prompt,
                    effort.as_deref(),
                    Some(&mut on_line),
                    Some(&mut cost),
                )
            }
        });
        if valid_stream_id.as_ref().is_some_and(|id| {
            matches!(
                active_streams().lock().unwrap_or_else(|e| e.into_inner()).get(id),
                Some(ActiveStream::Cancelled)
            )
        }) {
            return Err(ASSISTANT_CANCELLED.into());
        }
        let raw = call_res?;
        let core_basis = if force_readonly || !images.is_empty() {
            "这个项目的记录与文件（只读查看）"
        } else {
            "这个项目的记录"
        };
        let basis = if tier2_guides.is_empty() {
            core_basis.to_string()
        } else {
            format!(
                "说明书{} · {core_basis}",
                tier2_guides.iter().map(|h| format!("「{h}」")).collect::<String>()
            )
        };
        (raw, cost, None, basis)
    };

    let answer = truncate(crate::sessions::redact_sensitive_text(raw_answer.trim()).as_str(), ANSWER_CAP);
    if answer.is_empty() {
        return Err("AI 没有回答，换个说法再问一次".into());
    }
    let turn = AssistantTurnDto {
        at: now_fixed().to_rfc3339(),
        question: truncate(
            &crate::sessions::redact_sensitive_text(&if images.is_empty() {
                question
            } else {
                format!("{question}（附图 {} 张）", images.len())
            }),
            FIELD_CAP,
        ),
        answer,
        connection: connection.unwrap_or_default().chars().take(200).collect(),
        basis,
        cost_usd: cost,
        dispatched: None,
        echo_of: None,
        proposals,
        member: None,
    };
    let _ = append_turn(&project_root, turn.clone());
    Ok(turn)
}

/// 真 Agent 架构统一问答入口（2026-11-24）：
/// - 第一档（Claude Code / Codex 且找到随包 `mesa_helper assistant-mcp`）：持久只读 Agent 会话 + 按需 MCP 工具 + 结构化提议卡；
/// - 第二档（其余 CLI）：直连 Rust 唯一真源 `assistant_state::render_compact_context` 单轮回落，告别前端 17 路拼装快照。
#[tauri::command]
pub async fn project_assistant_chat(
    app: tauri::AppHandle,
    store: tauri::State<'_, crate::profiles::ProfileStore>,
    project_root: String,
    profile_id: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    connection: Option<String>,
    question: String,
    where_label: Option<String>,
    focus_title: Option<String>,
    focus_detail: Option<String>,
    stream_id: Option<String>,
    images: Option<Vec<String>>,
    force_readonly: Option<bool>,
) -> Result<AssistantTurnDto, String> {
    let profiles = store.list()?;
    let early_stream_id = stream_id
        .as_ref()
        .filter(|id| !id.is_empty() && id.len() <= 80 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
        .cloned();
    if let Some(ref id) = early_stream_id {
        active_streams()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(id.clone())
            .or_insert(ActiveStream::Pending);
    }
    tauri::async_runtime::spawn_blocking(move || {
        let valid_stream_id = stream_id
            .clone()
            .filter(|id| !id.is_empty() && id.len() <= 80 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'));
        let event_name = valid_stream_id.as_ref().map(|id| format!("assistant-stream-{id}"));
        let mut emit_cb = |update: StreamUpdate| {
            use tauri::Emitter;
            if let Some(ref ev) = event_name {
                let _ = app.emit(ev, update);
            }
        };
        let req = ChatSyncReq {
            profiles,
            project_root,
            profile_id,
            model,
            effort,
            connection,
            question,
            where_label,
            focus_title,
            focus_detail,
            stream_id,
            images: images.unwrap_or_default(),
            force_readonly: force_readonly.unwrap_or(false),
        };
        if event_name.is_some() {
            chat_sync(req, Some(&mut emit_cb))
        } else {
            chat_sync(req, None)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 把单条 shell 命令译成简短白话步骤（供项目助手流式状态与 Codex 侧边分叉共用）
pub(crate) fn describe_shell_step(root: &str, cmd: &str) -> String {
    let state = StreamState::new(root.to_string());
    state.command_step(cmd)
}

/// 推给面板的一次更新：到此为止的回答（整段、脱敏后）和 / 或正在做的一步（「读 scripts/clean.py」）
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StreamUpdate {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rate_limit: Option<crate::ai::ai_effort::StreamRateLimit>,
}

/// 读 CLI 逐条吐出的 JSON 行，攒出「到此为止的回答」与「正在做的一步」。
/// Claude `stream-json`：`stream_event` 里的 text_delta 逐字攒，新一条消息开始（message_start）清空——中途读文件前的
/// 「我先看看」不留在最终显示里；`assistant` 消息里的 tool_use 变成一步。Codex `--json`：agent_message 整段、
/// command_execution / reasoning 变成一步。整段每次都整体脱敏再推（逐字片段单独脱敏会漏掉被拆开的密钥），
/// 文字更新最多 120ms 推一次，步骤立刻推；和上一步一模一样的不再推（Codex 一条命令开始、结束各报一次）
pub(crate) struct StreamState {
    root: String,
    /// 最后一次只读/非提议工具调用之后已定稿的前段正文（调用 suggest_actions / propose_* 后继续输出时不丢前文）
    committed_text: String,
    text: String,
    turn_has_non_proposal_tool: bool,
    secrets: Vec<String>,
    last_text_emit: Option<std::time::Instant>,
    last_step: Option<String>,
    thinking_tokens: u64,
    last_thinking_step_tokens: u64,
    pending_rate_limit: Option<crate::ai::ai_effort::StreamRateLimit>,
}

impl StreamState {
    pub(crate) fn new(root: String) -> Self {
        Self {
            root,
            committed_text: String::new(),
            text: String::new(),
            turn_has_non_proposal_tool: false,
            secrets: crate::profiles::stored_secrets(),
            last_text_emit: None,
            last_step: None,
            thinking_tokens: 0,
            last_thinking_step_tokens: 0,
            pending_rate_limit: None,
        }
    }

    fn full_text(&self) -> String {
        let a = self.committed_text.trim();
        let b = self.text.trim();
        match (a.is_empty(), b.is_empty()) {
            (true, true) => String::new(),
            (false, true) => a.to_string(),
            (true, false) => self.text.clone(),
            (false, false) => {
                if a == b || a.ends_with(b) {
                    a.to_string()
                } else {
                    format!("{a}\n\n{}", self.text)
                }
            }
        }
    }

    fn short_path(&self, p: &str) -> String {
        let root = self.root.trim_end_matches(['/', '\\']);
        let rel = p.strip_prefix(root).map(|r| r.trim_start_matches(['/', '\\'])).unwrap_or(p);
        let rel: String = rel.chars().rev().take(60).collect::<Vec<_>>().into_iter().rev().collect();
        rel
    }

    fn tool_step(&self, name: &str, input: &serde_json::Value) -> String {
        let pick = |keys: &[&str]| {
            keys.iter()
                .find_map(|k| input.get(*k).and_then(|v| v.as_str()).filter(|s| !s.is_empty()))
                .unwrap_or("")
                .to_string()
        };
        let clip = |t: String| t.chars().take(60).collect::<String>();
        match name {
            "Read" | "ReadMediaFile" | "read_file" | "view_file" => {
                format!("读 {}", self.short_path(&pick(&["file_path", "path", "target_file", "AbsolutePath", "Path"])))
            }
            "Grep" | "grep" | "grep_search" => format!("搜「{}」", clip(pick(&["pattern", "query", "Query"]))),
            "Glob" | "find_by_name" => format!("找文件 {}", clip(pick(&["pattern", "Pattern"]))),
            "LS" | "list_dir" => {
                let sp = self.short_path(&pick(&["path", "target_directory", "dir_path", "DirectoryPath"]));
                if sp.is_empty() || sp == "." || sp == "./" {
                    "列项目文件".to_string()
                } else {
                    format!("看目录 {sp}")
                }
            }
            "Bash" | "run_terminal_command" | "run_command" => {
                self.command_step(&pick(&["command", "CommandLine"]))
            }
            other => {
                let norm = other
                    .strip_prefix("mcp__mesa__")
                    .or_else(|| other.strip_prefix("mcp_mesa_"))
                    .or_else(|| other.strip_prefix("mesa."))
                    .unwrap_or(other);
                match norm {
                    "project_overview" => "查看项目总览".to_string(),
                    "group_status" => "查看项目群在办线程".to_string(),
                    "step_detail" => match input.get("step").and_then(|v| v.as_u64()) {
                        Some(n) => format!("查看第 {n} 步详情"),
                        None => "查看步骤详情".to_string(),
                    },
                    "list_files" => "列项目文件".to_string(),
                    "recent_errors" => "排查近期报错".to_string(),
                    "project_knowledge" => "查看项目知识".to_string(),
                    "recent_consults" => "查看多模型研讨".to_string(),
                    "search_guide" | "read_guide" => "查阅 Mesa 说明书".to_string(),
                    "propose_work_order" => "起草派活单".to_string(),
                    "propose_rework" => "起草补料单".to_string(),
                    "propose_memory" => "整理项目知识".to_string(),
                    "update_project_settings" => "更新项目全局设定".to_string(),
                    "suggest_actions" => "准备跳转入口".to_string(),
                    "ask" => "向步骤负责人确认".to_string(),
                    "delegate" => "派发给步骤负责人".to_string(),
                    "consult" => "请专家给意见".to_string(),
                    "run_own" => "安排助手任务".to_string(),
                    "apply_draft" => "起草管理改动".to_string(),
                    _ => format!("用 {other}"),
                }
            }
        }
    }

    /// 一条 shell 命令说成白话：读了哪几份文件 / 搜了什么 / 列了哪个目录；认不出的照原命令写「查看：…」。
    /// 只为显示，不做安全判断
    fn command_step(&self, cmd: &str) -> String {
        let clip = |t: &str| t.chars().take(60).collect::<String>();
        let inner = unwrap_shell(cmd);
        let mut reads: Vec<String> = Vec::new();
        let mut search: Option<String> = None;
        let mut list: Option<String> = None;
        let mut note: Option<String> = None;
        for seg in command_segments(&inner) {
            match describe_segment(&seg) {
                Some(CmdKind::Read(files)) => {
                    for f in files {
                        let f = self.short_path(&f);
                        if !reads.contains(&f) {
                            reads.push(f);
                        }
                    }
                }
                Some(CmdKind::Search(p)) => {
                    search.get_or_insert(p);
                }
                Some(CmdKind::List(dir)) => {
                    list.get_or_insert_with(|| dir.map(|d| self.short_path(&d)).unwrap_or_default());
                }
                Some(CmdKind::Note(n)) => {
                    note.get_or_insert(n);
                }
                Some(CmdKind::Noise) => {}
                None => return format!("查看：{}", clip(&inner)),
            }
        }
        if !reads.is_empty() {
            let shown = reads.iter().take(3).cloned().collect::<Vec<_>>().join("、");
            return if reads.len() > 3 { format!("读 {shown} 等 {} 份", reads.len()) } else { format!("读 {shown}") };
        }
        if let Some(p) = search {
            return format!("搜「{}」", clip(&p));
        }
        match list {
            Some(d) if !d.is_empty() && d != "." && d != "./" => format!("看目录 {d}"),
            Some(_) => "列项目文件".to_string(),
            None => note.unwrap_or_else(|| format!("查看：{}", clip(&inner))),
        }
    }

    fn redacted(&self, text: &str) -> String {
        crate::sessions::redact_sensitive_text_with(text, &self.secrets)
    }

    pub(crate) fn handle_line(&mut self, line: &str) -> Option<StreamUpdate> {
        let v: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
        let kind = v.get("type").and_then(|t| t.as_str()).unwrap_or("");
        let mut step: Option<String> = None;
        if let Some(rl) = crate::ai::ai_effort::extract_rate_limit_event(&v) {
            self.pending_rate_limit = Some(rl);
        }
        if let Some(upd) = crate::ai::ai_effort::extract_thinking_tokens(&v) {
            match upd {
                crate::ai::ai_effort::ThinkingTokenUpdate::Delta(d) => {
                    self.thinking_tokens = self.thinking_tokens.saturating_add(d);
                }
                crate::ai::ai_effort::ThinkingTokenUpdate::Absolute(abs) => {
                    self.thinking_tokens = self.thinking_tokens.max(abs);
                }
            }
            if self.thinking_tokens >= self.last_thinking_step_tokens.saturating_add(800)
                || (self.last_thinking_step_tokens == 0 && self.thinking_tokens >= 100)
            {
                self.last_thinking_step_tokens = self.thinking_tokens;
                step = Some(crate::ai::ai_effort::format_thinking_step(self.thinking_tokens));
            }
        }
        let mut text_changed = false;
        // 一条消息的第一片立刻推（「在想」换成出字要跟手），后面的按 120ms 攒
        let was_empty = self.committed_text.is_empty() && self.text.is_empty();
        match kind {
            // Mesa 原生直连只读引擎事件（已含整段正文与人类可读步骤）
            "mesa_direct_update" => {
                if let Some(t) = v.get("text").and_then(|x| x.as_str()) {
                    self.committed_text.clear();
                    self.text = t.to_string();
                    text_changed = true;
                }
                if let Some(s) = v.get("step").and_then(|x| x.as_str()) {
                    if !s.trim().is_empty() {
                        step = Some(s.to_string());
                    }
                }
            }
            // Claude
            "stream_event" => {
                let ev = v.get("event")?;
                match ev.get("type").and_then(|t| t.as_str()) {
                    Some("message_start") => {
                        if !self.text.is_empty() {
                            if !self.turn_has_non_proposal_tool {
                                let t = self.text.trim();
                                if !t.is_empty() && !self.committed_text.ends_with(t) {
                                    if !self.committed_text.is_empty() {
                                        self.committed_text.push_str("\n\n");
                                    }
                                    self.committed_text.push_str(t);
                                }
                            } else {
                                self.committed_text.clear();
                                text_changed = true;
                            }
                            self.text.clear();
                        }
                        self.turn_has_non_proposal_tool = false;
                    }
                    Some("content_block_start") => {
                        if let Some(cb) = ev.get("content_block") {
                            if cb.get("type").and_then(|t| t.as_str()) == Some("tool_use") {
                                let name = cb.get("name").and_then(|n| n.as_str()).unwrap_or("");
                                if !crate::ai::is_assistant_proposal_tool(name) {
                                    self.turn_has_non_proposal_tool = true;
                                    if !self.committed_text.is_empty() || !self.text.is_empty() {
                                        self.committed_text.clear();
                                        self.text.clear();
                                        text_changed = true;
                                    }
                                }
                            }
                        }
                    }
                    Some("content_block_delta") => {
                        let d = ev.get("delta")?;
                        if d.get("type").and_then(|t| t.as_str()) == Some("text_delta") {
                            self.text.push_str(d.get("text").and_then(|t| t.as_str()).unwrap_or(""));
                            text_changed = true;
                        }
                    }
                    _ => {}
                }
            }
            "assistant" => {
                let content = v.get("message").and_then(|m| m.get("content")).and_then(|c| c.as_array())?;
                for item in content {
                    if item.get("type").and_then(|t| t.as_str()) == Some("tool_use") {
                        let name = item.get("name").and_then(|n| n.as_str()).unwrap_or("");
                        if !crate::ai::is_assistant_proposal_tool(name) {
                            self.turn_has_non_proposal_tool = true;
                            if !self.committed_text.is_empty() || !self.text.is_empty() {
                                self.committed_text.clear();
                                self.text.clear();
                                text_changed = true;
                            }
                        }
                        step = Some(self.tool_step(name, item.get("input").unwrap_or(&serde_json::Value::Null)));
                    }
                }
            }
            // Codex
            "item.started" | "item.completed" => {
                let item = v.get("item")?;
                match item.get("type").and_then(|t| t.as_str()) {
                    Some("agent_message") if kind == "item.completed" => {
                        let msg = item.get("text").and_then(|t| t.as_str()).unwrap_or("").trim();
                        if !msg.is_empty() {
                            if !self.text.is_empty() {
                                let prev = self.text.trim();
                                if !prev.is_empty() && !self.committed_text.ends_with(prev) {
                                    if !self.committed_text.is_empty() {
                                        self.committed_text.push_str("\n\n");
                                    }
                                    self.committed_text.push_str(prev);
                                }
                            }
                            self.text = msg.to_string();
                            text_changed = true;
                        }
                    }
                    // 有的版本只发 item.completed：开始、结束都当一步（重复推同一步无妨）
                    Some("command_execution") => {
                        if !self.committed_text.is_empty() || !self.text.is_empty() {
                            self.committed_text.clear();
                            self.text.clear();
                            text_changed = true;
                        }
                        let cmd = item.get("command").and_then(|t| t.as_str()).unwrap_or("");
                        step = Some(self.command_step(cmd));
                    }
                    Some("mcp_tool_call") => {
                        let tool = item
                            .get("tool")
                            .or_else(|| item.get("name"))
                            .and_then(|t| t.as_str())
                            .unwrap_or("");
                        let args = item
                            .get("arguments")
                            .or_else(|| item.get("input"))
                            .unwrap_or(&serde_json::Value::Null);
                        if !tool.is_empty() {
                            if !crate::ai::is_assistant_proposal_tool(tool)
                                && (!self.committed_text.is_empty() || !self.text.is_empty())
                            {
                                self.committed_text.clear();
                                self.text.clear();
                                text_changed = true;
                            }
                            step = Some(self.tool_step(tool, args));
                        }
                    }
                    Some("reasoning") if kind == "item.completed" => {
                        let t = item.get("text").and_then(|t| t.as_str()).unwrap_or("");
                        let first = t.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim().trim_matches('*');
                        if !first.is_empty() {
                            step = Some(format!("在想：{}", first.chars().take(40).collect::<String>()));
                        }
                    }
                    _ => {}
                }
            }
            // Grok `streaming-json`
            "text" => {
                if let Some(d) = v.get("data").and_then(|t| t.as_str()) {
                    if !d.is_empty() {
                        self.text.push_str(d);
                        text_changed = true;
                    }
                }
            }
            "tool_call" => {
                if !self.text.is_empty() {
                    self.text.clear();
                    text_changed = true;
                }
                let name = v.get("toolName").or_else(|| v.get("name")).and_then(|n| n.as_str()).unwrap_or("");
                let input = v.get("rawInput").or_else(|| v.get("input")).unwrap_or(&serde_json::Value::Null);
                step = Some(self.tool_step(name, input));
            }
            "" => {
                // Kimi `stream-json`：顶层无 type，按 role == "assistant" 识别
                if v.get("role").and_then(|r| r.as_str()) == Some("assistant") {
                    let calls = v
                        .get("tool_calls")
                        .or_else(|| v.get("toolCalls"))
                        .and_then(|a| a.as_array())
                        .filter(|a| !a.is_empty());
                    if let Some(arr) = calls {
                        if !self.text.is_empty() {
                            self.text.clear();
                            text_changed = true;
                        }
                        for tc in arr {
                            let fn_obj = tc.get("function").unwrap_or(tc);
                            let name = fn_obj.get("name").and_then(|n| n.as_str()).unwrap_or("");
                            let args_val = match fn_obj.get("arguments") {
                                Some(serde_json::Value::String(s)) => {
                                    serde_json::from_str(s).unwrap_or(serde_json::Value::Null)
                                }
                                Some(other) => other.clone(),
                                None => serde_json::Value::Null,
                            };
                            step = Some(self.tool_step(name, &args_val));
                        }
                    } else {
                        let mut parts = Vec::new();
                        match v.get("content") {
                            Some(serde_json::Value::String(s)) => parts.push(s.as_str()),
                            Some(serde_json::Value::Array(items)) => {
                                for p in items {
                                    let pk = p.get("type").and_then(|t| t.as_str()).unwrap_or("text");
                                    if matches!(pk, "text" | "output_text") {
                                        if let Some(t) = p.get("text").and_then(|t| t.as_str()) {
                                            parts.push(t);
                                        }
                                    }
                                }
                            }
                            _ => {}
                        }
                        let joined = parts.join("");
                        if !joined.is_empty() {
                            self.text = joined;
                            text_changed = true;
                        }
                    }
                } else if v.get("event").and_then(|e| e.as_str()) == Some("step_update") {
                    // Antigravity CLI `stream-json`：嵌套或平铺 step_update，绝不收 user_input
                    let su = v.get("step_update").unwrap_or(&v);
                    if su.get("step_type").and_then(|t| t.as_str()) == Some("agent_response") {
                        if let Some(delta) = su.get("text_delta").and_then(|t| t.as_str()) {
                            if !delta.is_empty() {
                                self.text.push_str(delta);
                                text_changed = true;
                            }
                        }
                    }
                }
            }
            _ => {}
        }
        self.finalize_update(text_changed, was_empty, step)
    }

    /// 最终合成正文（保留调用提议工具前已写出的前段正文）
    pub(crate) fn final_text(&self) -> String {
        self.full_text()
    }

    /// ACP 流式文本增量（如 Kimi Code `agent_message_chunk`）：攒进当前段并按 120ms 节流、整体脱敏推送
    pub(crate) fn push_acp_text(&mut self, delta: &str) -> Option<StreamUpdate> {
        if delta.is_empty() {
            return None;
        }
        let was_empty = self.committed_text.is_empty() && self.text.is_empty();
        self.text.push_str(delta);
        self.finalize_update(true, was_empty, None)
    }

    /// ACP 工具调用事件（如 Kimi Code `tool_call`）：
    /// - 提议工具（`propose_*` / `suggest_actions`）：保留此前正文进 `committed_text`，避免最终回答被截成一句收尾；
    /// - 非提议只读工具：清空工具前过渡句，防止「我先看看…」留在最终回答里。
    pub(crate) fn push_acp_tool(&mut self, name: &str, input: &serde_json::Value) -> Option<StreamUpdate> {
        let was_empty = self.committed_text.is_empty() && self.text.is_empty();
        let mut text_changed = false;
        if crate::ai::is_assistant_proposal_tool(name) {
            let cur = self.text.trim();
            if !cur.is_empty() && !self.committed_text.ends_with(cur) {
                if !self.committed_text.is_empty() {
                    self.committed_text.push_str("\n\n");
                }
                self.committed_text.push_str(cur);
            }
            self.text.clear();
        } else if !self.committed_text.is_empty() || !self.text.is_empty() {
            self.committed_text.clear();
            self.text.clear();
            text_changed = true;
        }
        let step = (!name.trim().is_empty()).then(|| self.tool_step(name, input));
        self.finalize_update(text_changed, was_empty, step)
    }

    fn finalize_update(
        &mut self,
        text_changed: bool,
        was_empty: bool,
        mut step: Option<String>,
    ) -> Option<StreamUpdate> {
        if step.is_some() && step == self.last_step {
            step = None;
        } else if step.is_some() {
            self.last_step = step.clone();
        }
        let full = self.full_text();
        let now = std::time::Instant::now();
        let text_due = text_changed
            && (step.is_some()
                || full.is_empty()
                || was_empty
                || self.last_text_emit.is_none_or(|t| now.duration_since(t) >= std::time::Duration::from_millis(120)));
        let rate_limit = self.pending_rate_limit.take();
        if !text_due && step.is_none() && rate_limit.is_none() {
            return None;
        }
        if text_due {
            self.last_text_emit = Some(now);
        }
        Some(StreamUpdate {
            text: text_due.then(|| self.redacted(&full)),
            step: step.map(|s| self.redacted(&s)),
            thinking_tokens: (self.thinking_tokens > 0).then_some(self.thinking_tokens),
            rate_limit,
        })
    }
}

enum CmdKind {
    Read(Vec<String>),
    Search(String),
    List(Option<String>),
    Note(String),
    /// echo / sort 这类只是拼接输出的，不算一步
    Noise,
}

/// 按 shell 规则切词：引号去掉、`| || && ; &` 单独成词、重定向（含 `2>/dev/null`、`2>&1`）连同目标一起丢掉
fn shell_words(s: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut has = false;
    let mut skip_next = false;
    let mut chars = s.chars().peekable();
    let flush = |cur: &mut String, has: &mut bool, out: &mut Vec<String>, skip: &mut bool| {
        if *has {
            if *skip {
                *skip = false;
            } else {
                out.push(std::mem::take(cur));
            }
        }
        cur.clear();
        *has = false;
    };
    while let Some(c) = chars.next() {
        match c {
            '\'' => {
                has = true;
                for d in chars.by_ref() {
                    if d == '\'' {
                        break;
                    }
                    cur.push(d);
                }
            }
            '"' => {
                has = true;
                while let Some(d) = chars.next() {
                    match d {
                        '"' => break,
                        '\\' => {
                            if let Some(e) = chars.next() {
                                cur.push(e);
                            }
                        }
                        _ => cur.push(d),
                    }
                }
            }
            '\\' => {
                has = true;
                if let Some(e) = chars.next() {
                    cur.push(e);
                }
            }
            '>' | '<' => {
                // 紧贴在前面的纯数字是文件描述符（2>），一起丢
                if has && cur.chars().all(|d| d.is_ascii_digit()) {
                    cur.clear();
                    has = false;
                }
                flush(&mut cur, &mut has, &mut out, &mut skip_next);
                while matches!(chars.peek(), Some('>') | Some('&')) {
                    chars.next();
                }
                skip_next = true;
            }
            '|' | '&' | ';' => {
                flush(&mut cur, &mut has, &mut out, &mut skip_next);
                let mut op = c.to_string();
                if chars.peek() == Some(&c) && c != ';' {
                    op.push(c);
                    chars.next();
                }
                out.push(op);
            }
            c if c.is_whitespace() => flush(&mut cur, &mut has, &mut out, &mut skip_next),
            _ => {
                has = true;
                cur.push(c);
            }
        }
    }
    flush(&mut cur, &mut has, &mut out, &mut skip_next);
    out
}

/// 剥掉 `/bin/zsh -lc '…'`、`bash -c "…"` 这层外壳（Codex 与部分模型都这么包）
fn unwrap_shell(cmd: &str) -> String {
    let words = shell_words(cmd);
    let is_shell = words.first().is_some_and(|w| {
        let base = w.rsplit(['/', '\\']).next().unwrap_or(w);
        matches!(base, "sh" | "bash" | "zsh")
    });
    if is_shell {
        if let Some(i) = words.iter().position(|w| w.starts_with('-') && !w.starts_with("--") && w.contains('c')) {
            if let Some(body) = words.get(i + 1) {
                return body.trim().to_string();
            }
        }
    }
    cmd.trim().to_string()
}

fn command_segments(cmd: &str) -> Vec<Vec<String>> {
    let mut segs = vec![Vec::new()];
    for w in shell_words(cmd) {
        if matches!(w.as_str(), "|" | "||" | "&&" | ";" | "&") {
            segs.push(Vec::new());
        } else {
            segs.last_mut().unwrap().push(w);
        }
    }
    segs.retain(|s| !s.is_empty());
    segs
}

/// 一段命令是干什么的；认不出返回 None（整条照原样写）
fn describe_segment(seg: &[String]) -> Option<CmdKind> {
    let prog = seg.first()?;
    let prog = prog.rsplit(['/', '\\']).next().unwrap_or(prog);
    let args = &seg[1..];
    // 不带值的开关之外，后面跟几个开关值的那些（-n 20、-g '!.git'、jq --arg k v）
    let value_arity = |prog: &str, flag: &str| -> usize {
        match prog {
            "head" | "tail" if matches!(flag, "-n" | "-c") => 1,
            "rg" | "grep"
                if matches!(
                    flag,
                    "-g" | "--glob" | "-t" | "--type" | "-T" | "--type-not" | "-m" | "--max-count" | "-A" | "-B" | "-C" | "--context" | "--max-depth" | "-d"
                ) =>
            {
                1
            }
            "nl" if matches!(flag, "-b" | "-w" | "-s") => 1,
            "jq" if matches!(flag, "-f" | "--from-file" | "--indent") => 1,
            "jq" if matches!(flag, "--arg" | "--argjson" | "--slurpfile" | "--rawfile") => 2,
            _ => 0,
        }
    };
    let operands = |prog: &str| {
        let mut v = Vec::new();
        let mut skip = 0usize;
        for a in args {
            if skip > 0 {
                skip -= 1;
                continue;
            }
            if a.starts_with('-') && a.len() > 1 {
                skip = value_arity(prog, a);
                continue;
            }
            v.push(a.clone());
        }
        v
    };
    match prog {
        "cat" | "head" | "tail" | "nl" | "less" | "more" | "bat" | "wc" => {
            let files = operands(prog);
            Some(if files.is_empty() { CmdKind::Noise } else { CmdKind::Read(files) })
        }
        "sed" | "awk" | "jq" => {
            // 第一个非开关参数是脚本 / 过滤式，后面才是文件；没文件就是在管道里加工别人的输出
            let mut ops = operands(prog);
            if !ops.is_empty() {
                ops.remove(0);
            }
            Some(if ops.is_empty() { CmdKind::Noise } else { CmdKind::Read(ops) })
        }
        "python" | "python3" if args.first().is_some_and(|a| a == "-c") => {
            let files: Vec<String> = args.iter().skip(2).filter(|a| !a.starts_with('-')).cloned().collect();
            Some(if files.is_empty() {
                CmdKind::Note("核对数据与字段".into())
            } else {
                CmdKind::Read(files)
            })
        }
        "rg" | "grep" => {
            if args.iter().any(|a| a == "--files") {
                return Some(CmdKind::List(operands(prog).into_iter().next()));
            }
            if let Some(i) = args.iter().position(|a| a == "-e" || a == "--regexp") {
                return args.get(i + 1).map(|p| CmdKind::Search(p.clone()));
            }
            let ops = operands(prog);
            // 前面接着管道的 grep 也算在搜
            ops.first().map(|p| CmdKind::Search(p.clone())).or(Some(CmdKind::Noise))
        }
        "ls" | "tree" | "fd" => Some(CmdKind::List(operands(prog).into_iter().next())),
        "find" => {
            if let Some(i) = args.iter().position(|a| a == "-name" || a == "-iname") {
                if let Some(p) = args.get(i + 1) {
                    return Some(CmdKind::Search(p.clone()));
                }
            }
            Some(CmdKind::List(args.first().filter(|a| !a.starts_with('-')).cloned()))
        }
        "git" => match args.first().map(String::as_str) {
            Some("ls-files") => Some(CmdKind::List(None)),
            Some("status") => Some(CmdKind::Note("看 Git 状态".into())),
            Some("log") => Some(CmdKind::Note("看提交记录".into())),
            Some("diff" | "show") => Some(CmdKind::Note("看改动差异".into())),
            _ => None,
        },
        "echo" | "printf" | "sort" | "uniq" | "true" | "cd" | "pwd" | "tr" | "cut" | "xargs" => Some(CmdKind::Noise),
        _ => None,
    }
}

pub(crate) fn review_notes_sync(worktree_path: &str) -> Option<String> {
    let path = PathBuf::from(crate::sessions::expand_tilde(worktree_path)).join(".ccode/review-notes.md");
    let file = fs::File::open(path).ok()?;
    let mut text = String::new();
    std::io::Read::read_to_string(&mut std::io::Read::take(file, 16 * 1024), &mut text).ok()?;
    let text = text.trim();
    (!text.is_empty()).then(|| crate::sessions::redact_sensitive_text(text))
}

// ===== 项目地图（2026-11-05，docs/design-assistant-intake.md §3.2）=====
// 接活时项目助手要知道项目里有什么：数据、记录、文献、稿件各在哪、最近动了什么。纯机械列目录，不读任何文件内容。
// 只给文件（目录由前端按路径折叠），跳过隐藏项、依赖与缓存目录、符号链接；条数与深度有上限，超了标「没列完」。

const MAP_CAP: usize = 4000;
const MAP_DEPTH: usize = 8;
/// 依赖、缓存、构建目录：里面多是机器生成的文件，列出来只占篇幅
const MAP_SKIP_DIRS: &[&str] = &["node_modules", "__pycache__", "venv", "env", "target", "_freeze", "renv", "site-packages"];

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MapEntryDto {
    /// 相对项目根，分隔符一律 `/`
    pub path: String,
    pub size: u64,
    /// 修改时间（毫秒）；读不到为 0
    pub modified_ms: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMapDto {
    pub entries: Vec<MapEntryDto>,
    /// 到了条数上限没列完
    pub truncated: bool,
}

fn map_walk(root: &Path, dir: &Path, depth: usize, out: &mut Vec<MapEntryDto>, truncated: &mut bool) {
    if *truncated {
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else { return };
    let mut items: Vec<_> = rd.flatten().collect();
    items.sort_by_key(|e| e.file_name());
    for e in items {
        let name = e.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        // symlink_metadata：不跟符号链接（可能指到项目外或成环）
        let Ok(meta) = e.path().symlink_metadata() else { continue };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            if depth + 1 < MAP_DEPTH && !MAP_SKIP_DIRS.contains(&name.as_str()) {
                map_walk(root, &e.path(), depth + 1, out, truncated);
            }
            continue;
        }
        if out.len() >= MAP_CAP {
            *truncated = true;
            return;
        }
        let rel = e.path().strip_prefix(root).map(|p| p.to_path_buf()).unwrap_or_else(|_| PathBuf::from(&name));
        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        out.push(MapEntryDto {
            path: rel.components().map(|c| c.as_os_str().to_string_lossy().to_string()).collect::<Vec<_>>().join("/"),
            size: meta.len(),
            modified_ms,
        });
    }
}

pub(crate) fn project_map_sync(project_root: &str) -> Result<ProjectMapDto, String> {
    let root = PathBuf::from(crate::sessions::expand_tilde(project_root));
    if !root.is_dir() {
        return Err(format!("项目目录不存在：{}", crate::paths::strip_verbatim(root).display()));
    }
    let mut entries = Vec::new();
    let mut truncated = false;
    map_walk(&root, &root, 0, &mut entries, &mut truncated);
    Ok(ProjectMapDto { entries, truncated })
}

/// 项目地图：项目根下的文件清单（路径、大小、修改时间），只列不读
#[tauri::command]
pub async fn project_file_map(project_root: String) -> Result<ProjectMapDto, String> {
    tauri::async_runtime::spawn_blocking(move || project_map_sync(&project_root))
        .await
        .map_err(|e| e.to_string())?
}

// ===== 说明书检索（2026-11-04 用户：「问怎么换模型也要看项目记录吗」）=====
// 「怎么用 Mesa」一类问题不拼项目快照，改翻说明书：说明书随应用打包（编译期读进来），按问题挑最相关的几段。
// 切分口径：按标题记下所在小节，按空行切段（列表紧跟在引导句后面不空行，会和引导句在同一段）；
// 打分用汉字两两相邻的字组与英文词，罕见的词分量重（idf），标题里出现的加倍。

const USER_GUIDE: &str = include_str!("../../docs/guide/user-guide.md");
const GUIDE_HIT_CAP: usize = 1400;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GuideHitDto {
    /// 所在小节标题（如「8.1 聊天 / 终端」）
    pub heading: String,
    pub text: String,
}

struct GuidePara {
    heading: String,
    /// 在本小节里是第几段（0 起）
    pos: usize,
    text: String,
    grams: std::collections::HashSet<String>,
    heading_grams: std::collections::HashSet<String>,
}

/// 字组：连续汉字两两相邻取一组；英文 / 数字按词（两个字符以上），一律小写
pub(crate) fn guide_grams(text: &str) -> std::collections::HashSet<String> {
    let mut out = std::collections::HashSet::new();
    let mut han: Vec<char> = Vec::new();
    let mut word = String::new();
    let flush_han = |han: &mut Vec<char>, out: &mut std::collections::HashSet<String>| {
        for pair in han.windows(2) {
            out.insert(pair.iter().collect());
        }
        han.clear();
    };
    for ch in text.chars() {
        let is_han = ('\u{4e00}'..='\u{9fff}').contains(&ch);
        if is_han {
            if word.chars().count() >= 2 {
                out.insert(std::mem::take(&mut word));
            }
            word.clear();
            han.push(ch);
        } else {
            flush_han(&mut han, &mut out);
            if ch.is_ascii_alphanumeric() {
                word.push(ch.to_ascii_lowercase());
            } else {
                if word.chars().count() >= 2 {
                    out.insert(std::mem::take(&mut word));
                }
                word.clear();
            }
        }
    }
    flush_han(&mut han, &mut out);
    if word.chars().count() >= 2 {
        out.insert(word);
    }
    out
}

/// 问句里不带意思的词（问法、语气、人称），去掉再取字组，免得「怎么」「如何」把所有段都匹配上
const QUESTION_FILLERS: &[&str] = &[
    "怎么样", "怎么办", "怎么", "如何", "怎样", "在哪里", "在哪儿", "在哪", "哪里", "哪儿", "能不能", "可不可以", "可以", "是不是",
    "什么", "一下", "我想", "我要", "请问", "为什么", "这个", "那个", "应该", "需要", "吗", "呢", "吧", "啊", "的", "了", "我", "你",
];

fn guide_paras() -> &'static Vec<GuidePara> {
    static PARAS: std::sync::OnceLock<Vec<GuidePara>> = std::sync::OnceLock::new();
    PARAS.get_or_init(|| {
        let mut out = Vec::new();
        let mut heading = String::new();
        let mut buf: Vec<&str> = Vec::new();
        let mut in_comment = false;
        let push = |heading: &str, buf: &mut Vec<&str>, out: &mut Vec<GuidePara>| {
            let text = buf.join("\n").trim().to_string();
            buf.clear();
            // 目录那一节只是链接清单，不进检索
            if text.chars().count() < 12 || heading.is_empty() || heading == "目录" {
                return;
            }
            let pos = out.iter().rev().take_while(|p: &&GuidePara| p.heading == heading).count();
            out.push(GuidePara {
                heading: heading.to_string(),
                pos,
                grams: guide_grams(&text),
                heading_grams: guide_grams(heading),
                text,
            });
        };
        for line in USER_GUIDE.lines() {
            let t = line.trim();
            if in_comment {
                if t.contains("-->") {
                    in_comment = false;
                }
                continue;
            }
            if t.starts_with("<!--") {
                in_comment = !t.contains("-->");
                continue;
            }
            if t.starts_with('#') {
                push(&heading, &mut buf, &mut out);
                heading = t.trim_start_matches('#').trim().to_string();
                continue;
            }
            // 后补素材位不进检索
            if t.starts_with("【配图】") || t.starts_with("【配视频】") || t.starts_with("> 【配") {
                continue;
            }
            if t.is_empty() {
                push(&heading, &mut buf, &mut out);
            } else {
                buf.push(line);
            }
        }
        push(&heading, &mut buf, &mut out);
        out
    })
}

/// 常问的几类「怎么用」直接指到说明书对应处（光靠字面匹配，「换模型」会先翻到「雷达解读换模型」这种偏门段落）：
/// 问句里有左边任一词，就给右边这些小节（标题包含）或段落（以它开头）加重分
const GUIDE_TOPICS: &[(&[&str], &[&str])] = &[
    (&["模型", "思考档", "思考强度"], &["**换 Agent、模型和思考强度**", "9.7 思考档位"]),
    (&["连接", "中转", "密钥", "apikey", "网关"], &["9.2 加一条连接"]),
    (&["官方", "订阅", "登录"], &["9.3 官方订阅"]),
    (&["默认agent", "分工", "成员", "绑定", "专属"], &["**成员页签**"]),
    (&["全局"], &["9.6 两种「生效」别混"]),
    (&["技能", "skill"], &["10 技能页"]),
    (&["mcp"], &["11 MCP 页"]),
    (&["主题", "深色", "浅色", "外观", "字号", "字体"], &["13.1 外观"]),
    (&["快捷键"], &["13.4 快捷键"]),
    (&["更新", "升级", "新版"], &["检查更新"]),
    (&["反馈", "提需求", "bug"], &["反馈与提需求"]),
    (&["定时", "雷达"], &["5.2 新建定时任务", "5.1 文献雷达"]),
    (&["评审", "保存进项目", "采纳"], &["4.9 评审页"]),
    (&["用量", "花费", "余额", "费用"], &["12 用量页"]),
    (&["飞书", "机器人", "手机问", "手机上用"], &["8.4.3 在手机上用项目助手", "8.4.5 手机工作台"]),
    (&["手机工作台", "tailscale", "pwa", "手机看文件", "远程"], &["8.4.5 手机工作台"]),
    (&["手机", "扫码", "传图", "拍照"], &["8.4.2 从手机添加", "8.4.5 手机工作台", "8.4.3 在手机上用项目助手"]),
    (&["桌宠", "桌面小人"], &["8.4.4 桌宠"]),
    (&["研讨", "几家一起", "多模型"], &["7.4 研讨"]),
    (&["接力", "换一家", "中途换"], &["聊到一半换一家 AI 接着做"]),
    (&["我的任务", "任务包", "导入任务", "导出任务"], &["我的任务：把调顺的步骤存下来"]),
    (&["批注", "word批注", "导师批注"], &["导师和合作者的 Word 批注"]),
    (&["人工请求", "等我拍板"], &["在卡片上回答人工请求"]),
    (&["代理", "翻墙", "网络测试", "线路"], &["13.6 网络"]),
    (&["zotero", "endnote", "文献库", "bib"], &["14.3 引用与文献库"]),
    (&["研究档案", "跨项目记忆"], &["13.12 研究档案"]),
    (&["瘦身", "413", "bodytoolarge"], &["7.2 对话卡在"]),
    (&["添加项目", "新建项目", "加项目"], &["3.2 添加项目"]),
    (&["出图", "画图", "生成图片"], &["9.8 出图模型"]),
    (&["项目助手", "小桌"], &["**项目助手：看不懂、出错了，问它**"]),
];

fn topic_boost(question: &str, para: &GuidePara) -> f64 {
    let q: String = question.to_lowercase().chars().filter(|c| !c.is_whitespace()).collect();
    let mut boost = 0.0;
    for (words, anchors) in GUIDE_TOPICS {
        if !words.iter().any(|w| q.contains(w)) {
            continue;
        }
        for anchor in *anchors {
            if para.text.starts_with(anchor) {
                boost += 60.0;
            } else if para.heading.contains(anchor) {
                boost += (40.0 - para.pos as f64 * 6.0).max(8.0);
            }
        }
    }
    boost
}

pub(crate) fn guide_search(question: &str, limit: usize) -> Vec<GuideHitDto> {
    let mut q = question.to_string();
    for filler in QUESTION_FILLERS {
        q = q.replace(filler, " ");
    }
    let grams = guide_grams(&q);
    if grams.is_empty() && !GUIDE_TOPICS.iter().any(|(words, _)| words.iter().any(|w| question.to_lowercase().contains(w))) {
        return Vec::new();
    }
    let paras = guide_paras();
    let n = paras.len() as f64;
    let weights: Vec<(&String, f64)> = grams
        .iter()
        .map(|g| {
            let df = paras.iter().filter(|p| p.grams.contains(g) || p.heading_grams.contains(g)).count() as f64;
            (g, ((n + 1.0) / (df + 1.0)).ln())
        })
        .filter(|(_, w)| *w > 0.0)
        .collect();
    let mut scored: Vec<(usize, f64)> = paras
        .iter()
        .enumerate()
        .map(|(i, p)| {
            let score: f64 = weights
                .iter()
                .map(|(g, w)| {
                    let mut s = 0.0;
                    if p.grams.contains(*g) {
                        s += 1.0;
                    }
                    if p.heading_grams.contains(*g) {
                        s += 2.0;
                    }
                    s * w
                })
                .sum::<f64>()
                + topic_boost(question, p);
            (i, score)
        })
        .filter(|(_, s)| *s > 0.0)
        .collect();
    scored.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    let mut used = std::collections::HashSet::new();
    let mut out = Vec::new();
    for (i, _) in scored {
        if out.len() >= limit {
            break;
        }
        if used.contains(&i) {
            continue;
        }
        // 带上同一小节里紧跟的两段（引导句后面常是分条说明）
        let mut text = String::new();
        for j in i..(i + 3).min(paras.len()) {
            if paras[j].heading != paras[i].heading || used.contains(&j) {
                break;
            }
            used.insert(j);
            if !text.is_empty() {
                text.push_str("\n\n");
            }
            text.push_str(&paras[j].text);
            if text.chars().count() >= GUIDE_HIT_CAP {
                break;
            }
        }
        out.push(GuideHitDto { heading: paras[i].heading.clone(), text: truncate(&text, GUIDE_HIT_CAP) });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn v40_legacy_assistant_route_keeps_project_history_and_creates_no_directory() {
        let home = std::env::temp_dir().join(format!("mesa-assistant-v40-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&home).unwrap();
        let _guard = crate::storage::redirect_config_root(&home);
        let old_project = home.join("original").join("Review");
        let same_name = home.join("another").join("Review");
        let old_path = old_project.to_str().unwrap();
        let same_name_path = same_name.to_str().unwrap();
        // 旧记录没有后续版本加入的提议与席位字段。
        let legacy = br#"{"at":"2026-12-17T00:00:00Z","question":"Locate the outline","answer":"outline.md:3","connection":"local","basis":""}"#;
        let directory = project_dir(old_path).unwrap();
        fs::create_dir_all(&directory).unwrap();
        let record = directory.join(LOG_FILE);
        fs::write(&record, legacy).unwrap();
        let rows = assistant_log_read_sync(old_path).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].answer, "outline.md:3");
        assert!(assistant_log_read_sync(same_name_path).unwrap().is_empty());
        assert!(!project_dir(same_name_path).unwrap().exists());
        assert!(!same_name.exists());
        assert_eq!(fs::read(&record).unwrap(), legacy);
        fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn project_map_lists_files_and_skips_hidden_deps_and_symlinks() {
        let dir = std::env::temp_dir().join(format!("mesa-map-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("data/raw")).unwrap();
        fs::create_dir_all(dir.join(".git")).unwrap();
        fs::create_dir_all(dir.join("node_modules/x")).unwrap();
        fs::write(dir.join("data/raw/a.csv"), "1,2\n").unwrap();
        fs::write(dir.join("lab.md"), "记录").unwrap();
        fs::write(dir.join(".env"), "SECRET=1").unwrap();
        fs::write(dir.join(".git/HEAD"), "ref").unwrap();
        fs::write(dir.join("node_modules/x/i.js"), "").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&dir, dir.join("loop")).unwrap();
        let map = project_map_sync(&dir.to_string_lossy()).unwrap();
        let paths: Vec<_> = map.entries.iter().map(|e| e.path.as_str()).collect();
        assert_eq!(paths, vec!["data/raw/a.csv", "lab.md"]);
        assert_eq!(map.entries[0].size, 4);
        assert!(!map.truncated);
        let _ = fs::remove_dir_all(&dir);
    }

    fn at(minutes_ago: i64) -> String {
        (now_fixed() - chrono::Duration::minutes(minutes_ago)).to_rfc3339()
    }

    fn row(command: &str, message: &str, minutes_ago: i64) -> MesaErrorDto {
        MesaErrorDto {
            at: at(minutes_ago),
            first_at: at(minutes_ago),
            count: 1,
            source: "invoke".into(),
            command: command.into(),
            message: message.into(),
            notice: None,
            version: "0".into(),
        }
    }

    #[test]
    fn guide_search_finds_the_model_switch_section() {
        let hits = guide_search("如何跟换模型", 4);
        assert!(!hits.is_empty());
        assert!(
            hits.iter().any(|h| h.text.contains("模型 · 思考")),
            "换模型应翻到「模型 · 思考档」那一段：{:?}",
            hits.iter().map(|h| &h.heading).collect::<Vec<_>>()
        );
        assert!(guide_search("怎么 如何 吗", 4).is_empty(), "只有问法没有内容时不乱翻");
        assert!(hits.iter().all(|h| h.text.chars().count() <= GUIDE_HIT_CAP + 10));
    }

    #[test]
    fn every_guide_topic_anchor_still_exists() {
        // 说明书改了标题 / 引导句，这里会红：同步改 GUIDE_TOPICS，免得「怎么换模型」又翻到偏门段落
        let paras = guide_paras();
        for (_, anchors) in GUIDE_TOPICS {
            for anchor in *anchors {
                assert!(
                    paras.iter().any(|p| p.text.starts_with(anchor) || p.heading.contains(anchor)),
                    "说明书里找不到 GUIDE_TOPICS 的锚点：{anchor}"
                );
            }
        }
    }

    #[test]
    fn guide_section_cuts_at_the_next_sibling_heading() {
        let sec = guide_section("9.7 思考档位").unwrap();
        assert!(sec.starts_with("### 9.7 思考档位"));
        assert!(!sec.contains("### 9.8"), "到下一节为止");
        assert!(guide_section("没有这一节").is_none());
    }

    #[test]
    fn guide_grams_pairs_han_and_keeps_words() {
        let g = guide_grams("换 Claude 模型");
        assert!(g.contains("claude"));
        assert!(g.contains("模型"));
        assert!(!g.contains("换"));
    }

    #[test]
    fn stream_state_collects_claude_text_and_steps() {
        let mut st = StreamState::new("/p/x".into());
        st.secrets.clear();
        let start = r#"{"type":"stream_event","event":{"type":"message_start"}}"#;
        assert!(st.handle_line(start).is_none());
        let d1 = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"我先看看"}}}"#;
        assert_eq!(st.handle_line(d1).unwrap().text.as_deref(), Some("我先看看"));
        let tool = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read","input":{"file_path":"/p/x/scripts/clean.py"}}]}}"#;
        // 调只读工具时立刻清掉工具前的「我先看看」过渡语，并推出步骤
        let tool_up = st.handle_line(tool).unwrap();
        assert_eq!(tool_up.step.as_deref(), Some("读 scripts/clean.py"));
        assert_eq!(tool_up.text.as_deref(), Some(""));
        assert!(st.handle_line(start).is_none());
        let d2 = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"原因是"}}}"#;
        assert_eq!(st.handle_line(d2).unwrap().text.as_deref(), Some("原因是"));
        // 120ms 内的下一片先攒着不推
        let d3 = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"列名"}}}"#;
        assert!(st.handle_line(d3).is_none());
        assert_eq!(st.text, "原因是列名");
        assert!(st.handle_line("not json").is_none());
        assert!(st.handle_line(r#"{"type":"result","result":"x"}"#).is_none());
    }

    #[test]
    fn stream_state_reads_codex_events() {
        let mut st = StreamState::new("/p/x".into());
        st.secrets.clear();
        let cmd = r#"{"type":"item.started","item":{"type":"command_execution","command":"/bin/zsh -lc 'cat -n scripts/clean.py'"}}"#;
        assert_eq!(st.handle_line(cmd).unwrap().step.as_deref(), Some("读 scripts/clean.py"));
        // 同一条命令结束时再报一次：不重复推
        let done = r#"{"type":"item.completed","item":{"type":"command_execution","command":"/bin/zsh -lc 'cat -n scripts/clean.py'"}}"#;
        assert!(st.handle_line(done).is_none());
        let msg = r#"{"type":"item.completed","item":{"type":"agent_message","text":"报错出在第 3 行"}}"#;
        assert_eq!(st.handle_line(msg).unwrap().text.as_deref(), Some("报错出在第 3 行"));
        let mut secret = StreamState::new("/".into());
        secret.secrets = vec!["sk-abcdefgh12345678".into()];
        assert!(!secret.redacted("key sk-abcdefgh12345678 here").contains("abcdefgh12345678"));
    }

    #[test]
    fn stream_state_reads_kimi_grok_and_agy_events() {
        // Kimi stream-json：读文件调工具会清掉过渡字并推出步骤，终局回答跳过 think
        let mut ks = StreamState::new("/p/x".into());
        ks.secrets.clear();
        let k_tool = r#"{"role":"assistant","content":[{"type":"think","think":"先看文件"},{"type":"text","text":"我先读"}],"tool_calls":[{"id":"c1","type":"function","function":{"name":"Read","arguments":"{\"path\":\"/p/x/notes/a.md\"}"}}]}"#;
        assert_eq!(ks.handle_line(k_tool).unwrap().step.as_deref(), Some("读 notes/a.md"));
        let k_img = r#"{"role":"assistant","tool_calls":[{"id":"c2","type":"function","function":{"name":"ReadMediaFile","arguments":"{\"path\":\"/p/x/shot.png\"}"}}]}"#;
        assert_eq!(ks.handle_line(k_img).unwrap().step.as_deref(), Some("读 shot.png"));
        let k_ans = r#"{"role":"assistant","content":[{"type":"think","think":"核对完毕"},{"type":"text","text":"结论在第 5 行"}]}"#;
        assert_eq!(ks.handle_line(k_ans).unwrap().text.as_deref(), Some("结论在第 5 行"));

        // Grok streaming-json：工具前的过渡字清空，read_file / list_dir / grep 都转白话步骤
        let mut gs = StreamState::new("/p/x".into());
        gs.secrets.clear();
        assert_eq!(gs.handle_line(r#"{"type":"text","data":"先查"}"#).unwrap().text.as_deref(), Some("先查"));
        let g_tool = r#"{"type":"tool_call","toolName":"read_file","rawInput":{"target_file":"/p/x/data/clean.csv"}}"#;
        let g_up = gs.handle_line(g_tool).unwrap();
        assert_eq!(g_up.text.as_deref(), Some(""));
        assert_eq!(g_up.step.as_deref(), Some("读 data/clean.csv"));
        let g_dir = r#"{"type":"tool_call","toolName":"list_dir","rawInput":{"target_directory":"/p/x"}}"#;
        assert_eq!(gs.handle_line(g_dir).unwrap().step.as_deref(), Some("列项目文件"));
        assert_eq!(gs.handle_line(r#"{"type":"text","data":"核对通过"}"#).unwrap().text.as_deref(), Some("核对通过"));

        // Antigravity CLI stream-json：跳过 user_input，只收 agent_response 的 text_delta
        let mut ags = StreamState::new("/p/x".into());
        ags.secrets.clear();
        assert!(ags.handle_line(r#"{"event":"step_update","step_update":{"step_type":"user_input","text_delta":"问题"}}"#).is_none());
        assert_eq!(
            ags.handle_line(r#"{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"Agy 回答"}}"#)
                .unwrap()
                .text
                .as_deref(),
            Some("Agy 回答")
        );
    }

    #[test]
    fn shell_commands_read_as_plain_words() {
        let mut st = StreamState::new("/p/x".into());
        st.secrets.clear();
        let say = |c: &str| st.command_step(c);
        assert_eq!(say(r#"/bin/zsh -lc "find . -maxdepth 3 -type f | sed 's|^\./||' | sort""#), "列项目文件");
        assert_eq!(say("/bin/zsh -lc \"rg --files --hidden -g '!.git'\""), "列项目文件");
        assert_eq!(
            say("/bin/zsh -lc 'cat .ccode/drafts/lit-search.md && cat .ccode/project.toml'"),
            "读 .ccode/drafts/lit-search.md、.ccode/project.toml"
        );
        assert_eq!(
            say("/bin/zsh -c 'cat .ccode/ai-usage.md; echo ---; cat .ccode/help-wanted.md'"),
            "读 .ccode/ai-usage.md、.ccode/help-wanted.md"
        );
        assert_eq!(say("/bin/zsh -c \"sed -n '1,120p' .ccode/drafts/lit-search.md\""), "读 .ccode/drafts/lit-search.md");
        assert_eq!(say("head -n 40 /p/x/notes/a.md 2>/dev/null"), "读 notes/a.md");
        assert_eq!(say("rg -n -g '*.md' \"Mg-S\" notes"), "搜「Mg-S」");
        assert_eq!(say("grep -rn -e 'polysulfide' papers"), "搜「polysulfide」");
        assert_eq!(say("find papers -name '*.pdf'"), "搜「*.pdf」");
        assert_eq!(say("ls -la notes"), "看目录 notes");
        assert_eq!(say("ls"), "列项目文件");
        assert_eq!(say("cat a.md b.md c.md d.md"), "读 a.md、b.md、c.md 等 4 份");
        assert_eq!(say("jq '.items | length' papers/included.json"), "读 papers/included.json");
        assert_eq!(say("python3 -c 'import json, sys; print(len(json.load(open(sys.argv[1]))))' data/a.json"), "读 data/a.json");
        assert_eq!(say("python3 -c 'import json; print(1)'"), "核对数据与字段");
        assert_eq!(say("git status -s"), "看 Git 状态");
        assert_eq!(say("git diff --stat"), "看改动差异");
        assert_eq!(say("git log -n 5 --oneline"), "看提交记录");
        // 认不出的照原样
        assert_eq!(say("/bin/zsh -lc 'python3 scripts/check.py'"), "查看：python3 scripts/check.py");
        assert_eq!(say("cat a.md | python3 x.py"), "查看：cat a.md | python3 x.py");
    }

    #[test]
    fn same_error_within_ten_minutes_only_counts_up() {
        let rows = vec![row("save_step", "nothing added", 3)];
        let merged = merge_error(rows, row("save_step", "nothing added", 0), now_fixed());
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].count, 2);
        let merged = merge_error(merged, row("save_step", "other", 0), now_fixed());
        assert_eq!(merged.len(), 2);
        let old = vec![row("save_step", "nothing added", 30)];
        assert_eq!(merge_error(old, row("save_step", "nothing added", 0), now_fixed()).len(), 2);
    }

    #[test]
    fn old_rows_expire_and_cap_holds() {
        let rows = vec![row("a", "x", 60 * 24 * 31)];
        let merged = merge_error(rows, row("b", "y", 0), now_fixed());
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].command, "b");
        let many: Vec<_> = (0..ERRORS_CAP).map(|i| row("c", &i.to_string(), 0)).collect();
        let merged = merge_error(many, row("c", "new", 0), now_fixed());
        assert_eq!(merged.len(), ERRORS_CAP);
        assert_eq!(merged.last().unwrap().message, "new");
        assert_eq!(merged[0].message, "1");
    }

    #[test]
    fn routine_not_found_is_only_kept_with_a_notice() {
        let tmp = std::env::temp_dir().join(format!("mesa-assistant-routine-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let _guard = crate::storage::redirect_config_root(&tmp);
        record_error_sync("/p/r", "invoke", "read_file_preview", "路径不可读: No such file or directory (os error 2)", None).unwrap();
        assert!(read_jsonl::<MesaErrorDto>(&project_dir("/p/r").unwrap().join(ERRORS_FILE)).is_empty());
        record_error_sync("/p/r", "invoke", "save_step", "路径不可读: No such file or directory (os error 2)", Some("保存失败")).unwrap();
        record_error_sync("/p/r", "invoke", "workspace_review", "评审基线写入失败", None).unwrap();
        let rows: Vec<MesaErrorDto> = read_jsonl(&project_dir("/p/r").unwrap().join(ERRORS_FILE));
        assert_eq!(rows.len(), 2, "配上提示的例行失败、真正的失败都记");
        assert!(is_routine_failure("读取目录失败: Not a directory (os error 20)"));
        assert!(is_routine_failure("读取目录失败: 系统找不到指定的路径。 (os error 3)"));
        assert!(is_routine_failure("读取目录失败: 目录名称无效。 (os error 267)"));
        assert!(!is_routine_failure("写入失败: 拒绝访问。 (os error 5)"));
        assert!(!is_routine_failure("路径不在项目/登记资源/工作区/终端目录范围内，拒绝读取"));
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn notice_attaches_only_to_fresh_unmatched_row() {
        let mut rows = vec![row("a", "x", 0)];
        assert!(attach_notice(&mut rows, "保存失败：x", now_fixed()));
        assert_eq!(rows[0].notice.as_deref(), Some("保存失败：x"));
        assert!(!attach_notice(&mut rows, "又一句", now_fixed()), "已配过提示的不再配");
        let mut stale = vec![row("a", "x", 2)];
        assert!(!attach_notice(&mut stale, "晚到的提示", now_fixed()));
    }


    #[test]
    fn records_and_turns_live_per_project_in_config_dir() {
        let tmp = std::env::temp_dir().join(format!("mesa-assistant-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let _guard = crate::storage::redirect_config_root(&tmp);
        record_error_sync("/p/one", "invoke", "save_step", "boom", None).unwrap();
        record_error_sync("/p/one", "toast", "", "", Some("保存进项目失败：boom")).unwrap();
        record_error_sync("/p/two", "invoke", "x", "other", None).unwrap();
        let one: Vec<MesaErrorDto> = read_jsonl(&project_dir("/p/one").unwrap().join(ERRORS_FILE));
        assert_eq!(one.len(), 1, "提示补到了刚才那条后台失败上");
        assert_eq!(one[0].notice.as_deref(), Some("保存进项目失败：boom"));
        assert!(!project_dir("/p/one").unwrap().starts_with("/p/one"), "不写进项目目录");
        assert!(record_error_sync("/p/one", "weird", "", "x", None).is_err());
        append_turn("/p/one", AssistantTurnDto { at: at(0), question: "q".into(), answer: "a".into(), connection: String::new(), basis: String::new(), cost_usd: None, dispatched: None, echo_of: None, proposals: None, member: None }).unwrap();
        let rec = DispatchRecordDto {
            at: at(0),
            target: "step".into(),
            step: Some(2),
            title: "修列名".into(),
            mode: "mail".into(),
            mail_id: Some("m1".into()),
            task_id: None,
            worktree_path: Some("/w/s2".into()),
            note: "已留话".into(),
            base_ahead: Some(2),
            echoed: None,
            echoed_at: None,
        };
        let json = serde_json::to_string(&rec).unwrap();
        assert!(json.contains("\"baseAhead\":2"), "DTO 序列化保持 camelCase: {json}");
        let at0 = read_jsonl::<AssistantTurnDto>(&project_dir("/p/one").unwrap().join(LOG_FILE))[0].at.clone();
        mark_dispatched_sync("/p/one", &at0, rec.clone()).unwrap();
        let turns: Vec<AssistantTurnDto> = read_jsonl(&project_dir("/p/one").unwrap().join(LOG_FILE));
        assert_eq!(turns[0].dispatched.as_ref(), Some(&rec));
        assert!(mark_dispatched_sync("/p/one", "nope", rec).is_err(), "找不到那一轮就报错，不乱记");
        let turns: Vec<AssistantTurnDto> = read_jsonl(&project_dir("/p/one").unwrap().join(LOG_FILE));
        assert_eq!(turns.len(), 1);
        let none: Vec<AssistantTurnDto> = read_jsonl(&project_dir("/p/two").unwrap().join(LOG_FILE));
        assert!(none.is_empty());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn dispatched_turns_survive_trim_and_echo_once_per_stage() {
        let tmp = std::env::temp_dir().join(format!("mesa-echo-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let _guard = crate::storage::redirect_config_root(&tmp);
        let turn = |i: usize| AssistantTurnDto {
            at: format!("2026-11-05T10:{:02}:{:02}+08:00", i / 60, i % 60),
            question: format!("q{i}"),
            answer: "a".into(),
            connection: String::new(),
            basis: String::new(),
            cost_usd: None,
            dispatched: None,
            echo_of: None,
            proposals: None,
            member: None,
        };
        // 上限裁剪：派过活的那一轮最旧也留着
        let mut rows: Vec<AssistantTurnDto> = (0..5).map(turn).collect();
        rows[0].dispatched = Some(DispatchRecordDto {
            at: now_fixed().to_rfc3339(),
            target: "goal".into(),
            step: None,
            title: "组会汇报".into(),
            mode: "goal".into(),
            mail_id: None,
            task_id: Some("t1".into()),
            worktree_path: None,
            note: String::new(),
            base_ahead: None,
            echoed: None,
            echoed_at: None,
        });
        trim_log(&mut rows, 3);
        assert_eq!(rows.iter().map(|r| r.question.as_str()).collect::<Vec<_>>(), vec!["q0", "q3", "q4"]);

        append_turn("/p/echo", turn(0)).unwrap();
        let at0 = turn(0).at;
        let mut rec = rows[0].dispatched.clone().unwrap();
        rec.note = "已记成目标".into();
        mark_dispatched_sync("/p/echo", &at0, rec).unwrap();
        let open = open_dispatches_sync(now_fixed());
        assert_eq!(open.len(), 1);
        assert_eq!(open[0].project_root, "/p/echo", "从 root.txt 反查到项目");
        let echo = echo_sync("/p/echo", &at0, "review", "「组会汇报」做完了，等你验收。").unwrap().unwrap();
        assert_eq!(echo.echo_of.as_deref(), Some(at0.as_str()));
        assert!(echo.question.is_empty());
        assert!(echo_sync("/p/echo", &at0, "review", "再说一遍").unwrap().is_none(), "同一阶段只补一次");
        assert!(echo_sync("/p/echo", &at0, "accepted", "").unwrap().is_none(), "已验收只记阶段不补话");
        assert!(open_dispatches_sync(now_fixed()).is_empty(), "已验收不再跟");
        let log: Vec<AssistantTurnDto> = read_jsonl(&project_dir("/p/echo").unwrap().join(LOG_FILE));
        assert_eq!(log.len(), 2);
        assert!(echo_sync("/p/echo", &at0, "weird", "").is_err());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn clear_log_keeps_open_dispatches_and_echoes_when_requested() {
        let tmp = std::env::temp_dir().join(format!("mesa-clear-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let _guard = crate::storage::redirect_config_root(&tmp);
        let now = now_fixed();
        let mk_turn = |at_s: &str, q: &str, dispatched: Option<DispatchRecordDto>, echo_of: Option<&str>| AssistantTurnDto {
            at: at_s.into(),
            question: q.into(),
            answer: "a".into(),
            connection: String::new(),
            basis: String::new(),
            cost_usd: None,
            dispatched,
            echo_of: echo_of.map(Into::into),
            proposals: None,
            member: None,
        };
        let mk_rec = |echoed: Option<&str>| DispatchRecordDto {
            at: now.to_rfc3339(),
            target: "goal".into(),
            step: None,
            title: "活".into(),
            mode: "goal".into(),
            mail_id: None,
            task_id: Some("t1".into()),
            worktree_path: None,
            note: String::new(),
            base_ahead: None,
            echoed: echoed.map(Into::into),
            echoed_at: None,
        };
        append_turn("/p/c", mk_turn("t-qa", "普通问题", None, None)).unwrap();
        append_turn("/p/c", mk_turn("t-open", "在途派活", Some(mk_rec(Some("review"))), None)).unwrap();
        append_turn("/p/c", mk_turn("t-echo", "", None, Some("t-open"))).unwrap();
        append_turn("/p/c", mk_turn("t-done", "已验收派活", Some(mk_rec(Some("accepted"))), None)).unwrap();
        append_turn("/p/c", mk_turn("t-done-echo", "", None, Some("t-done"))).unwrap();

        let kept = clear_log_sync("/p/c", true, now).unwrap();
        assert_eq!(kept, 4, "清空闲聊时保留在途与已完成派活及其回音，供线程历史与过程报告回溯");
        let left: Vec<AssistantTurnDto> = read_jsonl(&project_dir("/p/c").unwrap().join(LOG_FILE));
        assert_eq!(
            left.iter().map(|r| r.at.as_str()).collect::<Vec<_>>(),
            vec!["t-open", "t-echo", "t-done", "t-done-echo"]
        );

        assert_eq!(clear_log_sync("/p/c", false, now).unwrap(), 0);
        assert!(read_jsonl::<AssistantTurnDto>(&project_dir("/p/c").unwrap().join(LOG_FILE)).is_empty());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn missing_paths_accepts_files_and_dirs_and_ignores_unsafe_patterns() {
        let tmp = std::env::temp_dir().join(format!("mesa-paths-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(tmp.join("data/raw")).unwrap();
        fs::create_dir_all(tmp.join("papers")).unwrap();
        fs::write(tmp.join("papers/included.md"), b"# ok").unwrap();
        let root = tmp.to_string_lossy().to_string();
        let missing = missing_paths_sync(
            &root,
            vec![
                "papers/included.md".into(),
                "data/raw/".into(),
                "data/missing.csv".into(),
                "lab/not_yet/".into(),
                "papers/*.pdf".into(),
                "../outside.md".into(),
                "/abs/path.md".into(),
            ],
        );
        assert_eq!(missing, vec!["data/missing.csv", "lab/not_yet/"]);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn cancel_marks_pending_stream_and_guard_cleans_up() {
        let id = format!("stream-test-{}", uuid::Uuid::new_v4());
        assert!(!project_assistant_cancel(id.clone()));
        active_streams().lock().unwrap().insert(id.clone(), ActiveStream::Pending);
        let guard = StreamGuard(Some(id.clone()));
        assert!(project_assistant_cancel(id.clone()));
        assert!(matches!(
            active_streams().lock().unwrap().get(&id),
            Some(ActiveStream::Cancelled)
        ));
        drop(guard);
        assert!(!active_streams().lock().unwrap().contains_key(&id));
    }

    #[test]
    fn agent_args_and_mcp_stream_steps_and_session_lifecycle() {
        let helper = Path::new("/app/mesa_helper");
        let root = Path::new("/p/demo");
        let props = Path::new("/tmp/p.json");
        let mcp = Path::new("/tmp/mcp.json");

        // Claude Code 首轮与续轮参数
        let c1 = crate::ai::assistant_agent_args(
            "claude-code",
            &[],
            "sys",
            "现在到哪了",
            None,
            Some("sid-1"),
            Some(mcp),
            helper,
            root,
            props,
            &["/w/s1".into()],
            &[],
        )
        .unwrap();
        assert!(c1.contains(&"--strict-mcp-config".to_string()));
        assert!(c1.contains(&"--session-id".to_string()));
        assert!(c1.contains(&"sid-1".to_string()));
        assert!(c1.contains(&"--add-dir".to_string()));
        assert!(!c1.contains(&"--no-session-persistence".to_string()));

        let c2 = crate::ai::assistant_agent_args(
            "claude-code",
            &[],
            "sys",
            "接着查第 3 步",
            Some("sid-1"),
            None,
            Some(mcp),
            helper,
            root,
            props,
            &[],
            &[],
        )
        .unwrap();
        assert!(c2.contains(&"--resume".to_string()));
        assert!(c2.contains(&"sid-1".to_string()));

        // Codex 首轮与续轮参数（续轮用 -c sandbox_mode="read-only"，不传无效的 -s）
        let x1 = crate::ai::assistant_agent_args(
            "codex",
            &["-s".into(), "workspace-write".into(), "-m".into(), "gpt-5".into()],
            "sys",
            "q1",
            None,
            None,
            None,
            helper,
            root,
            props,
            &[],
            &[],
        )
        .unwrap();
        assert_eq!(&x1[0..2], &["exec", "--skip-git-repo-check"]);
        assert!(x1.contains(&"read-only".to_string()));
        assert!(!x1.contains(&"workspace-write".to_string()));

        let x2 = crate::ai::assistant_agent_args(
            "codex",
            &["-m".into(), "gpt-5".into()],
            "sys",
            "q2",
            Some("codex-sid"),
            None,
            None,
            helper,
            root,
            props,
            &[],
            &[],
        )
        .unwrap();
        assert_eq!(&x2[0..3], &["exec", "resume", "--skip-git-repo-check"]);
        assert!(x2.contains(&r#"sandbox_mode="read-only""#.to_string()));
        assert!(x2.contains(&"codex-sid".to_string()));

        // 非第一档 CLI 返回 None 走同源回落
        assert!(crate::ai::assistant_agent_args("agy", &[], "s", "q", None, None, None, helper, root, props, &[], &[]).is_none());

        // StreamState 识别 Claude & Codex MCP 工具名
        let mut st = StreamState::new("/p/demo".into());
        let u1 = st
            .handle_line(r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"mcp__mesa__project_overview","input":{}}]}}"#)
            .unwrap();
        assert_eq!(u1.step.as_deref(), Some("查看项目总览"));
        let u2 = st
            .handle_line(r#"{"type":"item.started","item":{"type":"mcp_tool_call","tool":"step_detail","arguments":{"step":3}}}"#)
            .unwrap();
        assert_eq!(u2.step.as_deref(), Some("查看第 3 步详情"));

        // 实证回归：模型先写完完整正文、再调 suggest_actions、最后补一句「简而言之」时，流式与终稿都必须保留完整正文（丢弃只读工具前的过渡语）
        let claude_raw = [
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"我先查一下项目总览"},{"type":"tool_use","name":"mcp__mesa__project_overview","input":{}}]}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"完整分析：1) 先办 47 块图的转载许可；2) 补齐 declarations.md 四项声明。"},{"type":"tool_use","name":"mcp__mesa__suggest_actions","input":{"actions":[{"kind":"step","step":5}]}}]}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"简而言之：先办许可和声明。"}]}}"#,
            r#"{"type":"result","result":"简而言之：先办许可和声明。"}"#,
        ]
        .join("\n");
        let merged = crate::ai::extract_assistant_agent_text("claude-code", &claude_raw, "简而言之：先办许可和声明。");
        assert!(!merged.contains("我先查一下项目总览"), "只读工具前的过渡句不应混入终稿");
        assert!(merged.contains("完整分析：1) 先办 47 块图的转载许可"), "调提议工具前写出的完整正文不能丢");
        assert!(merged.contains("简而言之：先办许可和声明。"), "收尾总结照常保留");

        let mut st_full = StreamState::new("/p/demo".into());
        let _ = st_full.handle_line(r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"过渡句"}}}"#);
        let _ = st_full.handle_line(r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"mcp__mesa__project_overview","input":{}}]}}"#);
        let _ = st_full.handle_line(r#"{"type":"stream_event","event":{"type":"message_start"}}"#);
        let _ = st_full.handle_line(r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"完整详细正文"}}}"#);
        let _ = st_full.handle_line(r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"mcp__mesa__suggest_actions","input":{"actions":[]}}]}}"#);
        let _ = st_full.handle_line(r#"{"type":"stream_event","event":{"type":"message_start"}}"#);
        let _ = st_full.handle_line(r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"简而言之"}}}"#);
        assert_eq!(st_full.full_text(), "完整详细正文\n\n简而言之");

        // session.json 持久化、切模型或切思考档失效与清空日志重置
        let tmp = std::env::temp_dir().join(format!("mesa-sess-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let _g = crate::storage::redirect_config_root(&tmp);
        save_session_state("/p/s", "s-100", "claude-code", "p1", Some("m1"), Some("high"));
        assert_eq!(load_matching_session("/p/s", "claude-code", "p1", Some("m1"), Some("high")).as_deref(), Some("s-100"));
        assert_eq!(load_matching_session("/p/s", "claude-code", "p1", Some("m1"), Some("low")), None);
        assert_eq!(load_matching_session("/p/s", "claude-code", "p1", Some("m1"), None), None);
        assert_eq!(load_matching_session("/p/s", "claude-code", "p1", Some("m2"), Some("high")), None);
        clear_log_sync("/p/s", false, now_fixed()).unwrap();
        assert_eq!(load_matching_session("/p/s", "claude-code", "p1", Some("m1"), Some("high")), None);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn stream_state_tracks_thinking_tokens_and_rate_limit_event() {
        let mut st = StreamState::new("/tmp/proj".into());
        let rl_line = r#"{"type":"rate_limit_event","rate_limit_info":{"status":"allowed_warning","resetsAt":"1765700000","utilization":0.82}}"#;
        let u1 = st.handle_line(rl_line).expect("rate_limit_event emits immediately");
        assert_eq!(u1.rate_limit.as_ref().and_then(|r| r.utilization_pct), Some(82.0));

        let th_line = r#"{"type":"turn.completed","usage":{"output_tokens_details":{"reasoning_tokens":18400}}}"#;
        let u2 = st.handle_line(th_line).expect("thinking tokens emits progress");
        assert_eq!(u2.thinking_tokens, Some(18400));
        assert!(u2.step.as_deref().unwrap_or("").contains("1.8 万"));
    }

    #[test]
    fn assistant_prompts_only_reference_active_mcp_tools_and_valid_actions() {
        let defs = crate::assistant_mcp::tool_definitions_for(true);
        let active_tools: std::collections::HashSet<String> = defs
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t.get("name").and_then(|v| v.as_str()).map(str::to_string))
            .collect();
        let allowed_actions: std::collections::HashSet<&str> =
            crate::assistant_mcp::ALLOWED_ACTIONS.iter().copied().collect();

        for (has_steps, has_experts) in [(true, false), (false, true), (false, false)] {
            let prompt = assistant_agent_system_prompt("示例项目", "/tmp/demo", has_steps, has_experts);
            assert!(!prompt.contains("delegate"), "提示词不得再引导已退役工具 delegate");
            assert!(!prompt.contains("run_own"), "提示词不得再引导已退役工具 run_own");

            let mut rest = prompt.as_str();
            while let Some(start) = rest.find('`') {
                let after = &rest[start + 1..];
                let Some(end) = after.find('`') else { break };
                let token = &after[..end];
                let ident = token.split('(').next().unwrap_or(token).trim();
                assert!(
                    active_tools.contains(ident) || allowed_actions.contains(ident),
                    "提示词提及的工具/动作 `{ident}` 不在现行可用集合内"
                );
                rest = &after[end + 1..];
            }
        }
    }

}
