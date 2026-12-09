//! 多栏协作桌代理辅助：只读 Git 变动与零子进程分支读取、栏位解析、脱敏历史事件及 HTTP 工具。

use super::{DeskPaneSnapshot, DeskStateSnapshot, EventEmitter, MAX_DIFF_CHARS};
use crate::sessions::redact_sensitive_text;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeskPaneGitStat {
    pub add: u32,
    pub del: u32,
}

static NUMSTAT_CACHE: LazyLock<Mutex<HashMap<String, (Instant, Option<DeskPaneGitStat>)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
const NUMSTAT_TTL: Duration = Duration::from_secs(5);

pub(super) fn invalidate_git_numstat(cwd: &str) {
    let key = cwd.trim();
    if key.is_empty() {
        return;
    }
    if let Ok(mut g) = NUMSTAT_CACHE.lock() {
        g.remove(key);
    }
}

pub(super) fn parse_git_numstat(stdout: &str) -> DeskPaneGitStat {
    let mut stat = DeskPaneGitStat::default();
    for line in stdout.lines() {
        let mut cols = line.split('\t');
        let Some(a) = cols.next() else { continue };
        let Some(d) = cols.next() else { continue };
        if let Ok(n) = a.trim().parse::<u32>() {
            stat.add = stat.add.saturating_add(n);
        }
        if let Ok(n) = d.trim().parse::<u32>() {
            stat.del = stat.del.saturating_add(n);
        }
    }
    stat
}

/// 带 5 秒缓存的只读工作区增删行统计（严格带 `GIT_OPTIONAL_LOCKS=0`，绝不抢索引锁）。
pub(super) fn fast_git_numstat(cwd: &str) -> Option<DeskPaneGitStat> {
    let key = cwd.trim();
    if key.is_empty() || key == "~" {
        return None;
    }
    if let Ok(g) = NUMSTAT_CACHE.lock() {
        if let Some((at, cached)) = g.get(key) {
            if at.elapsed() < NUMSTAT_TTL {
                return *cached;
            }
        }
    }
    let dir = PathBuf::from(crate::sessions::expand_tilde(key));
    let computed = if !dir.is_dir() || fast_git_branch(key).is_none() {
        None
    } else {
        let run = |args: &[&str]| {
            let mut cmd = crate::process::background_command("git");
            cmd.current_dir(&dir).env("GIT_OPTIONAL_LOCKS", "0").args(args);
            cmd.output().ok().filter(|o| o.status.success())
        };
        let out = run(&["diff", "--numstat", "HEAD"]).or_else(|| run(&["diff", "--numstat"]));
        out.map(|o| parse_git_numstat(&String::from_utf8_lossy(&o.stdout)))
    };
    if let Ok(mut g) = NUMSTAT_CACHE.lock() {
        if g.len() > 64 {
            g.retain(|_, (at, _)| at.elapsed() < NUMSTAT_TTL);
        }
        g.insert(key.to_string(), (Instant::now(), computed));
    }
    computed
}

const DISCOVERY_FILE: &str = "desk-broker.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct DiscoveryRecord {
    pub pid: u32,
    pub port: u16,
    pub token: String,
}

pub(super) fn discovery_path() -> Result<PathBuf, String> {
    Ok(crate::storage::config_root()
        .ok_or("无法确定配置目录")?
        .join(DISCOVERY_FILE))
}

pub(super) fn write_discovery_file(path: &Path, rec: &DiscoveryRecord) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败: {e}"))?;
    }
    let body = serde_json::to_string(rec).map_err(|e| e.to_string())?;
    let tmp = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4()));
    fs::write(&tmp, body.as_bytes()).map_err(|e| format!("写入协作桌发现文件失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("替换协作桌发现文件失败: {e}")
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SendRequestBody {
    pub target: String,
    pub message: String,
    #[serde(default = "default_true")]
    pub wait: bool,
    #[serde(default)]
    pub notify_on_finish: bool,
    #[serde(default)]
    pub batch: Option<String>,
    #[serde(default)]
    pub timeout_secs: Option<u64>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DeliveryOutcome {
    pub ok: bool,
    pub status: String,
    pub reply: String,
    pub changed_files: String,
    pub error: Option<String>,
    pub round_count: usize,
    pub max_rounds: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DeskReplyItem {
    pub delivery_id: String,
    pub desk_id: String,
    pub from_tab_id: String,
    pub from_alias: String,
    pub target_tab_id: String,
    pub target_alias: String,
    pub round_number: usize,
    pub max_rounds: usize,
    #[serde(default)]
    pub batch: Option<String>,
    pub ok: bool,
    pub status: String,
    pub reply: String,
    pub changed_files: String,
    #[serde(default)]
    pub error: Option<String>,
    pub elapsed_ms: u64,
}

pub(super) fn emit_reply_ready(
    emitter: Option<&EventEmitter>,
    desk_id: &str,
    to_tab_id: &str,
    to_alias: &str,
    batch: Option<&str>,
    items: &[DeskReplyItem],
) {
    let Some(emit) = emitter else {
        return;
    };
    if to_tab_id.trim().is_empty() || items.is_empty() {
        return;
    }
    emit(
        "desk:reply-ready",
        serde_json::json!({
            "deskId": desk_id,
            "toTabId": to_tab_id,
            "toAlias": to_alias,
            "batch": batch,
            "items": items,
        }),
    );
}

pub(super) fn clip_chars(s: &str, cap: usize) -> String {
    let trimmed = s.trim();
    if trimmed.chars().count() <= cap {
        return trimmed.to_string();
    }
    let cut: String = trimmed.chars().take(cap).collect();
    format!("{cut}\n…（内容过长已截断）")
}

/// 派发瞬间记录的工作区 Git 基线：用于完工时只汇报「本轮新增/变更的提交、暂存与工作树改动」，
/// 避免共享目录把用户或他栏原有的脏文件算到本栏头上，也避免对方已提交或仅暂存的改动漏报。
#[derive(Debug, Clone, Default)]
pub(super) struct GitChangeBaseline {
    pub(super) head_sha: Option<String>,
    pub(super) dirty_fingerprints: HashMap<String, (String, Option<(u64, u128)>)>,
}

fn run_git_ro(dir: &Path, args: &[&str]) -> Option<String> {
    let mut cmd = crate::process::background_command("git");
    cmd.current_dir(dir)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(args);
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn parse_porcelain_entry(line: &str) -> Option<(String, String)> {
    let raw = line.trim_end_matches(&['\r', '\n'][..]);
    if raw.len() < 4 {
        return None;
    }
    let xy = raw[..2].to_string();
    let rest = raw[3..].trim();
    // 重命名行形如 "old -> new"，取新路径用于指纹
    let path = rest
        .rsplit_once(" -> ")
        .map(|(_, new_p)| new_p)
        .unwrap_or(rest)
        .trim_matches('"')
        .to_string();
    if path.is_empty() {
        return None;
    }
    Some((xy, path))
}

fn file_fingerprint(dir: &Path, rel: &str) -> Option<(u64, u128)> {
    let meta = fs::metadata(dir.join(rel)).ok()?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some((meta.len(), mtime))
}

/// 在真正向目标栏投递指令的瞬间采集基线（必须在互斥锁外调用）。
pub(super) fn capture_git_baseline(cwd: &str) -> Option<GitChangeBaseline> {
    let trimmed = cwd.trim();
    if trimmed.is_empty() {
        return None;
    }
    let dir = PathBuf::from(crate::sessions::expand_tilde(trimmed));
    if !dir.is_dir() {
        return None;
    }
    let status_raw = run_git_ro(&dir, &["status", "--short", "-uall"])?;
    let head_sha = run_git_ro(&dir, &["rev-parse", "--verify", "HEAD"])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let mut dirty_fingerprints = HashMap::new();
    for line in status_raw.lines() {
        if let Some((xy, path)) = parse_porcelain_entry(line) {
            let fp = file_fingerprint(&dir, &path);
            dirty_fingerprints.insert(path, (xy, fp));
        }
    }
    Some(GitChangeBaseline {
        head_sha,
        dirty_fingerprints,
    })
}

/// 基于派发基线计算本轮增量改动摘要（覆盖：新提交 + 已暂存改动 + 本轮新增/修改的脏文件；排除派发前未动的旧脏文件）。
pub(super) fn git_changes_summary_since(cwd: &str, baseline: Option<&GitChangeBaseline>) -> String {
    let Some(base) = baseline else {
        return git_changes_summary(cwd);
    };
    let trimmed = cwd.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let dir = PathBuf::from(crate::sessions::expand_tilde(trimmed));
    if !dir.is_dir() {
        return String::new();
    }

    let mut sections: Vec<String> = Vec::new();

    // 1. 新提交增量（目标栏在回合内自己 git commit 了）
    let cur_head = run_git_ro(&dir, &["rev-parse", "--verify", "HEAD"])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if let (Some(old_sha), Some(new_sha)) = (base.head_sha.as_deref(), cur_head.as_deref()) {
        if old_sha != new_sha {
            let range = format!("{old_sha}..{new_sha}");
            let commits = run_git_ro(&dir, &["log", "--oneline", "-n", "10", &range])
                .unwrap_or_default();
            let commit_stat = run_git_ro(&dir, &["diff", "--stat", &range]).unwrap_or_default();
            let mut block = String::new();
            if !commits.trim().is_empty() {
                block.push_str("新增提交：\n");
                block.push_str(commits.trim());
            }
            if !commit_stat.trim().is_empty() {
                if !block.is_empty() {
                    block.push_str("\n\n");
                }
                block.push_str(commit_stat.trim());
            }
            if !block.is_empty() {
                sections.push(block);
            }
        }
    }

    // 2. 工作树 + 暂存区增量（排除派发前就存在且状态/指纹完全未变的旧脏文件）
    if let Some(status_raw) = run_git_ro(&dir, &["status", "--short", "-uall"]) {
        let mut delta_lines: Vec<String> = Vec::new();
        let mut delta_paths: Vec<String> = Vec::new();
        for line in status_raw.lines() {
            let Some((xy, path)) = parse_porcelain_entry(line) else {
                continue;
            };
            let cur_fp = file_fingerprint(&dir, &path);
            let unchanged_from_base = base
                .dirty_fingerprints
                .get(&path)
                .is_some_and(|(old_xy, old_fp)| old_xy == &xy && old_fp == &cur_fp);
            if !unchanged_from_base {
                delta_lines.push(line.trim_end().to_string());
                delta_paths.push(path);
            }
        }
        if !delta_lines.is_empty() {
            let mut args: Vec<&str> = if cur_head.is_some() {
                vec!["diff", "--stat", "HEAD", "--"]
            } else {
                vec!["diff", "--stat", "--"]
            };
            for p in delta_paths.iter().take(40) {
                args.push(p.as_str());
            }
            let diff_stat = run_git_ro(&dir, &args).unwrap_or_default();
            let status_part = delta_lines.join("\n");
            if diff_stat.trim().is_empty() {
                sections.push(status_part);
            } else {
                sections.push(format!("{status_part}\n\n{}", diff_stat.trim()));
            }
        }
    }

    if sections.is_empty() {
        return String::new();
    }
    redact_sensitive_text(&clip_chars(&sections.join("\n\n"), MAX_DIFF_CHARS))
}

pub(super) fn git_changes_summary(cwd: &str) -> String {
    let trimmed = cwd.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let dir = PathBuf::from(crate::sessions::expand_tilde(trimmed));
    if !dir.is_dir() {
        return String::new();
    }
    // 严格遵守安全红线：只读 Git 查询必须带 GIT_OPTIONAL_LOCKS=0
    let Some(status_out) = run_git_ro(&dir, &["status", "--short"]).map(|s| s.trim().to_string())
    else {
        return String::new();
    };
    if status_out.is_empty() {
        return String::new();
    }
    // 优先 diff HEAD 同时覆盖工作树与已暂存改动；无 HEAD（刚 init 未提交）时回退普通 diff
    let diff_stat = run_git_ro(&dir, &["diff", "--stat", "HEAD"])
        .or_else(|| run_git_ro(&dir, &["diff", "--stat"]))
        .map(|s| s.trim().to_string())
        .unwrap_or_default();

    let combined = if diff_stat.is_empty() {
        status_out
    } else {
        format!("{status_out}\n\n{diff_stat}")
    };
    redact_sensitive_text(&clip_chars(&combined, MAX_DIFF_CHARS))
}

/// 零子进程读取当前工作目录的 Git 分支名（兼容主仓 `.git/HEAD` 与独立 worktree 的 `gitdir:` 指针）。
pub(super) fn fast_git_branch(cwd: &str) -> Option<String> {
    let trimmed = cwd.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut cur = PathBuf::from(crate::sessions::expand_tilde(trimmed));
    if !cur.is_dir() {
        return None;
    }
    for _ in 0..8 {
        let dot_git = cur.join(".git");
        let head_path = if dot_git.is_dir() {
            Some(dot_git.join("HEAD"))
        } else if dot_git.is_file() {
            fs::read_to_string(&dot_git)
                .ok()
                .and_then(|s| s.trim().strip_prefix("gitdir:").map(|p| p.trim().to_string()))
                .map(|raw| {
                    let p = PathBuf::from(&raw);
                    if p.is_absolute() {
                        p.join("HEAD")
                    } else {
                        cur.join(p).join("HEAD")
                    }
                })
        } else {
            None
        };
        if let Some(hp) = head_path {
            let head = fs::read_to_string(&hp).ok()?;
            let line = head.lines().next()?.trim();
            if let Some(branch) = line.strip_prefix("ref: refs/heads/") {
                let clean = branch.trim();
                return (!clean.is_empty()).then(|| clean.to_string());
            }
            if line.len() >= 7 && line.chars().all(|c| c.is_ascii_hexdigit()) {
                return Some(line[..7].to_string());
            }
            return None;
        }
        if !cur.pop() {
            break;
        }
    }
    None
}

fn unix_ms_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn emit_history_entry(
    emitter: Option<&EventEmitter>,
    delivery_id: &str,
    desk_id: &str,
    round_number: usize,
    from_tab_id: &str,
    from_alias: &str,
    target_tab_id: &str,
    target_alias: &str,
    status: &str,
    message: &str,
    reply: &str,
    changed_files: &str,
    error: Option<&str>,
    elapsed_ms: u64,
) {
    let Some(emit) = emitter else {
        return;
    };
    emit(
        "desk:history-entry",
        serde_json::json!({
            "deliveryId": delivery_id,
            "deskId": desk_id,
            "roundNumber": round_number,
            "fromTabId": from_tab_id,
            "fromAlias": from_alias,
            "targetTabId": target_tab_id,
            "targetAlias": target_alias,
            "status": status,
            "messagePreview": redact_sensitive_text(&clip_chars(message.trim(), 240)),
            "replyPreview": redact_sensitive_text(&clip_chars(reply.trim(), 360)),
            "changedFiles": redact_sensitive_text(&clip_chars(changed_files.trim(), 1200)),
            "error": error.map(|e| redact_sensitive_text(e.trim())),
            "elapsedMs": elapsed_ms,
            "finishedAt": unix_ms_now(),
        }),
    );
}

pub(super) fn resolve_caller<'a>(
    state: &'a DeskStateSnapshot,
    caller_tab: Option<&str>,
    caller_cwd: Option<&str>,
) -> Option<&'a DeskPaneSnapshot> {
    if let Some(tid) = caller_tab.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(p) = state.panes.iter().find(|p| p.tab_id == tid) {
            return Some(p);
        }
    }
    if let Some(cwd) = caller_cwd.map(str::trim).filter(|s| !s.is_empty()) {
        let hits: Vec<&DeskPaneSnapshot> = state
            .panes
            .iter()
            .filter(|p| !p.cwd.is_empty() && crate::paths::same_path(&p.cwd, cwd))
            .collect();
        if hits.len() == 1 {
            return Some(hits[0]);
        }
    }
    None
}

pub(super) fn resolve_target<'a>(
    state: &'a DeskStateSnapshot,
    raw_query: &str,
) -> Result<&'a DeskPaneSnapshot, String> {
    let q = raw_query.trim();
    if q.is_empty() {
        return Err("请指定目标栏位昵称（可先运行 mesa_helper desk list 查看）".into());
    }
    let q_low = q.to_lowercase();
    // 1. 精确匹配昵称（忽略大小写）
    if let Some(p) = state.panes.iter().find(|p| p.alias.to_lowercase() == q_low) {
        return Ok(p);
    }
    // 2. 精确匹配 tab_id
    if let Some(p) = state.panes.iter().find(|p| p.tab_id == q) {
        return Ok(p);
    }
    // 3. 唯一匹配 agent_id 或昵称子串
    let fuzzy: Vec<&DeskPaneSnapshot> = state
        .panes
        .iter()
        .filter(|p| p.agent_id.to_lowercase() == q_low || p.alias.to_lowercase().contains(&q_low))
        .collect();
    if fuzzy.len() == 1 {
        return Ok(fuzzy[0]);
    }
    let available: Vec<&str> = state.panes.iter().map(|p| p.alias.as_str()).collect();
    if fuzzy.len() > 1 {
        let names: Vec<&str> = fuzzy.iter().map(|p| p.alias.as_str()).collect();
        return Err(format!(
            "目标「{q}」匹配到多个栏位（{}），请写完整昵称；当前全桌栏位：{}",
            names.join("、"),
            available.join("、")
        ));
    }
    Err(format!(
        "找不到名为「{q}」的栏位；当前全桌栏位：{}",
        if available.is_empty() {
            "无".into()
        } else {
            available.join("、")
        }
    ))
}

pub(super) fn json_resp(
    status: u16,
    value: serde_json::Value,
) -> tiny_http::Response<Cursor<Vec<u8>>> {
    let body = serde_json::to_vec(&value).unwrap_or_else(|_| b"{}".to_vec());
    let mut r = tiny_http::Response::from_data(body).with_status_code(status);
    if let Ok(h) =
        tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json; charset=utf-8"[..])
    {
        r.add_header(h);
    }
    r
}

pub(super) fn header_val(rq: &tiny_http::Request, name: &str) -> Option<String> {
    rq.headers()
        .iter()
        .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str().trim().to_string())
        .filter(|s| !s.is_empty())
}
