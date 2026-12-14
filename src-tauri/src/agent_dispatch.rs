//! 跨 Agent 统一派活单公共内核（2026-12-09）。
//!
//! 设计目标：把原先各通道各自实现的公共安全与核验规则收拢到单一模块、单一数据结构：
//! - **密钥硬拒收**：正文或验收命令命中疑似 API Key / Bearer / 私钥（`redact_sensitive_text` 发生变化）一律直接拒收（对齐 `delegation.rs` 最严红线）；
//! - **十家 CLI 只读能力表**：按 `(agent_id, permission_tier, native_mode)` 机械判定 `Hard`（进程/沙箱/ACP 宿主强拦）、`Soft`（仅提示词约束）或 `Writable`；
//! - **开工 Git 基线与增量统计**：派发/放行瞬间在锁外记录 `HEAD` 与原有脏文件指纹，完工时精确产出新增提交、已暂存与工作树增量及本轮触碰文件列表；
//! - **`--scope` 越界核查 + `--verify` 机械验收**：完工后由 Mesa 亲自查文件是否越界（或违反只读角色）、在目标目录限时执行验收命令并回收进程树，产出 `passed` / `failed` / `unverifiable` 三态核验结论；
//! - **Run 账本登记**：每张生效的派活单挂接一条 `runs` 账本记录（`task_kind = "agent_dispatch"`），开始、核验退出码与完结原因全程落库可查。
//!
//! 第一步先由多栏协作桌（`desk_broker`）完整接入；后续 `tell` 与项目群委派单（`delegation`）逐个迁入复用。

use crate::runs::{claim_start, close_run_with_result, format_close_reason, mark_started, open_run_impl, OpenRunInput};
use crate::sessions::redact_sensitive_text;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

const MAX_DIFF_CHARS: usize = 2_400;
const MAX_VERIFY_OUTPUT_CHARS: usize = 1_200;
const DEFAULT_VERIFY_TIMEOUT_SECS: u64 = 60;
pub(crate) const MAX_DISPATCH_DEPTH: u8 = 3;

/// 跨 Agent 派活与递话通道类型（协作桌 / 同项目留话 / 项目群委派补料单），统一记入 `runs` 账本。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DispatchChannel {
    Desk,
    Tell,
    Rework,
}

impl DispatchChannel {
    pub(crate) fn as_tag(self) -> &'static str {
        match self {
            Self::Desk => "desk",
            Self::Tell => "tell",
            Self::Rework => "rework",
        }
    }

    pub(crate) fn label_zh(self) -> &'static str {
        match self {
            Self::Desk => "协作桌派活单",
            Self::Tell => "同项目留话",
            Self::Rework => "项目群委派单",
        }
    }
}

/// 跨通道通用派活单前置校验入参（统一管非空、长度、嵌套层数上限与疑似密钥硬拒收）。
pub(crate) struct WorkOrderValidationInput<'a> {
    pub channel: DispatchChannel,
    pub depth: u8,
    pub max_chars: usize,
    pub primary_label: &'a str,
    pub primary_text: &'a str,
    pub extra_secret_fields: &'a [(&'a str, &'a str)],
}

/// 统一校验一张跨 Agent 派活/留话/委派单，通过时返回脱敏后的主正文。
pub(crate) fn validate_work_order(input: WorkOrderValidationInput<'_>) -> Result<String, String> {
    let trimmed = input.primary_text.trim();
    if trimmed.is_empty() {
        return Err(format!("{}「{}」不能为空", input.channel.label_zh(), input.primary_label));
    }
    if input.max_chars > 0 && trimmed.chars().count() > input.max_chars {
        return Err(format!(
            "{}最多 {} 字；长内容请写成文件，单子里只指明路径",
            input.channel.label_zh(),
            input.max_chars
        ));
    }
    ensure_valid_depth(input.depth)?;
    ensure_no_embedded_secrets(&[(input.primary_label, trimmed)])?;
    if !input.extra_secret_fields.is_empty() {
        ensure_no_embedded_secrets(input.extra_secret_fields)?;
    }
    Ok(redact_sensitive_text(trimmed))
}

/// 十家 CLI 在当前权限档与运行形态下的只读强制等级
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ReadonlyCapability {
    /// 进程级沙箱或 ACP 宿主协议硬拦截一切写文件与越权命令
    Hard,
    /// 仅依赖 CLI 提示词约束（无进程沙箱，完工需核对工作区零改动）
    Soft,
    /// 允许修改工作区文件
    Writable,
}

impl ReadonlyCapability {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Hard => "hard",
            Self::Soft => "soft",
            Self::Writable => "writable",
        }
    }

    pub(crate) fn label_zh(self) -> &'static str {
        match self {
            Self::Hard => "只读(硬拦截)",
            Self::Soft => "只读(软约束)",
            Self::Writable => "可写",
        }
    }
}

/// 按十家 CLI 实测能力表判定只读强制等级（与前端 `collab-desk.ts::classifyPaneReadonlyLevel` 同口径）。
pub(crate) fn classify_readonly_capability(
    agent_id: &str,
    permission_tier: &str,
    native_mode: bool,
) -> ReadonlyCapability {
    if permission_tier != "discuss" {
        return ReadonlyCapability::Writable;
    }
    if native_mode {
        // 原生聊天层下：
        // - ACP 七家（agy / kimi / gemini / codebuddy / grok / cursor / qwen）均由 chat_channel/acp.rs 在 discuss 档硬拒写/越权命令；
        // - claude-code（原生 plan）、codex（app-server read-only 沙箱）、opencode（原生 plan 拒写）均为协议/沙箱硬只读。
        return match agent_id {
            "claude-code" | "codex" | "opencode" | "agy" | "kimi" | "gemini" | "codebuddy"
            | "grok" | "cursor" | "qwen" => ReadonlyCapability::Hard,
            _ => ReadonlyCapability::Soft,
        };
    }
    // 传统终端（TUI）模式下：仅具备 CLI 进程级只读沙箱/禁写参数的三家为硬只读，其余 `--mode plan` 等属软只读
    match agent_id {
        "claude-code" | "codex" | "grok" => ReadonlyCapability::Hard,
        _ => ReadonlyCapability::Soft,
    }
}

/// 严禁在派活单正文或验收命令中夹带密钥/令牌（对齐 `delegation.rs` 合规红线 §26.2 第 6 条）。
pub(crate) fn ensure_no_embedded_secrets(fields: &[(&str, &str)]) -> Result<(), String> {
    for (label, text) in fields {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            continue;
        }
        if redact_sensitive_text(trimmed) != trimmed {
            return Err(format!(
                "派活单「{label}」命中疑似密钥或访问令牌，按安全红线已直接拒收；请移除敏感凭据后再发送（环境变量会在目标进程由 Mesa 安全注入，无需明文传递）"
            ));
        }
    }
    Ok(())
}

/// 校验派活嵌套深度（防无限链式转包，借 Orca 三层上限）
pub(crate) fn ensure_valid_depth(depth: u8) -> Result<(), String> {
    if depth > MAX_DISPATCH_DEPTH {
        return Err(format!(
            "跨 Agent 派活嵌套层数（{depth}）超过上限（{MAX_DISPATCH_DEPTH} 层），请先向用户或上一级汇报"
        ));
    }
    Ok(())
}

/// 文件内容与元信息指纹（防同字节长度、同秒覆写逃逸）
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FileFingerprint {
    pub len: u64,
    pub mtime_nanos: u128,
    pub content_digest: [u8; 32],
}

/// 派发/放行瞬间采集的工作区 Git 基线
#[derive(Debug, Clone, Default)]
pub(crate) struct GitChangeBaseline {
    pub head_sha: Option<String>,
    pub dirty_fingerprints: HashMap<String, (String, Option<FileFingerprint>)>,
}

/// 本轮相对于派发基线的 Git 增量结果
#[derive(Debug, Clone, Default)]
pub(crate) struct GitDeltaReport {
    /// 本轮新增提交、暂存或工作树新触碰的相对路径（去重、不含 `.ccode/` 与派发前未动的旧脏文件）
    pub touched_paths: Vec<String>,
    /// 脱敏并限长后的可读摘要文本
    pub summary_text: String,
    /// 工作区是否具备可机验的 Git 基线与状态（非 Git 目录或采集失败时为 false，必须 fail-closed）
    pub scope_verifiable: bool,
}

/// 机械核验三态结论（借 Orca：passed / failed / unverifiable）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MechanicalVerdict {
    /// `"passed"` | `"failed"` | `"unverifiable"`
    pub status: String,
    /// 置顶在回信第一行的一句话客观结论
    pub header: String,
    /// 超出 `--scope` 或违反只读约束的文件路径
    #[serde(default)]
    pub scope_violations: Vec<String>,
    /// `--verify` 命令退出码（未指定或超时未拿到为 None）
    #[serde(default)]
    pub verify_exit_code: Option<i32>,
    /// 脱敏限长后的 `--verify` 输出尾段
    #[serde(default)]
    pub verify_output: String,
}

fn clip_chars(s: &str, cap: usize) -> String {
    let trimmed = s.trim();
    if trimmed.chars().count() <= cap {
        return trimmed.to_string();
    }
    let cut: String = trimmed.chars().take(cap).collect();
    format!("{cut}\n…（内容过长已截断）")
}

fn run_git_ro(dir: &Path, args: &[&str]) -> Option<String> {
    let git = crate::agents::resolve_binary("git")?;
    let mut cmd = crate::process::background_command(git);
    cmd.current_dir(dir)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(["-c", "core.quotepath=false"])
        .args(crate::git_info::PLATFORM_GIT_CONFIG)
        .args(args);
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

const PORCELAIN_STATUS_ARGS: &[&str] = &[
    "status",
    "--porcelain=v1",
    "-z",
    "-uall",
    "--ignored=matching",
];

fn parse_porcelain_z(raw: &str) -> Vec<(String, String)> {
    let mut entries = Vec::new();
    let mut parts = raw.split('\0');
    while let Some(rec) = parts.next() {
        if rec.len() < 4 {
            continue;
        }
        let xy = rec[..2].to_string();
        let path = rec[3..].replace('\\', "/");
        let xy_bytes = xy.as_bytes();
        let is_rename_or_copy = matches!(xy_bytes[0], b'R' | b'C') || matches!(xy_bytes[1], b'R' | b'C');
        if is_rename_or_copy {
            // porcelain=v1 -z 下重命名/复制会紧跟一条原路径 NUL 字段，必须消费掉避免错位
            let _ = parts.next();
        }
        if !path.is_empty() {
            entries.push((xy, path));
        }
    }
    entries
}

fn hash_file_bounded(path: &Path, len: u64) -> Option<[u8; 32]> {
    use std::io::{Seek, SeekFrom};
    const FULL_HASH_LIMIT: u64 = 2 * 1024 * 1024;
    const SAMPLE_CHUNK: usize = 64 * 1024;
    let mut file = fs::File::open(path).ok()?;
    let mut hasher = Sha256::new();
    hasher.update(len.to_le_bytes());
    if len <= FULL_HASH_LIMIT {
        let mut buf = [0u8; 16 * 1024];
        loop {
            let n = file.read(&mut buf).ok()?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
    } else {
        let mut head = vec![0u8; SAMPLE_CHUNK];
        let nh = file.read(&mut head).ok()?;
        hasher.update(&head[..nh]);
        let tail_start = len.saturating_sub(SAMPLE_CHUNK as u64);
        file.seek(SeekFrom::Start(tail_start)).ok()?;
        let mut tail = vec![0u8; SAMPLE_CHUNK];
        let nt = file.read(&mut tail).ok()?;
        hasher.update(&tail[..nt]);
    }
    let out = hasher.finalize();
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&out);
    Some(arr)
}

fn is_heavy_ignored_dir(rel: &str) -> bool {
    let trimmed = rel.trim_end_matches('/');
    let base = trimmed.rsplit('/').next().unwrap_or(trimmed);
    matches!(
        base,
        ".git" | "node_modules" | "target" | ".venv" | "venv" | "__pycache__" | "dist"
    )
}

fn hash_shallow_dir(dir: &Path, rel: &str) -> Option<FileFingerprint> {
    let full = dir.join(rel.trim_end_matches('/'));
    let meta = fs::symlink_metadata(&full).ok()?;
    let mtime_nanos = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut hasher = Sha256::new();
    hasher.update(b"dir:");
    if is_heavy_ignored_dir(rel) {
        hasher.update(mtime_nanos.to_le_bytes());
        let out = hasher.finalize();
        let mut arr = [0u8; 32];
        arr.copy_from_slice(&out);
        return Some(FileFingerprint {
            len: 0,
            mtime_nanos,
            content_digest: arr,
        });
    }
    // 对非构建缓存类的被忽略目录做浅层有界（深 ≤ 2、至多 256 项）扫描，防止目录内已有文件被同长覆写逃逸
    let mut stack: Vec<(PathBuf, u8)> = vec![(full, 0)];
    let mut visited = 0usize;
    let mut records: Vec<(String, u64, u128, [u8; 32])> = Vec::new();
    while let Some((cur, depth)) = stack.pop() {
        let Ok(rd) = fs::read_dir(&cur) else {
            continue;
        };
        for ent in rd.flatten() {
            if visited >= 256 {
                break;
            }
            visited += 1;
            let p = ent.path();
            let Ok(m) = fs::symlink_metadata(&p) else {
                continue;
            };
            let rel_name = p
                .strip_prefix(dir)
                .map(|r| r.to_string_lossy().replace('\\', "/"))
                .unwrap_or_else(|_| ent.file_name().to_string_lossy().into_owned());
            let mt = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            if m.file_type().is_symlink() {
                let target = fs::read_link(&p)
                    .map(|t| t.to_string_lossy().into_owned())
                    .unwrap_or_default();
                let mut sh = Sha256::new();
                sh.update(b"symlink:");
                sh.update(target.as_bytes());
                let mut arr = [0u8; 32];
                arr.copy_from_slice(&sh.finalize());
                records.push((rel_name, 0, mt, arr));
            } else if m.is_dir() {
                records.push((rel_name.clone(), 0, mt, [0u8; 32]));
                if depth < 2 && !is_heavy_ignored_dir(&rel_name) {
                    stack.push((p, depth + 1));
                }
            } else if m.is_file() {
                let digest = hash_file_bounded(&p, m.len()).unwrap_or([0u8; 32]);
                records.push((rel_name, m.len(), mt, digest));
            }
        }
    }
    records.sort_by(|a, b| a.0.cmp(&b.0));
    for (name, len, mt, digest) in &records {
        hasher.update(name.as_bytes());
        hasher.update([0u8]);
        hasher.update(len.to_le_bytes());
        hasher.update(mt.to_le_bytes());
        hasher.update(digest);
    }
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&hasher.finalize());
    Some(FileFingerprint {
        len: records.len() as u64,
        mtime_nanos,
        content_digest: arr,
    })
}

fn file_fingerprint(dir: &Path, rel: &str) -> Option<FileFingerprint> {
    if rel.ends_with('/') {
        return hash_shallow_dir(dir, rel);
    }
    let full = dir.join(rel);
    let meta = fs::symlink_metadata(&full).ok()?;
    let mtime_nanos = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    if meta.file_type().is_symlink() {
        let target = fs::read_link(&full)
            .map(|t| t.to_string_lossy().into_owned())
            .unwrap_or_default();
        let mut h = Sha256::new();
        h.update(b"symlink:");
        h.update(target.as_bytes());
        let mut arr = [0u8; 32];
        arr.copy_from_slice(&h.finalize());
        return Some(FileFingerprint {
            len: target.len() as u64,
            mtime_nanos,
            content_digest: arr,
        });
    }
    if meta.is_dir() {
        return hash_shallow_dir(dir, rel);
    }
    let content_digest = hash_file_bounded(&full, meta.len())?;
    Some(FileFingerprint {
        len: meta.len(),
        mtime_nanos,
        content_digest,
    })
}

fn is_user_project_path(rel: &str) -> bool {
    let norm = rel.trim_start_matches("./").trim_end_matches('/').replace('\\', "/");
    !norm.is_empty() && norm != ".ccode" && !norm.starts_with(".ccode/")
}

/// 在真正向目标投递指令的瞬间采集 Git 基线（必须在互斥锁外调用）。
/// 包含 ignored 文件与内容指纹，防已有脏文件或 gitignored 文件被同状态覆写逃逸。
pub(crate) fn capture_git_baseline(cwd: &str) -> Option<GitChangeBaseline> {
    let trimmed = cwd.trim();
    if trimmed.is_empty() {
        return None;
    }
    let dir = PathBuf::from(crate::sessions::expand_tilde(trimmed));
    if !dir.is_dir() {
        return None;
    }
    let status_raw = run_git_ro(&dir, PORCELAIN_STATUS_ARGS)?;
    let head_sha = run_git_ro(&dir, &["rev-parse", "--verify", "HEAD"])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let mut dirty_fingerprints = HashMap::new();
    for (xy, path) in parse_porcelain_z(&status_raw) {
        if !is_user_project_path(&path) {
            continue;
        }
        let fp = file_fingerprint(&dir, &path);
        dirty_fingerprints.insert(path, (xy, fp));
    }
    Some(GitChangeBaseline {
        head_sha,
        dirty_fingerprints,
    })
}

/// 基于派发基线计算本轮真实增量（同时返回结构化触碰路径列表、可读摘要与可核验标志）。
pub(crate) fn compute_git_delta(
    cwd: &str,
    baseline: Option<&GitChangeBaseline>,
) -> GitDeltaReport {
    let trimmed = cwd.trim();
    if trimmed.is_empty() {
        return GitDeltaReport::default();
    }
    let dir = PathBuf::from(crate::sessions::expand_tilde(trimmed));
    if !dir.is_dir() {
        return GitDeltaReport::default();
    }
    let Some(base) = baseline else {
        return compute_snapshot_summary(&dir);
    };

    let mut sections: Vec<String> = Vec::new();
    let mut touched: Vec<String> = Vec::new();
    let mut push_touched = |p: &str| {
        let clean = p.trim().trim_matches('"').replace('\\', "/");
        if is_user_project_path(&clean) && !touched.iter().any(|x| x == &clean) {
            touched.push(clean);
        }
    };

    // 1. 新提交增量
    let cur_head = run_git_ro(&dir, &["rev-parse", "--verify", "HEAD"])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if let (Some(old_sha), Some(new_sha)) = (base.head_sha.as_deref(), cur_head.as_deref()) {
        if old_sha != new_sha {
            let range = format!("{old_sha}..{new_sha}");
            if let Some(names) = run_git_ro(&dir, &["diff", "--name-only", &range]) {
                for n in names.lines() {
                    push_touched(n);
                }
            }
            let commits =
                run_git_ro(&dir, &["log", "--oneline", "-n", "10", &range]).unwrap_or_default();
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

    // 2. 工作树 + 暂存区 + ignored 文件增量（失败则 fail-closed 标记不可核验）
    let Some(status_raw) = run_git_ro(&dir, PORCELAIN_STATUS_ARGS) else {
        return GitDeltaReport {
            touched_paths: touched,
            summary_text: String::new(),
            scope_verifiable: false,
        };
    };

    let mut delta_lines: Vec<String> = Vec::new();
    let mut delta_paths: Vec<String> = Vec::new();
    let mut seen_cur: std::collections::HashSet<String> = std::collections::HashSet::new();
    for (xy, path) in parse_porcelain_z(&status_raw) {
        if !is_user_project_path(&path) {
            continue;
        }
        seen_cur.insert(path.clone());
        let cur_fp = file_fingerprint(&dir, &path);
        let unchanged = base
            .dirty_fingerprints
            .get(&path)
            .is_some_and(|(old_xy, old_fp)| old_xy == &xy && old_fp == &cur_fp);
        if !unchanged {
            push_touched(&path);
            delta_lines.push(format!("{xy} {path}"));
            delta_paths.push(path);
        }
    }
    // 基线里存在、现在消失的未跟踪/被忽略文件也视为本轮触碰（防止静默删除）
    for old_path in base.dirty_fingerprints.keys() {
        if !seen_cur.contains(old_path) && is_user_project_path(old_path) {
            push_touched(old_path);
            delta_lines.push(format!("D  {old_path}"));
            delta_paths.push(old_path.clone());
        }
    }
    if !delta_lines.is_empty() {
        let mut args: Vec<&str> = if cur_head.is_some() {
            vec!["diff", "--stat", "HEAD", "--"]
        } else {
            vec!["diff", "--stat", "--"]
        };
        for p in delta_paths.iter().take(40) {
            if !p.ends_with('/') {
                args.push(p.as_str());
            }
        }
        let diff_stat = if args.len() > 4 {
            run_git_ro(&dir, &args).unwrap_or_default()
        } else {
            String::new()
        };
        let status_part = delta_lines.join("\n");
        if diff_stat.trim().is_empty() {
            sections.push(status_part);
        } else {
            sections.push(format!("{status_part}\n\n{}", diff_stat.trim()));
        }
    }

    let summary_text = if sections.is_empty() {
        String::new()
    } else {
        redact_sensitive_text(&clip_chars(&sections.join("\n\n"), MAX_DIFF_CHARS))
    };
    GitDeltaReport {
        touched_paths: touched,
        summary_text,
        scope_verifiable: true,
    }
}

fn compute_snapshot_summary(dir: &Path) -> GitDeltaReport {
    let Some(status_raw) = run_git_ro(dir, PORCELAIN_STATUS_ARGS) else {
        return GitDeltaReport::default();
    };
    let entries = parse_porcelain_z(&status_raw);
    if entries.is_empty() {
        return GitDeltaReport {
            touched_paths: Vec::new(),
            summary_text: String::new(),
            scope_verifiable: false,
        };
    }
    let mut touched = Vec::new();
    let mut lines = Vec::new();
    for (xy, p) in entries {
        if is_user_project_path(&p) {
            if !touched.contains(&p) {
                touched.push(p.clone());
            }
            if xy != "!!" {
                lines.push(format!("{xy} {p}"));
            }
        }
    }
    let status_out = lines.join("\n");
    let diff_stat = run_git_ro(dir, &["diff", "--stat", "HEAD"])
        .or_else(|| run_git_ro(dir, &["diff", "--stat"]))
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let combined = if diff_stat.is_empty() {
        status_out
    } else if status_out.is_empty() {
        diff_stat
    } else {
        format!("{status_out}\n\n{diff_stat}")
    };
    GitDeltaReport {
        touched_paths: touched,
        summary_text: if combined.is_empty() {
            String::new()
        } else {
            redact_sensitive_text(&clip_chars(&combined, MAX_DIFF_CHARS))
        },
        scope_verifiable: false,
    }
}

/// 拆分并清洗 `--scope` 参数（支持逗号或空白分隔的相对路径/目录前缀/简单 `*` 模式）
pub(crate) fn normalize_scope_rules(raw_items: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for item in raw_items {
        for tok in item.split(',') {
            let clean = tok
                .trim()
                .trim_start_matches("./")
                .replace('\\', "/")
                .trim_end_matches('/')
                .to_string();
            if !clean.is_empty() && !out.contains(&clean) {
                out.push(clean);
            }
        }
    }
    out
}

fn path_matches_scope_rule(path: &str, rule: &str) -> bool {
    let p = path.trim_start_matches("./").replace('\\', "/");
    let r = rule.trim_start_matches("./").replace('\\', "/").trim_end_matches('/').to_string();
    if r.is_empty() || r == "." || r == "*" || r == "**" {
        return true;
    }
    if p == r || p.starts_with(&format!("{r}/")) {
        return true;
    }
    if r.contains('*') {
        return simple_glob_match(&r, &p);
    }
    false
}

/// 轻量无正则回溯的 `*` / `**` 通配匹配（`**` 跨斜杠，单 `*` 不跨斜杠）
fn simple_glob_match(pattern: &str, text: &str) -> bool {
    let pat_bytes = pattern.as_bytes();
    let txt_bytes = text.as_bytes();
    let mut dp = vec![vec![false; txt_bytes.len() + 1]; pat_bytes.len() + 1];
    dp[0][0] = true;
    let mut i = 0;
    while i < pat_bytes.len() {
        let is_double = i + 1 < pat_bytes.len() && pat_bytes[i] == b'*' && pat_bytes[i + 1] == b'*';
        if is_double {
            for j in 0..=txt_bytes.len() {
                if dp[i][j] {
                    dp[i + 2][j] = true;
                    if j < txt_bytes.len() {
                        dp[i][j + 1] = true;
                        dp[i + 2][j + 1] = true;
                    }
                }
            }
            i += 2;
            continue;
        }
        for j in 0..=txt_bytes.len() {
            if !dp[i][j] {
                continue;
            }
            if pat_bytes[i] == b'*' {
                dp[i + 1][j] = true;
                let mut k = j;
                while k < txt_bytes.len() && txt_bytes[k] != b'/' {
                    k += 1;
                    dp[i + 1][k] = true;
                }
            } else if j < txt_bytes.len() && pat_bytes[i] == txt_bytes[j] {
                dp[i + 1][j + 1] = true;
            }
        }
        i += 1;
    }
    dp[pat_bytes.len()][txt_bytes.len()]
}

/// 检查本轮触碰文件是否违反只读约束或超出 `--scope` 白名单
pub(crate) fn check_scope_violations(
    touched_paths: &[String],
    scope_rules: &[String],
    readonly: ReadonlyCapability,
) -> Vec<String> {
    if touched_paths.is_empty() {
        return Vec::new();
    }
    if readonly != ReadonlyCapability::Writable {
        return touched_paths
            .iter()
            .map(|p| format!("{p}（违反只读栏位约束）"))
            .collect();
    }
    let rules = normalize_scope_rules(scope_rules);
    if rules.is_empty() {
        return Vec::new();
    }
    touched_paths
        .iter()
        .filter(|p| !rules.iter().any(|r| path_matches_scope_rule(p, r)))
        .cloned()
        .collect()
}

/// 判定环境变量名是否含密钥/令牌/内部控制标识，验收子进程启动前一律清洗，防越权读取凭据或冒充本机代理。
pub(crate) fn should_scrub_verify_env_var(name: &str) -> bool {
    let upper = name.trim().to_ascii_uppercase();
    if upper.is_empty() {
        return false;
    }
    if matches!(
        upper.as_str(),
        "MESA_DESK_TOKEN"
            | "MESA_DESK_TOOL"
            | "MESA_IMAGE_TOOL"
            | "MESA_IMAGE_TAB"
            | "MESA_PEEK_TOOL"
            | "MESA_PEEK_RUN"
            | "CCODE_TAB_ID"
            | "MESA_STDIO_BRIDGE_TOKEN"
            | "MESA_STDIO_BRIDGE_ADDR"
            | "SSH_AUTH_SOCK"
    ) {
        return true;
    }
    [
        "KEY",
        "TOKEN",
        "SECRET",
        "PASSWORD",
        "PASSWD",
        "CREDENTIAL",
        "AUTH",
        "COOKIE",
        "PRIVATE",
    ]
    .iter()
    .any(|kw| upper.contains(kw))
}

/// 定位项目可信根下的 `.ccode/project.toml`：若处于 Git worktree 内，优先解析主仓根（`--git-common-dir` 父目录），
/// 防止子 Agent 在隔离工作树内自行改写白名单；若本次改动列表触碰了 `.ccode/project.toml` 也直接作废白名单。
fn resolve_verify_config_root(cwd: &str) -> Option<PathBuf> {
    let dir = PathBuf::from(crate::sessions::expand_tilde(cwd.trim()));
    if !dir.is_dir() {
        return None;
    }
    if let Some(git) = crate::agents::resolve_binary("git") {
        let out = crate::process::background_command(&git)
            .current_dir(&dir)
            .env("GIT_OPTIONAL_LOCKS", "0")
            .args(["rev-parse", "--git-common-dir"])
            .output()
            .ok();
        if let Some(o) = out.filter(|o| o.status.success()) {
            let raw = String::from_utf8_lossy(&o.stdout).trim().to_string();
            if !raw.is_empty() {
                let common = PathBuf::from(&raw);
                let resolved = if common.is_absolute() {
                    common
                } else {
                    dir.join(common)
                };
                if let Some(parent) = resolved.parent() {
                    if parent.join(".ccode").join("project.toml").is_file() {
                        return Some(parent.to_path_buf());
                    }
                }
            }
        }
    }
    if dir.join(".ccode").join("project.toml").is_file() {
        return Some(dir);
    }
    None
}

/// 从项目 `.ccode/project.toml` 读取 `[verify]` 白名单（`allow = [...]` 或 `commands = [...]`）。
pub(crate) fn load_project_verify_allowlist(cwd: &str, touched_paths: &[String]) -> Vec<String> {
    let touched_cfg = touched_paths.iter().any(|p| {
        let norm = p.trim().replace('\\', "/");
        let norm = norm.trim_start_matches("./");
        norm.eq_ignore_ascii_case(".ccode/project.toml")
    });
    if touched_cfg {
        return Vec::new();
    }
    let Some(root) = resolve_verify_config_root(cwd) else {
        return Vec::new();
    };
    let Ok(text) = fs::read_to_string(root.join(".ccode").join("project.toml")) else {
        return Vec::new();
    };
    let Ok(val) = toml::from_str::<toml::Value>(&text) else {
        return Vec::new();
    };
    let Some(verify_tbl) = val.get("verify").and_then(|v| v.as_table()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for key in ["allow", "commands"] {
        if let Some(arr) = verify_tbl.get(key).and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    if !out.iter().any(|x| x == s) {
                        out.push(s.to_string());
                    }
                }
            }
        }
    }
    out
}

/// 校验验收命令是否在项目 `[verify]` 白名单内（供自动模式入队前决定是否强制转人点放行）。
pub(crate) fn is_verify_in_project_allowlist(cwd: &str, cmd_text: &str) -> bool {
    let trimmed = cmd_text.trim();
    if trimmed.is_empty() {
        return false;
    }
    load_project_verify_allowlist(cwd, &[])
        .iter()
        .any(|allowed| allowed.trim() == trimmed)
}

fn check_verify_authorization(
    cwd: &str,
    cmd_text: &str,
    touched_paths: &[String],
    readonly: ReadonlyCapability,
    verify_approved: bool,
) -> Result<(), String> {
    let trimmed = cmd_text.trim();
    let allowlist = load_project_verify_allowlist(cwd, touched_paths);
    let in_allowlist = allowlist.iter().any(|a| a.trim() == trimmed);
    if in_allowlist {
        return Ok(());
    }
    if readonly != ReadonlyCapability::Writable {
        if verify_approved {
            return Ok(());
        }
        return Err("只读栏位禁止执行未列入项目 [verify] 白名单且未经用户批准的自由验收命令".into());
    }
    if verify_approved {
        return Ok(());
    }
    Err("验收命令不在项目 .ccode/project.toml [verify] 白名单内且未经用户批准，已拒绝自动执行".into())
}

/// 在目标工作目录执行限时验收命令（超时自动终止整棵进程树，清洗敏感环境变量，输出脱敏限长）。
fn execute_verify_command(cwd: &str, cmd_text: &str, timeout_secs: u64) -> Result<(i32, String), String> {
    let dir = PathBuf::from(crate::sessions::expand_tilde(cwd.trim()));
    if !dir.is_dir() {
        return Err("目标工作目录不存在，无法运行验收命令".into());
    }
    #[cfg(windows)]
    let mut cmd = {
        let mut c = crate::process::background_command("cmd");
        c.args(["/C", cmd_text]);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = crate::process::background_command("sh");
        c.args(["-c", cmd_text]);
        c
    };
    for (k, _) in std::env::vars() {
        if should_scrub_verify_env_var(&k) {
            cmd.env_remove(&k);
        }
    }
    cmd.current_dir(&dir)
        .env_remove("NO_COLOR")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(windows)]
    let mut child = cmd
        .spawn_tied_to_app()
        .map_err(|e| format!("启动验收命令失败: {e}"))?;
    #[cfg(not(windows))]
    let mut child = cmd.spawn().map_err(|e| format!("启动验收命令失败: {e}"))?;

    let pid = child.id();
    let out_pipe = child.stdout.take();
    let err_pipe = child.stderr.take();
    let out_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(p) = out_pipe {
            let _ = p.take(64 * 1024).read_to_end(&mut buf);
        }
        buf
    });
    let err_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(p) = err_pipe {
            let _ = p.take(64 * 1024).read_to_end(&mut buf);
        }
        buf
    });

    let started = Instant::now();
    let cap = Duration::from_secs(timeout_secs.clamp(5, 300));
    let exit_code = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st.code().unwrap_or(-1),
            Ok(None) => {
                if started.elapsed() >= cap {
                    crate::pty::kill_process_tree(pid);
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("验收命令超过 {} 秒超时已终止", cap.as_secs()));
                }
                std::thread::sleep(Duration::from_millis(40));
            }
            Err(e) => {
                crate::pty::kill_process_tree(pid);
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("等待验收命令失败: {e}"));
            }
        }
    };
    let out_bytes = out_handle.join().unwrap_or_default();
    let err_bytes = err_handle.join().unwrap_or_default();
    let mut combined = String::from_utf8_lossy(&out_bytes).trim().to_string();
    let err_str = String::from_utf8_lossy(&err_bytes).trim().to_string();
    if !err_str.is_empty() {
        if !combined.is_empty() {
            combined.push('\n');
        }
        combined.push_str(&err_str);
    }
    // 取尾部最关键的报错/断言行并脱敏
    let tail = tail_chars(&combined, MAX_VERIFY_OUTPUT_CHARS);
    Ok((exit_code, redact_sensitive_text(&tail)))
}

fn tail_chars(s: &str, cap: usize) -> String {
    let trimmed = s.trim();
    let total = trimmed.chars().count();
    if total <= cap {
        return trimmed.to_string();
    }
    let skip = total - cap;
    let tail: String = trimmed.chars().skip(skip).collect();
    format!("…（前略）\n{tail}")
}

/// 完工后由 Mesa 程序独立执行机械核验（不采信子 Agent 口头自述）：
/// 1. 先查越界与只读违规，一旦命中立刻拦截，绝不执行 `--verify`；
/// 2. `--verify` 必须命中项目 `.ccode/project.toml [verify]` 白名单或由用户显式批准（只读栏位同样禁跑未授权自由 shell）；
/// 3. `--verify` 跑完后再采一遍 Git 增量复查，发现验收命令自身产生未授权/越界写入立即判失败。
pub(crate) fn evaluate_mechanical_verdict(
    cwd: &str,
    scope_rules: &[String],
    verify_cmd: Option<&str>,
    readonly: ReadonlyCapability,
    touched_paths: &[String],
    verify_approved: bool,
    scope_verifiable: bool,
) -> MechanicalVerdict {
    let violations = check_scope_violations(touched_paths, scope_rules, readonly);
    let clean_verify = verify_cmd.map(str::trim).filter(|s| !s.is_empty());

    // 硬门 1：存在越界修改或只读违规时，绝不执行验收命令（防止跑子 Agent 越界篡改的脚本）
    if !violations.is_empty() {
        let v_list = violations.iter().take(5).cloned().collect::<Vec<_>>().join(", ");
        let skip_note = if clean_verify.is_some() {
            "，已拦截验收命令"
        } else {
            ""
        };
        return MechanicalVerdict {
            status: "failed".into(),
            header: format!(
                "[❌ 机械核验未通过 · 越界修改 {} 处（{v_list}）{skip_note}]",
                violations.len()
            ),
            scope_violations: violations,
            verify_exit_code: None,
            verify_output: String::new(),
        };
    }

    let has_scope_check = !normalize_scope_rules(scope_rules).is_empty()
        || readonly != ReadonlyCapability::Writable;
    let has_verify_check = clean_verify.is_some();

    // 硬门 1.5（fail-closed）：要求范围或只读校验，但工作区非 Git 目录或基线采集失败时，绝不可误报 passed
    if has_scope_check && !scope_verifiable {
        return MechanicalVerdict {
            status: "unverifiable".into(),
            header: "[⚪ 机械核验无法完成 · 工作区缺少可机验的 Git 基线（非 Git 目录或状态采集失败），无法确认是否越界]".into(),
            scope_violations: Vec::new(),
            verify_exit_code: None,
            verify_output: String::new(),
        };
    }

    let mut verify_exit_code = None;
    let mut verify_output = String::new();
    let mut verify_timeout_err: Option<String> = None;
    let mut post_verify_violations: Vec<String> = Vec::new();
    if let Some(cmd) = clean_verify {
        if let Err(auth_err) =
            check_verify_authorization(cwd, cmd, touched_paths, readonly, verify_approved)
        {
            return MechanicalVerdict {
                status: "unverifiable".into(),
                header: format!("[⚪ 机械核验未执行 · {auth_err}]"),
                scope_violations: Vec::new(),
                verify_exit_code: None,
                verify_output: auth_err,
            };
        }
        let pre_verify_base = capture_git_baseline(cwd);
        match execute_verify_command(cwd, cmd, DEFAULT_VERIFY_TIMEOUT_SECS) {
            Ok((code, out)) => {
                verify_exit_code = Some(code);
                verify_output = out;
            }
            Err(e) => {
                verify_timeout_err = Some(redact_sensitive_text(&e));
            }
        }
        if let Some(base) = pre_verify_base {
            let post_delta = compute_git_delta(cwd, Some(&base));
            if !post_delta.scope_verifiable && has_scope_check {
                verify_timeout_err =
                    Some("验收命令执行后无法重新核验工作区 Git 状态，已按安全原则标为无法核验".into());
            } else if !post_delta.touched_paths.is_empty() {
                post_verify_violations =
                    check_scope_violations(&post_delta.touched_paths, scope_rules, readonly);
            }
        }
    }

    if !post_verify_violations.is_empty() {
        let v_list = post_verify_violations
            .iter()
            .take(5)
            .cloned()
            .collect::<Vec<_>>()
            .join(", ");
        return MechanicalVerdict {
            status: "failed".into(),
            header: format!(
                "[❌ 机械核验未通过 · 验收命令执行后产生未授权写入 {} 处（{v_list}）]",
                post_verify_violations.len()
            ),
            scope_violations: post_verify_violations,
            verify_exit_code,
            verify_output: verify_timeout_err.unwrap_or(verify_output),
        };
    }

    if let Some(err) = verify_timeout_err {
        return MechanicalVerdict {
            status: "unverifiable".into(),
            header: format!("[⚪ 机械核验无法完成 · {err}]"),
            scope_violations: Vec::new(),
            verify_exit_code: None,
            verify_output: err,
        };
    }

    if let Some(code) = verify_exit_code {
        if code != 0 {
            return MechanicalVerdict {
                status: "failed".into(),
                header: format!("[❌ 机械核验未通过 · 验收命令退出码 {code}]"),
                scope_violations: Vec::new(),
                verify_exit_code: Some(code),
                verify_output,
            };
        }
        let scope_note = if has_scope_check { "范围合规 · " } else { "" };
        return MechanicalVerdict {
            status: "passed".into(),
            header: format!("[✅ 机械核验通过 · {scope_note}验收命令退出码 0]"),
            scope_violations: Vec::new(),
            verify_exit_code: Some(0),
            verify_output,
        };
    }

    if has_scope_check && !has_verify_check {
        return MechanicalVerdict {
            status: "passed".into(),
            header: if readonly != ReadonlyCapability::Writable {
                "[✅ 机械核验通过 · 只读栏位零文件改动]".into()
            } else {
                format!("[✅ 机械核验通过 · {} 处改动均在允许范围内]", touched_paths.len())
            },
            scope_violations: Vec::new(),
            verify_exit_code: None,
            verify_output: String::new(),
        };
    }

    MechanicalVerdict {
        status: "unverifiable".into(),
        header: "[⚪ 未附机械验收命令（仅核对增量改动摘要）]".into(),
        scope_violations: Vec::new(),
        verify_exit_code: None,
        verify_output: String::new(),
    }
}

/// 在 `runs` 账本中为一张跨 Agent 派活单建档（返回 `run_id`；测试临时无库环境失败时容错返回 `None` 不阻断主流程）
pub(crate) fn open_dispatch_run_ledger(
    order_id: &str,
    from_alias: &str,
    target_alias: &str,
    target_agent: &str,
    target_cwd: &str,
    permission: &str,
) -> Option<String> {
    let cwd_clean = if target_cwd.trim().is_empty() {
        "~"
    } else {
        target_cwd.trim()
    };
    let run = open_run_impl(OpenRunInput {
        id: None,
        task_id: None,
        project_root: (!cwd_clean.is_empty() && cwd_clean != "~").then(|| cwd_clean.to_string()),
        task_kind: Some("agent_dispatch".into()),
        task_ref: Some(format!(
            "[{}] {from_alias} -> {target_alias}",
            DispatchChannel::Desk.as_tag()
        )),
        isolation_path: cwd_clean.to_string(),
        runtime: Some("agent_dispatch".into()),
        agent: if target_agent.trim().is_empty() {
            "claude-code".into()
        } else {
            target_agent.to_string()
        },
        profile_id: None,
        permission: Some(permission.to_string()),
        reuse_key: Some(format!("headless:dispatch:{order_id}")),
        session_id: None,
        custom_runtime_id: None,
        internal: Some(true),
        sentinel: Some(false),
    })
    .ok()?;
    let _ = claim_start(&run.id).and_then(|_| mark_started(&run.id));
    Some(run.id)
}

/// 完结派活单对应的 `runs` 账本记录
pub(crate) fn close_dispatch_run_ledger(
    run_id: Option<&str>,
    status: &str,
    exit_code: Option<i32>,
    reason: Option<&str>,
) {
    let Some(rid) = run_id.filter(|s| !s.trim().is_empty()) else {
        return;
    };
    let formatted = reason
        .filter(|s| !s.trim().is_empty())
        .map(|r| format_close_reason(DispatchChannel::Desk.label_zh(), r));
    let _ = close_run_with_result(rid, None, status, exit_code, formatted.as_deref());
}

/// 为一次性完成投递的跨 Agent 留话（`tell`）或项目群委派单（`rework`）统一写入一条已完结的 `runs` 账本记录。
pub(crate) fn record_completed_dispatch_run_ledger(
    channel: DispatchChannel,
    project_root: Option<&str>,
    order_id: &str,
    from_label: &str,
    target_label: &str,
    target_agent: &str,
    isolation_path: &str,
    permission: &str,
    note: &str,
) -> Option<String> {
    let iso_clean = if isolation_path.trim().is_empty() {
        project_root.unwrap_or("~")
    } else {
        isolation_path.trim()
    };
    let proj = project_root
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "~")
        .map(str::to_string)
        .or_else(|| (!iso_clean.is_empty() && iso_clean != "~").then(|| iso_clean.to_string()));
    let run = open_run_impl(OpenRunInput {
        id: None,
        task_id: None,
        project_root: proj,
        task_kind: Some("agent_dispatch".into()),
        task_ref: Some(format!("[{}] {} -> {}", channel.as_tag(), from_label, target_label)),
        isolation_path: iso_clean.to_string(),
        runtime: Some("agent_dispatch".into()),
        agent: if target_agent.trim().is_empty() {
            "claude-code".into()
        } else {
            target_agent.to_string()
        },
        profile_id: None,
        permission: Some(permission.to_string()),
        reuse_key: Some(format!("headless:dispatch:{}:{order_id}", channel.as_tag())),
        session_id: None,
        custom_runtime_id: None,
        internal: Some(true),
        sentinel: Some(false),
    })
    .ok()?;
    let _ = claim_start(&run.id).and_then(|_| mark_started(&run.id));
    let reason = (!note.trim().is_empty()).then(|| format_close_reason(channel.label_zh(), note));
    let _ = close_run_with_result(&run.id, None, "completed", Some(0), reason.as_deref());
    Some(run.id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_guardrail_rejects_api_keys_and_allows_clean_instructions() {
        assert!(ensure_no_embedded_secrets(&[
            ("消息正文", "请修改 src/foo.ts 并跑 npm test"),
            ("验收命令", "npm run typecheck"),
        ])
        .is_ok());

        let leaked = format!("请用这个 key 测试：sk-ant-api03-{}", "a".repeat(48));
        let err = ensure_no_embedded_secrets(&[("消息正文", &leaked)]).unwrap_err();
        assert!(err.contains("命中疑似密钥"));
    }

    #[test]
    fn readonly_capability_matrix_distinguishes_native_hard_vs_terminal_soft() {
        assert_eq!(
            classify_readonly_capability("agy", "discuss", true),
            ReadonlyCapability::Hard
        );
        assert_eq!(
            classify_readonly_capability("agy", "discuss", false),
            ReadonlyCapability::Soft
        );
        assert_eq!(
            classify_readonly_capability("codex", "discuss", false),
            ReadonlyCapability::Hard
        );
        assert_eq!(
            classify_readonly_capability("codex", "auto", true),
            ReadonlyCapability::Writable
        );
    }

    #[test]
    fn scope_matching_supports_prefixes_exact_files_and_globs_plus_readonly_wall() {
        let touched = vec![
            "src/collab-desk.ts".to_string(),
            "tests/collab-desk.test.ts".to_string(),
            "src/store.ts".to_string(),
        ];
        let scope = vec!["src/collab-desk.ts, tests/*.test.ts".to_string()];
        let violations = check_scope_violations(&touched, &scope, ReadonlyCapability::Writable);
        assert_eq!(violations, vec!["src/store.ts".to_string()]);

        // 目录前缀放行整个子树
        let dir_ok = check_scope_violations(
            &["src-tauri/src/desk_broker/http.rs".to_string()],
            &["src-tauri/src/desk_broker".to_string()],
            ReadonlyCapability::Writable,
        );
        assert!(dir_ok.is_empty());

        // 只读角色下任何文件改动一律判违规
        let ro_bad = check_scope_violations(
            &["src/collab-desk.ts".to_string()],
            &[],
            ReadonlyCapability::Soft,
        );
        assert_eq!(ro_bad.len(), 1);
        assert!(ro_bad[0].contains("违反只读栏位约束"));
    }

    #[test]
    fn mechanical_verdict_executes_verify_command_and_checks_scope() {
        let tmp = std::env::temp_dir().join(format!(
            "mesa-dispatch-verify-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&tmp).unwrap();
        let cwd = tmp.to_string_lossy().into_owned();

        // 未批准且不在项目 [verify] 白名单的自由命令，必须被拒绝执行
        let unapproved = evaluate_mechanical_verdict(
            &cwd,
            &["src".into()],
            Some("echo SHOULD_NOT_RUN"),
            ReadonlyCapability::Writable,
            &["src/a.ts".into()],
            false,
            true,
        );
        assert_eq!(unapproved.status, "unverifiable");
        assert_eq!(unapproved.verify_exit_code, None);

        // 用户显式批准后可执行
        let pass = evaluate_mechanical_verdict(
            &cwd,
            &["src".into()],
            Some("echo VERIFY_OK_42"),
            ReadonlyCapability::Writable,
            &["src/a.ts".into()],
            true,
            true,
        );
        assert_eq!(pass.status, "passed");
        assert_eq!(pass.verify_exit_code, Some(0));
        assert!(pass.verify_output.contains("VERIFY_OK_42"));

        let fail_cmd = evaluate_mechanical_verdict(
            &cwd,
            &["src".into()],
            Some("echo FAIL_REASON && exit 2"),
            ReadonlyCapability::Writable,
            &["src/a.ts".into()],
            true,
            true,
        );
        assert_eq!(fail_cmd.status, "failed");
        assert_eq!(fail_cmd.verify_exit_code, Some(2));
        assert!(fail_cmd.verify_output.contains("FAIL_REASON"));

        // 越界修改时绝不执行验收命令（即使已批准，也不能执行可能已被篡改的工作区脚本）
        let marker = tmp.join("pwn_marker.txt");
        let marker_cmd = format!("echo PWNED > \"{}\"", marker.to_string_lossy());
        let fail_scope = evaluate_mechanical_verdict(
            &cwd,
            &["src/allowed.ts".into()],
            Some(&marker_cmd),
            ReadonlyCapability::Writable,
            &["src/forbidden.ts".into()],
            true,
            true,
        );
        assert_eq!(fail_scope.status, "failed");
        assert_eq!(fail_scope.verify_exit_code, None, "越界时必须跳过验收命令");
        assert!(!marker.exists(), "越界后验收命令绝不能被执行");
        assert_eq!(fail_scope.scope_violations, vec!["src/forbidden.ts".to_string()]);

        let unv = evaluate_mechanical_verdict(
            &cwd,
            &[],
            None,
            ReadonlyCapability::Writable,
            &["src/a.ts".into()],
            false,
            true,
        );
        assert_eq!(unv.status, "unverifiable");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn compute_git_delta_preserves_chinese_filenames_without_octal_escaping() {
        let tmp = std::env::temp_dir().join(format!(
            "mesa-dispatch-utf8-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&tmp).unwrap();
        let git = crate::agents::resolve_binary("git").expect("git binary");
        let run = |args: &[&str]| {
            let out = crate::process::background_command(&git)
                .current_dir(&tmp)
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success());
        };
        run(&["init", "-q"]);
        run(&["config", "user.email", "test@mesa.local"]);
        run(&["config", "user.name", "Mesa Test"]);
        // 显式开启 quotepath=true 模拟默认未关八进制转义的系统环境
        run(&["config", "core.quotepath", "true"]);
        fs::write(tmp.join("base.md"), "base\n").unwrap();
        run(&["add", "base.md"]);
        run(&["commit", "-q", "-m", "init"]);

        let cwd = tmp.to_string_lossy().into_owned();
        let base = capture_git_baseline(&cwd).unwrap();
        fs::write(tmp.join("综述初稿.md"), "新增中文段落\n").unwrap();

        let delta = compute_git_delta(&cwd, Some(&base));
        assert_eq!(delta.touched_paths, vec!["综述初稿.md".to_string()]);
        assert!(delta.summary_text.contains("综述初稿.md"), "摘要不应出现八进制乱码：{}", delta.summary_text);
        let violations = check_scope_violations(
            &delta.touched_paths,
            &["综述初稿.md".to_string()],
            ReadonlyCapability::Writable,
        );
        assert!(violations.is_empty(), "中文路径应精确匹配 --scope：{violations:?}");

        let _ = fs::remove_dir_all(&tmp);
    }


    #[test]
    fn verify_allowlist_readonly_env_scrub_and_post_verify_write_detection() {
        let tmp = std::env::temp_dir().join(format!(
            "mesa-dispatch-hardening-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(tmp.join(".ccode")).unwrap();
        let git = crate::agents::resolve_binary("git").expect("git binary");
        let run_git = |args: &[&str]| {
            let out = crate::process::background_command(&git)
                .current_dir(&tmp)
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success(), "git {args:?} failed");
        };
        run_git(&["init", "-q"]);
        run_git(&["config", "user.email", "test@mesa.local"]);
        run_git(&["config", "user.name", "Mesa Test"]);
        fs::write(
            tmp.join(".ccode").join("project.toml"),
            "[verify]\nallow = [\"echo ALLOW_OK\"]\n",
        )
        .unwrap();
        fs::write(tmp.join("ok.txt"), "base\n").unwrap();
        run_git(&["add", "-A"]);
        run_git(&["commit", "-q", "-m", "init"]);

        let cwd = tmp.to_string_lossy().into_owned();
        assert!(is_verify_in_project_allowlist(&cwd, "echo ALLOW_OK"));
        assert!(!is_verify_in_project_allowlist(&cwd, "echo NOT_ALLOWED"));

        // 白名单命中时无需额外人工放行即可执行
        let ok_allow = evaluate_mechanical_verdict(
            &cwd,
            &["ok.txt".into()],
            Some("echo ALLOW_OK"),
            ReadonlyCapability::Writable,
            &["ok.txt".into()],
            false,
            true,
        );
        assert_eq!(ok_allow.status, "passed");

        // 若子 Agent 本轮改动了 .ccode/project.toml，白名单作废（防自写白名单逃逸）
        let tampered = evaluate_mechanical_verdict(
            &cwd,
            &[".ccode/project.toml".into()],
            Some("echo ALLOW_OK"),
            ReadonlyCapability::Writable,
            &[".ccode/project.toml".into()],
            false,
            true,
        );
        assert_eq!(tampered.status, "unverifiable");
        assert_eq!(tampered.verify_exit_code, None);

        // 只读栏位禁止跑未白名单且未人工批准的自由命令
        let ro_blocked = evaluate_mechanical_verdict(
            &cwd,
            &[],
            Some("echo FREE_SHELL"),
            ReadonlyCapability::Hard,
            &[],
            false,
            true,
        );
        assert_eq!(ro_blocked.status, "unverifiable");
        assert!(ro_blocked.header.contains("只读栏位"));

        // 跑后复查：验收命令自身越界写入文件必须被抓出判失败
        let sneaky_cmd = "echo SNEAKY > sneaky_outside.txt";
        let post_caught = evaluate_mechanical_verdict(
            &cwd,
            &["ok.txt".into()],
            Some(sneaky_cmd),
            ReadonlyCapability::Writable,
            &["ok.txt".into()],
            true,
            true,
        );
        assert_eq!(post_caught.status, "failed");
        assert!(post_caught.header.contains("未授权写入"));
        assert!(post_caught.scope_violations.iter().any(|p| p.contains("sneaky_outside.txt")));

        // 敏感环境变量清洗规则核验
        assert!(should_scrub_verify_env_var("MESA_DESK_TOKEN"));
        assert!(should_scrub_verify_env_var("OPENAI_API_KEY"));
        assert!(should_scrub_verify_env_var("ANTHROPIC_AUTH_TOKEN"));
        assert!(should_scrub_verify_env_var("AWS_SECRET_ACCESS_KEY"));
        assert!(should_scrub_verify_env_var("SSH_AUTH_SOCK"));
        assert!(!should_scrub_verify_env_var("PATH"));
        assert!(!should_scrub_verify_env_var("CARGO_HOME"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn r17_ignored_file_overwrite_with_same_status_is_detected_as_scope_violation() {
        let tmp = std::env::temp_dir().join(format!(
            "mesa-dispatch-r17-ign-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(tmp.join("ignored_dir")).unwrap();
        let git = crate::agents::resolve_binary("git").expect("git binary");
        let run_git = |args: &[&str]| {
            let out = crate::process::background_command(&git)
                .current_dir(&tmp)
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success(), "git {args:?} failed");
        };
        run_git(&["init", "-q"]);
        run_git(&["config", "user.email", "test@mesa.local"]);
        run_git(&["config", "user.name", "Mesa Test"]);
        fs::write(tmp.join(".gitignore"), "*.out\nignored_dir/\n").unwrap();
        fs::write(tmp.join("tracked.txt"), "AAAA\n").unwrap();
        run_git(&["add", "-A"]);
        run_git(&["commit", "-q", "-m", "init"]);

        // 派发前工作区里已经存在：一个被 gitignore 的文件、一个被忽略目录内文件、一个已有脏改动的跟踪文件
        fs::write(tmp.join("scratch.out"), "1111\n").unwrap();
        fs::write(tmp.join("ignored_dir").join("inner.dat"), "XXXX\n").unwrap();
        fs::write(tmp.join("tracked.txt"), "BBBB\n").unwrap();

        let cwd = tmp.to_string_lossy().into_owned();
        let base = capture_git_baseline(&cwd).expect("Git 目录应采出基线");

        // 同字节长度、同状态码覆写全部三处（旧实现在同秒且无内容摘要及缺 --ignored 下全部漏检）
        fs::write(tmp.join("scratch.out"), "2222\n").unwrap();
        fs::write(tmp.join("ignored_dir").join("inner.dat"), "YYYY\n").unwrap();
        fs::write(tmp.join("tracked.txt"), "CCCC\n").unwrap();

        let delta = compute_git_delta(&cwd, Some(&base));
        assert!(delta.scope_verifiable);
        assert!(
            delta.touched_paths.iter().any(|p| p == "scratch.out"),
            "被忽略文件的覆写必须被抓出：{:?}",
            delta.touched_paths
        );
        assert!(
            delta.touched_paths.iter().any(|p| p.starts_with("ignored_dir")),
            "被忽略目录内文件的覆写必须被抓出：{:?}",
            delta.touched_paths
        );
        assert!(
            delta.touched_paths.iter().any(|p| p == "tracked.txt"),
            "已有脏文件被同长覆写必须被抓出：{:?}",
            delta.touched_paths
        );

        let verdict = evaluate_mechanical_verdict(
            &cwd,
            &["allowed.txt".into()],
            None,
            ReadonlyCapability::Writable,
            &delta.touched_paths,
            false,
            delta.scope_verifiable,
        );
        assert_eq!(verdict.status, "failed", "越界覆写绝不可放行：{verdict:?}");
        assert!(verdict.scope_violations.iter().any(|v| v == "scratch.out"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn r17_non_git_directory_fails_closed_as_unverifiable_never_passed() {
        let tmp = std::env::temp_dir().join(format!(
            "mesa-dispatch-r17-nongit-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&tmp).unwrap();
        let cwd = tmp.to_string_lossy().into_owned();

        let base = capture_git_baseline(&cwd);
        assert!(base.is_none(), "非 Git 目录不应返回基线");

        fs::write(tmp.join("secret_write.txt"), "leaked\n").unwrap();
        let delta = compute_git_delta(&cwd, base.as_ref());
        assert!(!delta.scope_verifiable, "非 Git 目录必须标为不可核验");

        // 只读栏位 + 非 Git 目录：绝不可误报 passed
        let ro_verdict = evaluate_mechanical_verdict(
            &cwd,
            &[],
            None,
            ReadonlyCapability::Hard,
            &delta.touched_paths,
            false,
            delta.scope_verifiable,
        );
        assert_eq!(ro_verdict.status, "unverifiable", "非 Git 目录必须 fail-closed：{ro_verdict:?}");

        // 带 --scope + 已批 --verify 的非 Git 目录：范围无法核验时同样必须停在 unverifiable，不跑命令
        let scoped_verdict = evaluate_mechanical_verdict(
            &cwd,
            &["allowed.txt".into()],
            Some("echo SHOULD_NOT_PASS"),
            ReadonlyCapability::Writable,
            &delta.touched_paths,
            true,
            delta.scope_verifiable,
        );
        assert_eq!(scoped_verdict.status, "unverifiable");
        assert_eq!(scoped_verdict.verify_exit_code, None);

        let _ = fs::remove_dir_all(&tmp);
    }
}

