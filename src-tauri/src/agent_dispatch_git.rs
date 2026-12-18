//! 跨 Agent 派活的 Git 基线采集与工作树增量指纹核对（含 ignored 文件/目录与内容摘要，防同状态覆写逃逸）。

use crate::sessions::redact_sensitive_text;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

const MAX_DIFF_CHARS: usize = 3500;
const PROJECT_TOML: &str = ".ccode/project.toml";
const PROJECT_TOML_PATHSPEC: &str = ":(top,icase).ccode/project.toml";

fn clip_chars(s: &str, cap: usize) -> String {
    let trimmed = s.trim();
    if trimmed.chars().count() <= cap {
        return trimmed.to_string();
    }
    let cut: String = trimmed.chars().take(cap).collect();
    format!("{cut}\n…（内容过长已截断）")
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
    project_toml: (Option<FileFingerprint>, String),
}

/// 本轮相对于派发基线的 Git 增量结果
#[derive(Debug, Clone, Default)]
pub(crate) struct GitDeltaReport {
    /// 本轮新增提交、暂存或工作树新触碰的相对路径（去重、不含 `.ccode/` 与派发前未动的旧脏文件）
    pub touched_paths: Vec<String>,
    pub touched_project_toml: bool,
    /// 脱敏并限长后的可读摘要文本
    pub summary_text: String,
    /// 工作区是否具备可机验的 Git 基线与状态（非 Git 目录或采集失败时为 false，必须 fail-closed）
    pub scope_verifiable: bool,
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

fn project_toml_snapshot(dir: &Path) -> Option<(Option<FileFingerprint>, String)> {
    let root = run_git_ro(dir, &["rev-parse", "--show-toplevel"])?;
    let staged = run_git_ro(dir, &["ls-files", "--stage", "--", PROJECT_TOML_PATHSPEC])?;
    Some((file_fingerprint(Path::new(root.trim()), PROJECT_TOML), staged))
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
    let project_toml = project_toml_snapshot(&dir)?;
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
        project_toml,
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
    let mut touched_project_toml = project_toml_snapshot(&dir).as_ref() != Some(&base.project_toml);
    if cur_head != base.head_sha {
        touched_project_toml |= cur_head.as_ref().is_none_or(|head| {
            let range = base.head_sha.as_ref().map_or_else(|| head.clone(), |old| format!("{old}..{head}"));
            run_git_ro(&dir, &["log", "--format=%H", "--full-history", "-n", "1", &range, "--", PROJECT_TOML_PATHSPEC])
                .is_none_or(|log| !log.trim().is_empty())
        });
    }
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
            touched_project_toml,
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
        touched_project_toml,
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
            touched_project_toml: true,
            ..GitDeltaReport::default()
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
        touched_project_toml: true,
        summary_text: if combined.is_empty() {
            String::new()
        } else {
            redact_sensitive_text(&clip_chars(&combined, MAX_DIFF_CHARS))
        },
        scope_verifiable: false,
    }
}
