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

/// 派发/放行瞬间采集的工作区 Git 基线
#[derive(Debug, Clone, Default)]
pub(crate) struct GitChangeBaseline {
    pub head_sha: Option<String>,
    pub dirty_fingerprints: HashMap<String, (String, Option<(u64, u128)>)>,
}

/// 本轮相对于派发基线的 Git 增量结果
#[derive(Debug, Clone, Default)]
pub(crate) struct GitDeltaReport {
    /// 本轮新增提交、暂存或工作树新触碰的相对路径（去重、不含 `.ccode/` 与派发前未动的旧脏文件）
    pub touched_paths: Vec<String>,
    /// 脱敏并限长后的可读摘要文本
    pub summary_text: String,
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

fn parse_porcelain_entry(line: &str) -> Option<(String, String)> {
    let raw = line.trim_end_matches(&['\r', '\n'][..]);
    if raw.len() < 4 {
        return None;
    }
    let xy = raw[..2].to_string();
    let rest = raw[3..].trim();
    let path = rest
        .rsplit_once(" -> ")
        .map(|(_, new_p)| new_p)
        .unwrap_or(rest)
        .trim_matches('"')
        .replace('\\', "/");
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

fn is_user_project_path(rel: &str) -> bool {
    let norm = rel.trim_start_matches("./").replace('\\', "/");
    !norm.is_empty() && norm != ".ccode" && !norm.starts_with(".ccode/")
}

/// 在真正向目标投递指令的瞬间采集 Git 基线（必须在互斥锁外调用）。
pub(crate) fn capture_git_baseline(cwd: &str) -> Option<GitChangeBaseline> {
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

/// 基于派发基线计算本轮真实增量（同时返回结构化触碰路径列表与可读摘要）。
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

    // 2. 工作树 + 暂存区增量
    if let Some(status_raw) = run_git_ro(&dir, &["status", "--short", "-uall"]) {
        let mut delta_lines: Vec<String> = Vec::new();
        let mut delta_paths: Vec<String> = Vec::new();
        for line in status_raw.lines() {
            let Some((xy, path)) = parse_porcelain_entry(line) else {
                continue;
            };
            if !is_user_project_path(&path) {
                continue;
            }
            let cur_fp = file_fingerprint(&dir, &path);
            let unchanged = base
                .dirty_fingerprints
                .get(&path)
                .is_some_and(|(old_xy, old_fp)| old_xy == &xy && old_fp == &cur_fp);
            if !unchanged {
                push_touched(&path);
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

    let summary_text = if sections.is_empty() {
        String::new()
    } else {
        redact_sensitive_text(&clip_chars(&sections.join("\n\n"), MAX_DIFF_CHARS))
    };
    GitDeltaReport {
        touched_paths: touched,
        summary_text,
    }
}

fn compute_snapshot_summary(dir: &Path) -> GitDeltaReport {
    let Some(status_out) = run_git_ro(dir, &["status", "--short"]).map(|s| s.trim().to_string())
    else {
        return GitDeltaReport::default();
    };
    if status_out.is_empty() {
        return GitDeltaReport::default();
    }
    let mut touched = Vec::new();
    for line in status_out.lines() {
        if let Some((_, p)) = parse_porcelain_entry(line) {
            if is_user_project_path(&p) && !touched.contains(&p) {
                touched.push(p);
            }
        }
    }
    let diff_stat = run_git_ro(dir, &["diff", "--stat", "HEAD"])
        .or_else(|| run_git_ro(dir, &["diff", "--stat"]))
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let combined = if diff_stat.is_empty() {
        status_out
    } else {
        format!("{status_out}\n\n{diff_stat}")
    };
    GitDeltaReport {
        touched_paths: touched,
        summary_text: redact_sensitive_text(&clip_chars(&combined, MAX_DIFF_CHARS)),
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

/// 在目标工作目录执行限时验收命令（超时自动终止整棵进程树，输出脱敏限长）。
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

/// 完工后由 Mesa 程序独立执行机械核验（不采信子 Agent 口头自述）。
pub(crate) fn evaluate_mechanical_verdict(
    cwd: &str,
    scope_rules: &[String],
    verify_cmd: Option<&str>,
    readonly: ReadonlyCapability,
    touched_paths: &[String],
) -> MechanicalVerdict {
    let violations = check_scope_violations(touched_paths, scope_rules, readonly);
    let clean_verify = verify_cmd.map(str::trim).filter(|s| !s.is_empty());

    let mut verify_exit_code = None;
    let mut verify_output = String::new();
    let mut verify_timeout_err: Option<String> = None;
    if let Some(cmd) = clean_verify {
        match execute_verify_command(cwd, cmd, DEFAULT_VERIFY_TIMEOUT_SECS) {
            Ok((code, out)) => {
                verify_exit_code = Some(code);
                verify_output = out;
            }
            Err(e) => {
                verify_timeout_err = Some(redact_sensitive_text(&e));
            }
        }
    }

    let has_scope_check = !normalize_scope_rules(scope_rules).is_empty()
        || readonly != ReadonlyCapability::Writable;
    let has_verify_check = clean_verify.is_some();

    if !violations.is_empty() {
        let v_list = violations.iter().take(5).cloned().collect::<Vec<_>>().join(", ");
        let extra = if let Some(code) = verify_exit_code {
            format!(" · 验收命令退出码 {code}")
        } else if let Some(ref te) = verify_timeout_err {
            format!(" · {te}")
        } else {
            String::new()
        };
        return MechanicalVerdict {
            status: "failed".into(),
            header: format!("[❌ 机械核验未通过 · 越界修改 {} 处（{v_list}）{extra}]", violations.len()),
            scope_violations: violations,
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

        let pass = evaluate_mechanical_verdict(
            &cwd,
            &["src".into()],
            Some("echo VERIFY_OK_42"),
            ReadonlyCapability::Writable,
            &["src/a.ts".into()],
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
        );
        assert_eq!(fail_cmd.status, "failed");
        assert_eq!(fail_cmd.verify_exit_code, Some(2));
        assert!(fail_cmd.verify_output.contains("FAIL_REASON"));

        let fail_scope = evaluate_mechanical_verdict(
            &cwd,
            &["src/allowed.ts".into()],
            Some("echo OK"),
            ReadonlyCapability::Writable,
            &["src/forbidden.ts".into()],
        );
        assert_eq!(fail_scope.status, "failed");
        assert_eq!(fail_scope.scope_violations, vec!["src/forbidden.ts".to_string()]);

        let unv = evaluate_mechanical_verdict(
            &cwd,
            &[],
            None,
            ReadonlyCapability::Writable,
            &["src/a.ts".into()],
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
}
