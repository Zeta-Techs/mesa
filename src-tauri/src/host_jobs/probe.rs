//! M4a 声明式只读探针（零 `status_probe_cmd`、新增子进程数恒为 0）与零 Token 弹性看守器。

use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use super::authoring::is_link_or_reparse_point;
use super::spec::AttemptState;

const MAX_TAIL_BYTES: usize = 64 * 1024;
const MAX_JSON_BYTES: usize = 256 * 1024;
const MAX_GLOB_RESULTS: usize = 128;
const PER_PROBE_BUDGET: Duration = Duration::from_millis(250);
pub(crate) const PROBE_RING_MAX_LINES: usize = 512;

/// 严格白名单声明式只读探针（彻底禁止任意命令字段）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ProbeSpec {
    ProcStats,
    FileTail {
        path: String,
        #[serde(default)]
        pattern: Option<String>,
        #[serde(default)]
        max_bytes: Option<usize>,
    },
    FileStat {
        glob: String,
    },
    JsonField {
        path: String,
        pointer: String,
    },
    DiskFree {
        path: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeSample {
    pub kind: String,
    pub ok: bool,
    pub summary: String,
    #[serde(default)]
    pub value: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeSnapshot {
    pub timestamp_ms: i64,
    pub samples: Vec<ProbeSample>,
    /// 硬不变量证据：本次探针执行期间新增子进程数恒为 0
    pub spawned_children: usize,
    pub headline: String,
}

/// 逐段检查路径：拒绝 `..`、拒绝任何符号链接组件、拒绝 FIFO/套接字/设备文件，并校验落在 `allowed_root` 内。
pub(crate) fn safe_resolve_regular_file(
    allowed_root: &Path,
    raw_path: &str,
) -> Result<PathBuf, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err("探针路径为空".into());
    }
    let root_canon = fs::canonicalize(allowed_root)
        .map_err(|e| format!("无法规范化探针根目录: {e}"))?;

    let input_path = Path::new(trimmed);
    let candidate = if input_path.is_absolute() {
        input_path.to_path_buf()
    } else {
        root_canon.join(input_path)
    };

    // 显式拒绝 ParentDir (`..`)
    for comp in input_path.components() {
        if matches!(comp, Component::ParentDir) {
            return Err("探针路径禁止包含 .. 越界跳转".into());
        }
    }

    // 计算相对 `root_canon` 的路径并逐段用 symlink_metadata 拒绝符号链接
    let rel = if let Ok(r) = candidate.strip_prefix(&root_canon) {
        r.to_path_buf()
    } else if let Ok(r) = candidate.strip_prefix(allowed_root) {
        r.to_path_buf()
    } else {
        // 可能是大小写不同的绝对路径：先校验文本包含关系
        if !crate::paths::path_within(
            &candidate.to_string_lossy(),
            &root_canon.to_string_lossy(),
        ) {
            return Err("探针路径越出允许目录边界".into());
        }
        let canon = fs::canonicalize(&candidate)
            .map_err(|e| format!("无法解析探针文件: {e}"))?;
        if !crate::paths::path_within(&canon.to_string_lossy(), &root_canon.to_string_lossy()) {
            return Err("探针目标越出允许目录边界".into());
        }
        canon
            .strip_prefix(&root_canon)
            .map_err(|_| "探针路径越出允许目录边界".to_string())?
            .to_path_buf()
    };

    let mut cur = root_canon.clone();
    for comp in rel.components() {
        match comp {
            Component::Normal(seg) => {
                cur.push(seg);
                let meta = fs::symlink_metadata(&cur)
                    .map_err(|e| format!("探针目标不可读: {e}"))?;
                if is_link_or_reparse_point(&meta) {
                    return Err("探针拒绝读取符号链接以防目录逃逸".into());
                }
            }
            Component::CurDir => {}
            _ => return Err("探针路径包含非法段".into()),
        }
    }

    let final_meta = fs::symlink_metadata(&cur).map_err(|e| format!("探针目标不可读: {e}"))?;
    if !final_meta.file_type().is_file() {
        return Err("探针仅允许读取普通文件（拒绝 FIFO / 设备 / 目录 / 符号链接）".into());
    }
    Ok(cur)
}

fn open_regular_nonblocking(path: &Path) -> Result<File, String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{FileTypeExt, OpenOptionsExt};
        let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
        let ft = meta.file_type();
        if ft.is_fifo() || ft.is_socket() || ft.is_char_device() || ft.is_block_device() || !ft.is_file() {
            return Err("拒绝打开非普通文件（FIFO / 套接字 / 设备）".into());
        }
        // O_NONBLOCK | O_NOFOLLOW 防 TOCTOU 竞争下卡死在 FIFO 或跟随新换上的符号链接
        const O_NONBLOCK_FLAG: i32 = {
            #[cfg(target_os = "macos")]
            { 0x0004 }
            #[cfg(target_os = "linux")]
            { 0x0800 }
            #[cfg(not(any(target_os = "macos", target_os = "linux")))]
            { 0 }
        };
        const O_NOFOLLOW_FLAG: i32 = {
            #[cfg(target_os = "macos")]
            { 0x0100 }
            #[cfg(all(target_os = "linux", any(target_arch = "aarch64", target_arch = "arm")))]
            { 0x8000 }
            #[cfg(all(target_os = "linux", not(any(target_arch = "aarch64", target_arch = "arm"))))]
            { 0x20000 }
            #[cfg(not(any(target_os = "macos", target_os = "linux")))]
            { 0 }
        };
        let f = fs::OpenOptions::new()
            .read(true)
            .custom_flags(O_NONBLOCK_FLAG | O_NOFOLLOW_FLAG)
            .open(path)
            .map_err(|e| format!("打开探针文件失败: {e}"))?;
        let opened_meta = f.metadata().map_err(|e| e.to_string())?;
        if !opened_meta.file_type().is_file() {
            return Err("打开后二次核验非普通文件".into());
        }
        Ok(f)
    }
    #[cfg(not(unix))]
    {
        let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
        if is_link_or_reparse_point(&meta) || !meta.file_type().is_file() {
            return Err("拒绝打开非普通文件".into());
        }
        File::open(path).map_err(|e| format!("打开探针文件失败: {e}"))
    }
}

/// 在进程内执行一组声明式只读探针（绝不拉起任何子进程，严格限字节与耗时）。
pub(crate) fn run_probes_bounded(
    allowed_root: &Path,
    specs: &[ProbeSpec],
    tracked_pids: &[u32],
) -> ProbeSnapshot {
    let mut samples = Vec::with_capacity(specs.len());
    for spec in specs {
        let started = Instant::now();
        let sample = match spec {
            ProbeSpec::ProcStats => run_proc_stats(tracked_pids),
            ProbeSpec::FileTail {
                path,
                pattern,
                max_bytes,
            } => run_file_tail(allowed_root, path, pattern.as_deref(), *max_bytes, started),
            ProbeSpec::FileStat { glob } => run_file_stat(allowed_root, glob, started),
            ProbeSpec::JsonField { path, pointer } => {
                run_json_field(allowed_root, path, pointer, started)
            }
            ProbeSpec::DiskFree { path } => run_disk_free(allowed_root, path),
        };
        samples.push(sample);
    }
    let headline = samples
        .iter()
        .filter(|s| s.ok && !s.summary.is_empty())
        .map(|s| s.summary.as_str())
        .take(3)
        .collect::<Vec<_>>()
        .join(" · ");
    ProbeSnapshot {
        timestamp_ms: chrono::Utc::now().timestamp_millis(),
        samples,
        spawned_children: 0,
        headline,
    }
}

fn run_proc_stats(tracked_pids: &[u32]) -> ProbeSample {
    if tracked_pids.is_empty() {
        return ProbeSample {
            kind: "proc_stats".into(),
            ok: true,
            summary: "无活跃进程".into(),
            value: serde_json::json!({ "aliveCount": 0, "rssMb": 0.0, "cpuPercent": 0.0 }),
        };
    }
    let spids: Vec<sysinfo::Pid> = tracked_pids.iter().map(|p| sysinfo::Pid::from_u32(*p)).collect();
    let mut sys = sysinfo::System::new();
    sys.refresh_processes(sysinfo::ProcessesToUpdate::Some(&spids), true);
    std::thread::sleep(sysinfo::MINIMUM_CPU_UPDATE_INTERVAL.max(Duration::from_millis(150)));
    sys.refresh_processes(sysinfo::ProcessesToUpdate::Some(&spids), true);
    let mut alive = 0usize;
    let mut rss_bytes: u64 = 0;
    let mut cpu_pct: f32 = 0.0;
    for sp in &spids {
        if let Some(p) = sys.process(*sp) {
            alive += 1;
            rss_bytes = rss_bytes.saturating_add(p.memory());
            cpu_pct += p.cpu_usage();
        }
    }
    let rss_mb = (rss_bytes as f64) / (1024.0 * 1024.0);
    ProbeSample {
        kind: "proc_stats".into(),
        ok: true,
        summary: format!("{alive} 进程 · 内存 {:.1} MB · CPU {:.0}%", rss_mb, cpu_pct),
        value: serde_json::json!({
            "aliveCount": alive,
            "rssBytes": rss_bytes,
            "rssMb": (rss_mb * 10.0).round() / 10.0,
            "cpuPercent": cpu_pct.round(),
        }),
    }
}

fn run_file_tail(
    root: &Path,
    path: &str,
    pattern: Option<&str>,
    max_bytes: Option<usize>,
    started: Instant,
) -> ProbeSample {
    let resolved = match safe_resolve_regular_file(root, path) {
        Ok(p) => p,
        Err(e) => {
            return ProbeSample {
                kind: "file_tail".into(),
                ok: false,
                summary: e,
                value: serde_json::Value::Null,
            };
        }
    };
    let mut f = match open_regular_nonblocking(&resolved) {
        Ok(f) => f,
        Err(e) => {
            return ProbeSample {
                kind: "file_tail".into(),
                ok: false,
                summary: e,
                value: serde_json::Value::Null,
            };
        }
    };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let cap = max_bytes.unwrap_or(16 * 1024).clamp(256, MAX_TAIL_BYTES) as u64;
    let start_pos = len.saturating_sub(cap);
    let _ = f.seek(SeekFrom::Start(start_pos));
    let mut buf = Vec::with_capacity(cap.min(MAX_TAIL_BYTES as u64) as usize);
    let _ = f.take(cap).read_to_end(&mut buf);
    let text = String::from_utf8_lossy(&buf);

    let mut matched_line: Option<String> = None;
    let mut last_nonempty: Option<String> = None;
    let needle = pattern.map(str::trim).filter(|s| !s.is_empty());
    for line in text.lines() {
        if started.elapsed() > PER_PROBE_BUDGET {
            break;
        }
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        last_nonempty = Some(t.chars().take(200).collect());
        if let Some(pat) = needle {
            if simple_pattern_match(t, pat) {
                matched_line = Some(t.chars().take(200).collect());
            }
        }
    }
    let picked = matched_line.or(last_nonempty).unwrap_or_default();
    let redacted = crate::sessions::redact_sensitive_text(&picked);
    ProbeSample {
        kind: "file_tail".into(),
        ok: true,
        summary: if redacted.is_empty() {
            format!("日志 {len} 字节（暂无匹配行）")
        } else {
            redacted.clone()
        },
        value: serde_json::json!({ "sizeBytes": len, "line": redacted, "truncated": len > cap }),
    }
}

/// 零回溯有界通配/字面量匹配（支持 `*` 通配与 `|` 或分支，彻底杜绝 ReDoS 拖垮主机）
fn simple_pattern_match(line: &str, pattern: &str) -> bool {
    for branch in pattern.split('|').take(12) {
        let b = branch.trim();
        if b.is_empty() {
            continue;
        }
        if !b.contains('*') {
            if line.contains(b) {
                return true;
            }
            continue;
        }
        let mut cursor = line;
        let mut ok = true;
        for part in b.split('*').filter(|s| !s.is_empty()) {
            if let Some(idx) = cursor.find(part) {
                cursor = &cursor[idx + part.len()..];
            } else {
                ok = false;
                break;
            }
        }
        if ok {
            return true;
        }
    }
    false
}

fn run_file_stat(root: &Path, glob: &str, started: Instant) -> ProbeSample {
    let trimmed = glob.trim().replace('\\', "/");
    let path = Path::new(&trimmed);
    if trimmed.is_empty() || trimmed.contains([':', '\0']) || trimmed.contains("..")
        || path.has_root() || path.components().any(|c| matches!(c, Component::Prefix(_)))
    {
        return ProbeSample {
            kind: "file_stat".into(),
            ok: false,
            summary: "file_stat 通配模式非法".into(),
            value: serde_json::Value::Null,
        };
    }
    let Ok(root_canon) = fs::canonicalize(root) else {
        return ProbeSample {
            kind: "file_stat".into(),
            ok: false,
            summary: "根目录不可访问".into(),
            value: serde_json::Value::Null,
        };
    };
    let (sub_dir, name_pat) = match trimmed.rsplit_once('/') {
        Some((d, f)) => (d, f),
        None => ("", trimmed.as_str()),
    };
    let target_dir = if sub_dir.is_empty() {
        root_canon.clone()
    } else {
        let mut cur = root_canon.clone();
        for seg in sub_dir.split('/').filter(|s| !s.is_empty()) {
            cur.push(seg);
            let Ok(m) = fs::symlink_metadata(&cur) else {
                return ProbeSample {
                    kind: "file_stat".into(),
                    ok: true,
                    summary: "匹配 0 个文件".into(),
                    value: serde_json::json!({ "count": 0, "totalBytes": 0 }),
                };
            };
            if is_link_or_reparse_point(&m) || !m.is_dir() {
                return ProbeSample {
                    kind: "file_stat".into(),
                    ok: false,
                    summary: "file_stat 拒绝穿过符号链接目录".into(),
                    value: serde_json::Value::Null,
                };
            }
        }
        cur
    };

    if !crate::paths::path_within_path(&target_dir, &root_canon) && !target_dir.starts_with(&root_canon) {
        return ProbeSample {
            kind: "file_stat".into(),
            ok: false,
            summary: "file_stat 目标越出允许目录".into(),
            value: serde_json::Value::Null,
        };
    }
    let Ok(rd) = fs::read_dir(&target_dir) else {
        return ProbeSample {
            kind: "file_stat".into(),
            ok: false,
            summary: "读取目录失败".into(),
            value: serde_json::Value::Null,
        };
    };
    let mut count = 0usize;
    let mut total_bytes = 0u64;
    for ent in rd.flatten() {
        if count >= MAX_GLOB_RESULTS || started.elapsed() > PER_PROBE_BUDGET {
            break;
        }
        let name = ent.file_name().to_string_lossy().into_owned();
        if !wildcard_match_name(&name, name_pat) {
            continue;
        }
        if let Ok(m) = fs::symlink_metadata(ent.path()) {
            if !is_link_or_reparse_point(&m) && m.file_type().is_file() {
                count += 1;
                total_bytes = total_bytes.saturating_add(m.len());
            }
        }
    }
    ProbeSample {
        kind: "file_stat".into(),
        ok: true,
        summary: format!("匹配 {count} 个产物（{:.1} KB）", (total_bytes as f64) / 1024.0),
        value: serde_json::json!({ "count": count, "totalBytes": total_bytes }),
    }
}

pub(super) fn wildcard_match_name(name: &str, pat: &str) -> bool {
    if pat == "*" {
        return true;
    }
    let parts: Vec<&str> = pat.split('*').collect();
    if parts.len() == 1 {
        return name == pat;
    }
    let mut rest = name;
    if !parts[0].is_empty() {
        let Some(after) = rest.strip_prefix(parts[0]) else {
            return false;
        };
        rest = after;
    }
    let last = parts[parts.len() - 1];
    if !last.is_empty() {
        let Some(before) = rest.strip_suffix(last) else {
            return false;
        };
        rest = before;
    }
    for mid in &parts[1..parts.len() - 1] {
        if mid.is_empty() {
            continue;
        }
        let Some(pos) = rest.find(mid) else {
            return false;
        };
        rest = &rest[pos + mid.len()..];
    }
    true
}

fn redact_json_value(value: &serde_json::Value) -> serde_json::Value {
    use serde_json::Value;
    match value {
        Value::String(s) => Value::String(crate::sessions::redact_sensitive_text(s)),
        Value::Array(items) => Value::Array(items.iter().map(redact_json_value).collect()),
        Value::Object(fields) => Value::Object(fields.iter().map(|(k, v)| (k.clone(), redact_json_value(v))).collect()),
        _ => value.clone(),
    }
}

fn run_json_field(root: &Path, path: &str, pointer: &str, started: Instant) -> ProbeSample {
    let resolved = match safe_resolve_regular_file(root, path) {
        Ok(p) => p,
        Err(e) => {
            return ProbeSample {
                kind: "json_field".into(),
                ok: false,
                summary: e,
                value: serde_json::Value::Null,
            };
        }
    };
    let f = match open_regular_nonblocking(&resolved) {
        Ok(f) => f,
        Err(e) => {
            return ProbeSample {
                kind: "json_field".into(),
                ok: false,
                summary: e,
                value: serde_json::Value::Null,
            };
        }
    };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    if len > MAX_JSON_BYTES as u64 {
        return ProbeSample {
            kind: "json_field".into(),
            ok: false,
            summary: format!("JSON 文件超过 {} KiB 上限，已跳过", MAX_JSON_BYTES / 1024),
            value: serde_json::Value::Null,
        };
    }
    if started.elapsed() > PER_PROBE_BUDGET {
        return ProbeSample {
            kind: "json_field".into(),
            ok: false,
            summary: "探针超出单次时间预算".into(),
            value: serde_json::Value::Null,
        };
    }
    let mut raw = Vec::new();
    let _ = f.take(MAX_JSON_BYTES as u64).read_to_end(&mut raw);
    let parsed: serde_json::Value = match serde_json::from_slice(&raw) {
        Ok(v) => v,
        Err(_) => {
            return ProbeSample {
                kind: "json_field".into(),
                ok: false,
                summary: "JSON 文件不完整或已损坏".into(),
                value: serde_json::Value::Null,
            };
        }
    };
    let ptr = if pointer.starts_with('/') || pointer.is_empty() {
        pointer.to_string()
    } else {
        format!("/{pointer}")
    };
    match parsed.pointer(&ptr) {
        Some(v) => {
            let value = redact_json_value(v);
            let txt = crate::sessions::redact_sensitive_text(&value.to_string());
            ProbeSample {
                kind: "json_field".into(),
                ok: true,
                summary: format!("{pointer} = {}", txt.chars().take(120).collect::<String>()),
                value,
            }
        }
        None => ProbeSample {
            kind: "json_field".into(),
            ok: false,
            summary: format!("未找到字段 {pointer}"),
            value: serde_json::Value::Null,
        },
    }
}

fn run_disk_free(root: &Path, path: &str) -> ProbeSample {
    let target = if path.trim().is_empty() {
        root.to_path_buf()
    } else {
        let p = Path::new(path.trim());
        if p.is_absolute() { p.to_path_buf() } else { root.join(p) }
    };
    let canon = fs::canonicalize(&target).unwrap_or(target);
    let disks = sysinfo::Disks::new_with_refreshed_list();
    let mut best: Option<(usize, u64, u64)> = None;
    let canon_key = crate::paths::path_key(&canon.to_string_lossy());
    for d in disks.list() {
        let mp = crate::paths::path_key(&d.mount_point().to_string_lossy());
        if canon_key.strip_prefix(&mp).is_some_and(|rest| rest.is_empty() || rest.starts_with('/') || mp.ends_with('/')) {
            let mlen = mp.len();
            if best.is_none_or(|(bl, _, _)| mlen > bl) {
                best = Some((mlen, d.available_space(), d.total_space()));
            }
        }
    }
    match best {
        Some((_, avail, total)) => {
            let avail_gb = (avail as f64) / (1024.0 * 1024.0 * 1024.0);
            ProbeSample {
                kind: "disk_free".into(),
                ok: true,
                summary: format!("可用磁盘 {:.1} GB", avail_gb),
                value: serde_json::json!({ "availableBytes": avail, "totalBytes": total }),
            }
        }
        None => ProbeSample {
            kind: "disk_free".into(),
            ok: false,
            summary: "无法识别目标路径所在磁盘".into(),
            value: serde_json::Value::Null,
        },
    }
}

/// 环形缓冲写 `probe.jsonl`（严禁写 SQLite；超出 `max_lines` 原地裁剪，防止长时间运行写爆硬盘）。
pub(crate) fn append_probe_jsonl_ring(
    path: &Path,
    snapshot: &ProbeSnapshot,
    max_lines: usize,
) -> Result<(), String> {
    let cap = max_lines.max(16);
    let mut lines: VecDeque<String> = VecDeque::with_capacity(cap + 1);
    if let Ok(file) = File::open(path) {
        let reader = BufReader::new(file);
        for line in reader.lines().map_while(Result::ok) {
            if !line.trim().is_empty() {
                if lines.len() >= cap {
                    lines.pop_front();
                }
                lines.push_back(line);
            }
        }
    }
    let encoded = serde_json::to_string(snapshot).map_err(|e| e.to_string())?;
    if lines.len() >= cap {
        lines.pop_front();
    }
    lines.push_back(encoded);

    let tmp = path.with_extension(format!("ring-{}", std::process::id()));
    {
        let mut out = File::create(&tmp).map_err(|e| e.to_string())?;
        for l in &lines {
            writeln!(out, "{l}").map_err(|e| e.to_string())?;
        }
    }
    if fs::rename(&tmp, path).is_err() {
        let _ = fs::remove_file(path);
        fs::rename(&tmp, path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub(crate) fn read_latest_probe_headline(attempt_dir: &Path) -> Option<String> {
    let p = attempt_dir.join("probe.jsonl");
    let f = File::open(&p).ok()?;
    let reader = BufReader::new(f);
    let last = reader.lines().map_while(Result::ok).last()?;
    let snap: ProbeSnapshot = serde_json::from_str(&last).ok()?;
    (!snap.headline.is_empty()).then_some(snap.headline)
}

/// 零 Token 弹性看守节奏器（仅用于监工内免费规则检查，绝不挂 `scheduler.rs`、绝不唤醒 AI）
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AdaptiveWatchdog {
    step_index: usize,
    near_convergence: bool,
    hot_patched: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct WatchdogWakePlan {
    /// 睡醒或重启后只做一次零 Token 复评，绝不回放漏跑
    pub zero_token_rechecks: usize,
    /// 严禁自动唤醒任何花 Token 的 AI/模型请求（恒为 0）
    pub ai_model_wakeups: usize,
    pub next_interval_secs: u64,
}

const WATCHDOG_LADDER_SECS: &[u64] = &[180, 300, 900, 3600, 7200, 14400];

impl AdaptiveWatchdog {
    pub(crate) fn new() -> Self {
        Self {
            step_index: 0,
            near_convergence: false,
            hot_patched: false,
        }
    }

    pub(crate) fn current_interval_secs(&self) -> u64 {
        if self.hot_patched {
            return 300;
        }
        if self.near_convergence {
            return 900;
        }
        WATCHDOG_LADDER_SECS[self.step_index.min(WATCHDOG_LADDER_SECS.len() - 1)]
    }

    pub(crate) fn mark_steady_tick(&mut self) {
        self.hot_patched = false;
        if self.step_index + 1 < WATCHDOG_LADDER_SECS.len() {
            self.step_index += 1;
        }
    }

    pub(crate) fn set_near_convergence(&mut self, near: bool) {
        self.near_convergence = near;
    }

    /// 跨休眠或重开后按当前墙钟重算：只做 1 次免费复评，新增 AI/模型请求恒为 0。
    pub(crate) fn plan_after_sleep_or_restart(
        &mut self,
        elapsed_wall_secs: u64,
        state: AttemptState,
    ) -> WatchdogWakePlan {
        if state.is_terminal() {
            return WatchdogWakePlan {
                zero_token_rechecks: 0,
                ai_model_wakeups: 0,
                next_interval_secs: 0,
            };
        }
        if elapsed_wall_secs >= 3600 && !self.near_convergence {
            self.step_index = self.step_index.max(3);
        }
        WatchdogWakePlan {
            zero_token_rechecks: 1,
            ai_model_wakeups: 0,
            next_interval_secs: self.current_interval_secs(),
        }
    }
}
