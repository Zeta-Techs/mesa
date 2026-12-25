//! 聊天回合工作区检查点（Checkpoint / Rewind，2026-11-30）：
//!
//! - 每次发消息前为当前工作目录拍一份轻量快照，支持用户在历史用户气泡上点「回退到此步」预览差异并一键恢复文件；
//! - **绝不碰各 CLI 原始会话目录**，也**绝不改动用户的 `.git/index`、`HEAD`、`stash` 或分支**；
//! - **Git 仓库模式**（当 `cwd` 本身即为 Git 仓库/工作树根时）：使用临时 `GIT_INDEX_FILE` 执行 `git add -A` + `git write-tree`
//!   生成不可变 tree 对象，恢复时用临时 `GIT_INDEX_FILE` + `git read-tree` + `git checkout-index -f --stdin -z` 仅写回变动文件，
//!   再删去检查点之后新增的未忽略文件；
//! - **普通目录模式**（无 Git 的科研目录或处于父仓库子目录时）：扫描 `cwd` 下非忽略普通文件（单文件 ≤ 5 MB、总量 ≤ 500 个 / 50 MB，
//!   跳过符号链接与常见构建/依赖目录），按 SHA-256 存进 Mesa 自身配置目录下的 `checkpoints/_blobs/`，回退前逐项做路径穿越与符号链接校验。

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::{Duration, Instant};

static CHECKPOINT_LOCK: Mutex<()> = Mutex::new(());

/// 每个会话最多保留的检查点数（按时间裁剪最旧项）
const MAX_CHECKPOINTS_PER_SESSION: usize = 30;
/// 非 Git 目录单文件大小上限（5 MB）
const MAX_FS_FILE_BYTES: u64 = 5 * 1024 * 1024;
/// 非 Git 目录单次快照文件数上限
const MAX_FS_FILES: usize = 500;
/// 非 Git 目录单次快照总字节上限（50 MB）
const MAX_FS_TOTAL_BYTES: u64 = 50 * 1024 * 1024;
/// 单条 git 子进程超时
const GIT_TIMEOUT: Duration = Duration::from_secs(20);

/// 非 Git 目录快照跳过的高噪目录
const FS_SKIP_DIRS: &[&str] = &[
    ".git",
    ".ccode",
    "node_modules",
    "target",
    ".venv",
    "venv",
    "__pycache__",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".cache",
];

/// M1a（R03）：发送前同步快照等待预算（800ms–1s 折中取 900ms），超时立即放行并永久作废迟到快照
pub const DEFAULT_PRE_SEND_BUDGET_MS: u64 = 900;

fn default_snapshot_before_send() -> bool {
    true
}

fn default_capture_mode() -> String {
    "native_pre_send".to_string()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointEntryDto {
    pub id: String,
    pub session_key: String,
    pub turn_index: usize,
    pub label: String,
    pub cwd: String,
    /// `"git"` 或 `"fs"`
    pub kind: String,
    pub created_at_ms: i64,
    pub file_count: usize,
    /// 发送前基线是否在同步预算内完成（false 时整轮归入「来源不明」，迟到快照永久作废不回写）
    #[serde(default = "default_snapshot_before_send")]
    pub snapshot_before_send: bool,
    /// `"native_pre_send"` | `"session_segment"`（PTY 整段记录）| `"timeout_discarded"`
    #[serde(default = "default_capture_mode")]
    pub capture_mode: String,
    /// 后台迟到快照是否已被永久作废
    #[serde(default)]
    pub discarded_late: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointDiffFileDto {
    pub path: String,
    /// `"restore"`（覆盖还原） | `"create"`（找回已删） | `"delete"`（删除新增）
    pub action: String,
    /// 预览时刻当前工作区磁盘文件指纹（`missing` / `symlink:<sha256>` / `dir` / `file:<size>:<sha256>`）
    #[serde(default)]
    pub disk_fingerprint: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointPreviewDto {
    pub id: String,
    pub cwd: String,
    pub kind: String,
    pub files: Vec<CheckpointDiffFileDto>,
    pub unchanged_count: usize,
    /// 绑定目录、检查点 ID 与全部差异项磁盘指纹的整体预览凭据
    #[serde(default)]
    pub preview_token: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointFailedFileDto {
    pub path: String,
    pub action: String,
    pub error: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRestoreOptionsDto {
    /// 用户确认时所依据的预览结果；传入时写入端重验完整文件集与磁盘指纹，任何外部改动立即停止
    #[serde(default)]
    pub expected_preview: Option<CheckpointPreviewDto>,
    /// 用户勾选要恢复/清理的相对路径子集（None 表示恢复预览中的全部差异文件）
    #[serde(default)]
    pub selected_paths: Option<Vec<String>>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRestoreResultDto {
    pub restored: usize,
    pub deleted: usize,
    #[serde(default)]
    pub backup_id: Option<String>,
    #[serde(default)]
    pub backup_dir: Option<String>,
    #[serde(default)]
    pub processed_paths: Vec<String>,
    #[serde(default)]
    pub failed_paths: Vec<CheckpointFailedFileDto>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckpointRecord {
    #[serde(flatten)]
    entry: CheckpointEntryDto,
    /// Git 模式下保存的 tree 对象哈希
    #[serde(default)]
    tree_sha: Option<String>,
    #[serde(default)]
    dirty_before_send: Option<bool>,
}

#[derive(Default, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionManifest {
    records: Vec<CheckpointRecord>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FsSnapshotFile {
    files: BTreeMap<String, String>,
    /// Unix 文件权限位（0o777 掩码），用于非 Git 回退重建文件时保留脚本可执行位、避免落成 0600
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    modes: BTreeMap<String, u32>,
}

/// 临时文件自动清理守卫（用于私有 GIT_INDEX_FILE）
struct TempFileGuard(PathBuf);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
        // git 偶发留下的同名 .lock 也一并清理
        let mut lock = self.0.as_os_str().to_os_string();
        lock.push(".lock");
        let _ = fs::remove_file(PathBuf::from(lock));
    }
}

mod attribution;
mod restore;
pub(crate) use attribution::candidate_checkpoint;
use attribution::find_record;
use restore::{
    filter_selected_files, populate_preview_fingerprints, restore_fs_targets, restore_git_targets,
    save_pre_restore_backup, verify_expected_preview,
};

use crate::util::{now_ms, sha256_hex};

fn valid_hex_hash(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn checkpoints_base_dir() -> Result<PathBuf, String> {
    let cfg = crate::storage::config_root().ok_or("找不到 Mesa 配置目录")?;
    Ok(cfg.join("checkpoints"))
}

fn session_bucket_dir(base: &Path, session_key: &str) -> Result<PathBuf, String> {
    let trimmed = session_key.trim();
    if trimmed.is_empty() {
        return Err("会话标识不能为空".into());
    }
    let hash = sha256_hex(trimmed.as_bytes());
    Ok(base.join(&hash[..24]))
}

fn blobs_dir(base: &Path) -> PathBuf {
    base.join("_blobs")
}

fn temp_git_index_path() -> TempFileGuard {
    let name = format!(
        "mesa-cp-idx-{}-{}.idx",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    );
    TempFileGuard(std::env::temp_dir().join(name))
}

fn has_windows_drive_prefix(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

/// 校验检查点内的相对路径，杜绝路径穿越与 .git / 盘符注入（macOS 允许文件名带 `:`，不误杀）
fn normalize_rel_path(raw: &str) -> Result<String, String> {
    let s = raw.replace('\\', "/");
    if s.is_empty()
        || has_windows_drive_prefix(&s)
        || (cfg!(windows) && s.contains(':'))
        || s.starts_with('/')
        || s == ".git"
        || s.starts_with(".git/")
        || s.split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err(format!("检查点路径不安全：{raw}"));
    }
    Ok(s)
}

/// 在工作目录内解析目标路径，拒绝任何经由符号链接目录的路径段（叶节点自身为符号链接时由调用方不跟随地删除/替换）
fn safe_target_path(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let norm = normalize_rel_path(rel)?;
    let comps: Vec<_> = Path::new(&norm).components().collect();
    let mut cursor = root.to_path_buf();
    for (idx, comp) in comps.iter().enumerate() {
        if !matches!(comp, Component::Normal(_)) {
            return Err(format!("检查点路径无效：{rel}"));
        }
        cursor.push(comp);
        if idx + 1 < comps.len() {
            match fs::symlink_metadata(&cursor) {
                Ok(meta) if meta.file_type().is_symlink() => {
                    return Err(format!("路径经过符号链接，已拒绝回退：{rel}"));
                }
                Ok(_) => {}
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => return Err(err.to_string()),
            }
        }
    }
    Ok(cursor)
}

fn prune_empty_parents(root: &Path, file_path: &Path) {
    let mut cur = file_path.parent();
    while let Some(dir) = cur {
        if dir == root || !dir.starts_with(root) {
            break;
        }
        match fs::read_dir(dir) {
            Ok(mut entries) => {
                if entries.next().is_some() {
                    break;
                }
                if fs::remove_dir(dir).is_err() {
                    break;
                }
                cur = dir.parent();
            }
            Err(_) => break,
        }
    }
}

fn sanitize_label(label: &str) -> String {
    let collapsed = label
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let mut out = String::new();
    for ch in collapsed.chars().take(80) {
        out.push(ch);
    }
    out
}

fn load_manifest(bucket: &Path) -> Result<SessionManifest, String> {
    let path = bucket.join("index.json");
    let bytes = match fs::read(&path) {
        Ok(b) => b,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(SessionManifest::default());
        }
        Err(err) => return Err(format!("读取检查点清单失败：{err}")),
    };
    serde_json::from_slice(&bytes).map_err(|err| format!("检查点清单损坏：{err}"))
}

fn save_manifest(bucket: &Path, manifest: &SessionManifest) -> Result<(), String> {
    let path = bucket.join("index.json");
    let bytes = serde_json::to_vec_pretty(manifest).map_err(|e| e.to_string())?;
    crate::storage::atomic_write(&path, &bytes, true)
}

struct GitOutput {
    success: bool,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

/// 带超时与进程树清理的后台 git 调用（支持临时 GIT_INDEX_FILE 与 stdin 传参）
fn run_git_cmd(
    repo: &Path,
    args: &[&str],
    index_file: Option<&Path>,
    stdin_bytes: Option<&[u8]>,
) -> Result<GitOutput, String> {
    let mut cmd = crate::git_exec::git_command(repo, ["-c", "core.autocrlf=false"])?;
    if crate::git_exec::is_readonly_git_args(args) {
        cmd.env("GIT_OPTIONAL_LOCKS", "0");
    }
    cmd.args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(if stdin_bytes.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        });
    if let Some(idx) = index_file {
        cmd.env("GIT_INDEX_FILE", idx);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().map_err(|e| format!("启动 git 失败：{e}"))?;
    let pid = child.id();

    // 先拉起 stdout/stderr 排空线程再写 stdin，避免 macOS 管道缓冲写满时双向死锁
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let out_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut r) = stdout_pipe {
            let _ = std::io::Read::read_to_end(&mut r, &mut buf);
        }
        buf
    });
    let err_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut r) = stderr_pipe {
            let _ = std::io::Read::read_to_end(&mut r, &mut buf);
        }
        buf
    });

    let stdin_handle = stdin_bytes.and_then(|input| {
        let mut stdin = child.stdin.take()?;
        let data = input.to_vec();
        Some(std::thread::spawn(move || {
            let _ = stdin.write_all(&data);
            Vec::new()
        }))
    });

    let deadline = Instant::now() + GIT_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if Instant::now() >= deadline {
                    crate::pty::kill_process_tree(pid);
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(err) => {
                crate::pty::kill_process_tree(pid);
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("等待 git 进程失败：{err}"));
            }
        }
    };

    if let Some(h) = stdin_handle {
        let _ = crate::process::join_with_timeout(h, Duration::from_secs(1));
    }

    let stdout = crate::process::join_with_timeout(out_handle, Duration::from_secs(2));
    let stderr = crate::process::join_with_timeout(err_handle, Duration::from_secs(2));
    match status {
        Some(st) => Ok(GitOutput {
            success: st.success(),
            stdout,
            stderr,
        }),
        None => Err("Git 检查点操作超时".into()),
    }
}

/// 仅当 `cwd` 本身即为 Git 仓库/工作树根时才启用 Git 模式，避免误操作父目录或主目录仓库；
/// 先用 O(1) 的 `.git` 存在性检查拦截非 Git 目录，避免在无 Git 目录（如 scratch）每次发话白起 git 子进程。
fn detect_exact_git_root(cwd: &Path) -> Option<PathBuf> {
    if !cwd.join(".git").exists() {
        return None;
    }
    let out = run_git_cmd(cwd, &["rev-parse", "--show-toplevel"], None, None).ok()?;
    if !out.success {
        return None;
    }
    let top_raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if top_raw.is_empty() {
        return None;
    }
    let top = crate::paths::canonicalize_plain(Path::new(&top_raw)).ok()?;
    if crate::paths::same_path(&cwd.to_string_lossy(), &top.to_string_lossy()) {
        Some(top)
    } else {
        None
    }
}

pub(crate) fn capture_git(repo: &Path) -> Result<(String, usize), String> {
    let idx = temp_git_index_path();
    let add = run_git_cmd(repo, &["add", "-A"], Some(&idx.0), None)?;
    if !add.success {
        return Err(format!(
            "写入 Git 检查点索引失败：{}",
            String::from_utf8_lossy(&add.stderr).trim()
        ));
    }
    let tree = run_git_cmd(repo, &["write-tree"], Some(&idx.0), None)?;
    if !tree.success {
        return Err(format!(
            "生成 Git 检查点树失败：{}",
            String::from_utf8_lossy(&tree.stderr).trim()
        ));
    }
    let tree_sha = String::from_utf8_lossy(&tree.stdout).trim().to_string();
    if !valid_hex_hash(&tree_sha) {
        return Err("生成的 Git 树哈希无效".into());
    }
    let ls = run_git_cmd(repo, &["ls-files", "-z"], Some(&idx.0), None)?;
    let count = ls.stdout.iter().filter(|&&b| b == 0).count();
    Ok((tree_sha, count))
}

fn parse_nul_name_status(bytes: &[u8]) -> Result<Vec<CheckpointDiffFileDto>, String> {
    let mut parts = bytes.split(|&b| b == 0).filter(|p| !p.is_empty());
    let mut out = Vec::new();
    while let Some(status_raw) = parts.next() {
        let Some(path_raw) = parts.next() else {
            break;
        };
        let status = String::from_utf8_lossy(status_raw);
        let path = normalize_rel_path(&String::from_utf8_lossy(path_raw))?;
        let action = if status.starts_with('D') {
            // 在检查点里存在、但现在工作区已被删：回退会把它找回（创建）
            "create"
        } else {
            "restore"
        };
        out.push(CheckpointDiffFileDto {
            path,
            action: action.to_string(),
            disk_fingerprint: String::new(),
        });
    }
    Ok(out)
}

fn preview_git(repo: &Path, tree_sha: &str) -> Result<(Vec<CheckpointDiffFileDto>, usize), String> {
    if !valid_hex_hash(tree_sha) {
        return Err("Git 检查点标识无效".into());
    }
    let verify = run_git_cmd(repo, &["cat-file", "-t", tree_sha], None, None)?;
    if !verify.success || String::from_utf8_lossy(&verify.stdout).trim() != "tree" {
        return Err("该检查点的 Git 快照对象已不存在，无法回退".into());
    }
    let idx = temp_git_index_path();
    let rt = run_git_cmd(repo, &["read-tree", tree_sha], Some(&idx.0), None)?;
    if !rt.success {
        return Err(format!(
            "读取检查点树失败：{}",
            String::from_utf8_lossy(&rt.stderr).trim()
        ));
    }
    // 刷新私有临时索引的 stat 缓存（不触碰工作区与真实 .git/index），让 diff-files 精确按内容比对
    let _ = run_git_cmd(repo, &["update-index", "-q", "--refresh"], Some(&idx.0), None);

    let total_ls = run_git_cmd(repo, &["ls-files", "-z"], Some(&idx.0), None)?;
    let total_saved = total_ls.stdout.iter().filter(|&&b| b == 0).count();

    let diff = run_git_cmd(repo, &["diff-files", "--name-status", "-z"], Some(&idx.0), None)?;
    if !diff.success {
        return Err(format!(
            "比对检查点差异失败：{}",
            String::from_utf8_lossy(&diff.stderr).trim()
        ));
    }
    let mut files = parse_nul_name_status(&diff.stdout)?;
    let changed_existing = files.len();

    let others = run_git_cmd(
        repo,
        &["ls-files", "--others", "--exclude-standard", "-z"],
        Some(&idx.0),
        None,
    )?;
    if !others.success {
        return Err(format!(
            "扫描新增文件失败：{}",
            String::from_utf8_lossy(&others.stderr).trim()
        ));
    }
    let mut seen: BTreeSet<String> = files.iter().map(|f| f.path.clone()).collect();
    for raw in others.stdout.split(|&b| b == 0).filter(|p| !p.is_empty()) {
        let path = normalize_rel_path(&String::from_utf8_lossy(raw))?;
        if seen.insert(path.clone()) {
            files.push(CheckpointDiffFileDto {
                path,
                action: "delete".to_string(),
                disk_fingerprint: String::new(),
            });
        }
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    let unchanged = total_saved.saturating_sub(changed_existing);
    Ok((files, unchanged))
}

fn should_skip_fs_dir(name: &str) -> bool {
    FS_SKIP_DIRS.iter().any(|&skip| skip.eq_ignore_ascii_case(name))
}

/// 回退预览遍历的兜底上限：AI 单轮生成超过 500 个文件时仍允许回退清理，避免被建档上限反锁
const MAX_FS_PREVIEW_FILES: usize = 10_000;

fn walk_fs_files(
    root: &Path,
    dir: &Path,
    out: &mut BTreeMap<String, (PathBuf, u64)>,
    total_bytes: &mut u64,
    enforce_capture_limits: bool,
) -> Result<(), String> {
    let entries = fs::read_dir(dir).map_err(|e| format!("扫描目录失败：{e}"))?;
    for entry in entries {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let path = entry.path();
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if meta.is_dir() {
            if should_skip_fs_dir(&name_str) {
                continue;
            }
            walk_fs_files(root, &path, out, total_bytes, enforce_capture_limits)?;
            continue;
        }
        if !meta.is_file() {
            continue;
        }
        let size = meta.len();
        if enforce_capture_limits {
            if size > MAX_FS_FILE_BYTES {
                continue;
            }
            if out.len() >= MAX_FS_FILES {
                return Err(format!(
                    "非 Git 目录文件超过 {MAX_FS_FILES} 个，已跳过自动文件快照"
                ));
            }
            if total_bytes.saturating_add(size) > MAX_FS_TOTAL_BYTES {
                return Err("非 Git 目录体积超过 50 MB，已跳过自动文件快照".into());
            }
        } else if out.len() >= MAX_FS_PREVIEW_FILES {
            return Err(format!(
                "目录文件超过 {MAX_FS_PREVIEW_FILES} 个，无法执行非 Git 回退预览"
            ));
        }
        let rel_path = path
            .strip_prefix(root)
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        if let Ok(norm) = normalize_rel_path(&rel_path) {
            *total_bytes = total_bytes.saturating_add(size);
            out.insert(norm, (path, size));
        }
    }
    Ok(())
}

fn capture_fs(base: &Path, bucket: &Path, cp_id: &str, cwd: &Path) -> Result<usize, String> {
    let mut found = BTreeMap::new();
    let mut total_bytes = 0u64;
    walk_fs_files(cwd, cwd, &mut found, &mut total_bytes, true)?;
    let bdir = blobs_dir(base);
    fs::create_dir_all(&bdir).map_err(|e| format!("创建快照存储目录失败：{e}"))?;

    let mut file_map = BTreeMap::new();
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut modes = BTreeMap::new();
    for (rel, (full, _)) in &found {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if let Ok(meta) = fs::metadata(full) {
                modes.insert(rel.clone(), meta.permissions().mode() & 0o777);
            }
        }
        let bytes = fs::read(full).map_err(|e| format!("读取文件 {rel} 失败：{e}"))?;
        let hash = sha256_hex(&bytes);
        let blob_path = bdir.join(&hash);
        if !blob_path.exists() {
            crate::storage::atomic_write(&blob_path, &bytes, true)?;
        }
        file_map.insert(rel.clone(), hash);
    }
    let snap = FsSnapshotFile {
        files: file_map,
        modes,
    };
    let snap_path = bucket.join(format!("{cp_id}.json"));
    let json = serde_json::to_vec(&snap).map_err(|e| e.to_string())?;
    crate::storage::atomic_write(&snap_path, &json, true)?;
    Ok(found.len())
}

fn load_fs_snapshot(bucket: &Path, cp_id: &str) -> Result<FsSnapshotFile, String> {
    let path = bucket.join(format!("{cp_id}.json"));
    let bytes = fs::read(&path).map_err(|_| "该检查点的文件快照已丢失，无法回退".to_string())?;
    let snap: FsSnapshotFile =
        serde_json::from_slice(&bytes).map_err(|e| format!("检查点快照损坏：{e}"))?;
    for (rel, hash) in &snap.files {
        normalize_rel_path(rel)?;
        if !valid_hex_hash(hash) {
            return Err("检查点文件摘要无效".into());
        }
    }
    Ok(snap)
}

fn preview_fs(bucket: &Path, cp_id: &str, cwd: &Path) -> Result<(Vec<CheckpointDiffFileDto>, usize), String> {
    let snap = load_fs_snapshot(bucket, cp_id)?;
    let mut current = BTreeMap::new();
    let mut total_bytes = 0u64;
    walk_fs_files(cwd, cwd, &mut current, &mut total_bytes, false)?;

    let mut files = Vec::new();
    let mut unchanged = 0usize;

    for (rel, saved_hash) in &snap.files {
        match current.get(rel) {
            Some((full, size)) => {
                // 超出快照单文件上限的新内容肯定与原摘要不同，直接判为需要恢复，避免整文件读入内存
                let changed = if *size > MAX_FS_FILE_BYTES {
                    true
                } else {
                    let bytes = fs::read(full).map_err(|e| format!("读取文件 {rel} 失败：{e}"))?;
                    &sha256_hex(&bytes) != saved_hash
                };
                if !changed {
                    unchanged += 1;
                } else {
                    files.push(CheckpointDiffFileDto {
                        path: rel.clone(),
                        action: "restore".to_string(),
                        disk_fingerprint: String::new(),
                    });
                }
            }
            None => {
                files.push(CheckpointDiffFileDto {
                    path: rel.clone(),
                    action: "create".to_string(),
                    disk_fingerprint: String::new(),
                });
            }
        }
    }
    for rel in current.keys() {
        if !snap.files.contains_key(rel) {
            files.push(CheckpointDiffFileDto {
                path: rel.clone(),
                action: "delete".to_string(),
                disk_fingerprint: String::new(),
            });
        }
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok((files, unchanged))
}

#[cfg(test)]
fn capture_in_base(
    base: &Path,
    session_key: &str,
    turn_index: usize,
    label: &str,
    cwd: &str,
) -> Result<CheckpointEntryDto, String> {
    let expanded = crate::sessions::expand_tilde(cwd.trim());
    if expanded.is_empty() {
        return Err("工作目录为空，无法创建检查点".into());
    }
    let root = crate::paths::canonicalize_plain(Path::new(&expanded))
        .map_err(|e| format!("工作目录无效：{e}"))?;
    if !root.is_dir() {
        return Err("工作目录不存在".into());
    }

    let bucket = session_bucket_dir(base, session_key)?;
    let cp_id = format!("cp-{}", uuid::Uuid::new_v4().simple());

    let (kind, file_count, tree_sha) = if let Some(git_root) = detect_exact_git_root(&root) {
        let (sha, count) = capture_git(&git_root)?;
        ("git".to_string(), count, Some(sha))
    } else {
        fs::create_dir_all(&bucket).map_err(|e| format!("创建会话检查点目录失败：{e}"))?;
        let count = capture_fs(base, &bucket, &cp_id, &root)?;
        ("fs".to_string(), count, None)
    };

    let entry = CheckpointEntryDto {
        id: cp_id,
        session_key: session_key.trim().to_string(),
        turn_index,
        label: sanitize_label(label),
        cwd: root.to_string_lossy().into_owned(),
        kind,
        created_at_ms: now_ms(),
        file_count,
        snapshot_before_send: true,
        capture_mode: default_capture_mode(),
        discarded_late: false,
    };

    let _guard = CHECKPOINT_LOCK
        .lock()
        .map_err(|_| "检查点锁异常".to_string())?;
    let mut manifest = load_manifest(&bucket)?;
    manifest.records.push(CheckpointRecord {
        entry: entry.clone(),
        tree_sha,
        dirty_before_send: None,
    });
    // 超过上限时裁剪最旧记录，同时删掉对应 fs 快照文件
    if manifest.records.len() > MAX_CHECKPOINTS_PER_SESSION {
        let excess = manifest.records.len() - MAX_CHECKPOINTS_PER_SESSION;
        for old in manifest.records.drain(0..excess) {
            if old.entry.kind == "fs" {
                let _ = fs::remove_file(bucket.join(format!("{}.json", old.entry.id)));
            }
        }
    }
    save_manifest(&bucket, &manifest)?;
    Ok(entry)
}

fn list_in_base(base: &Path, session_key: &str) -> Result<Vec<CheckpointEntryDto>, String> {
    let bucket = session_bucket_dir(base, session_key)?;
    let _guard = CHECKPOINT_LOCK
        .lock()
        .map_err(|_| "检查点锁异常".to_string())?;
    let manifest = load_manifest(&bucket)?;
    Ok(manifest.records.into_iter().map(|r| r.entry).collect())
}

fn preview_in_base(
    base: &Path,
    session_key: &str,
    checkpoint_id: &str,
) -> Result<CheckpointPreviewDto, String> {
    let (bucket, record) = find_record(base, session_key, checkpoint_id)?;
    if !record.entry.snapshot_before_send || record.entry.discarded_late {
        return Err("该回合发送前快照超时作废，没有可回退的基线快照".into());
    }
    let root = crate::paths::canonicalize_plain(Path::new(&record.entry.cwd))
        .map_err(|e| format!("检查点工作目录不可用：{e}"))?;
    if !root.is_dir() {
        return Err("检查点工作目录已不存在".into());
    }
    let (mut files, unchanged_count) = if record.entry.kind == "git" {
        let sha = record
            .tree_sha
            .as_deref()
            .ok_or("Git 检查点缺少树哈希")?;
        preview_git(&root, sha)?
    } else {
        preview_fs(&bucket, &record.entry.id, &root)?
    };
    let preview_token =
        populate_preview_fingerprints(&root, &record.entry.id, &record.entry.kind, &mut files)?;
    Ok(CheckpointPreviewDto {
        id: record.entry.id,
        cwd: record.entry.cwd,
        kind: record.entry.kind,
        files,
        unchanged_count,
        preview_token,
    })
}

#[cfg(test)]
fn restore_in_base(
    base: &Path,
    session_key: &str,
    checkpoint_id: &str,
) -> Result<CheckpointRestoreResultDto, String> {
    restore_with_options_in_base(base, session_key, checkpoint_id, None, false)
}

fn restore_with_options_in_base(
    base: &Path,
    session_key: &str,
    checkpoint_id: &str,
    options: Option<&CheckpointRestoreOptionsDto>,
    active_writer_busy: bool,
) -> Result<CheckpointRestoreResultDto, String> {
    if active_writer_busy {
        return Err("当前工作目录存在正在运行的可写任务或长作业，请先停止活动写入后再执行文件回退".into());
    }
    let (bucket, record) = find_record(base, session_key, checkpoint_id)?;
    if !record.entry.snapshot_before_send || record.entry.discarded_late {
        return Err("该回合发送前快照超时作废，没有可回退的基线快照".into());
    }
    let root = crate::paths::canonicalize_plain(Path::new(&record.entry.cwd))
        .map_err(|e| format!("检查点工作目录不可用：{e}"))?;
    if !root.is_dir() {
        return Err("检查点工作目录已不存在".into());
    }

    let fresh = preview_in_base(base, session_key, checkpoint_id)?;
    if let Some(expected) = options.and_then(|o| o.expected_preview.as_ref()) {
        verify_expected_preview(&root, expected, &fresh)?;
    }
    let targets = filter_selected_files(
        &fresh.files,
        options.and_then(|o| o.selected_paths.as_deref()),
    )?;
    if targets.is_empty() {
        return Ok(CheckpointRestoreResultDto::default());
    }

    // 写入/删除前先保存一份可恢复备份并生成可查回执
    let (backup_id, backup_dir) =
        save_pre_restore_backup(base, session_key, checkpoint_id, &root, &targets)?;

    if record.entry.kind == "git" {
        let sha = record
            .tree_sha
            .as_deref()
            .ok_or("Git 检查点缺少树哈希")?;
        restore_git_targets(&root, sha, &targets, backup_id, backup_dir)
    } else {
        restore_fs_targets(
            base,
            &bucket,
            &record.entry.id,
            &root,
            &targets,
            backup_id,
            backup_dir,
        )
    }
}

fn normalize_capture_mode(raw: Option<&str>) -> String {
    match raw.map(str::trim) {
        Some("session_segment") => "session_segment".to_string(),
        // 在终端里按回车发出的：不知道原话，前端按时间对到会话记录里那句
        Some("terminal_typed") => "terminal_typed".into(),
        _ => "native_pre_send".to_string(),
    }
}

fn persist_record_locked(bucket: &Path, record: CheckpointRecord) -> Result<(), String> {
    let mut manifest = load_manifest(bucket)?;
    manifest.records.push(record);
    if manifest.records.len() > MAX_CHECKPOINTS_PER_SESSION {
        let excess = manifest.records.len() - MAX_CHECKPOINTS_PER_SESSION;
        for old in manifest.records.drain(0..excess) {
            if old.entry.kind == "fs" {
                let _ = fs::remove_file(bucket.join(format!("{}.json", old.entry.id)));
            }
        }
    }
    save_manifest(bucket, &manifest)
}

/// 带同步等待预算的快照捕获（R03 核心实现）：
/// - 预算内完成：`snapshot_before_send = true`，正常落盘；
/// - 超出预算：立即在 `CHECKPOINT_LOCK` 下立下作废标志并写入 `snapshot_before_send = false` 审计标记，
///   立即放行用户发送；后台迟到线程在写盘前持锁复查标志，命中作废则清理临时文件并永久丢弃，绝不回写本轮基线。
fn capture_with_budget_using<F>(
    base: &Path,
    session_key: &str,
    turn_index: usize,
    label: &str,
    cwd: &str,
    capture_mode: Option<&str>,
    budget_ms: u64,
    snap_fn: F,
) -> Result<CheckpointEntryDto, String>
where
    F: FnOnce(&Path, &Path, &str, &Path) -> Result<(String, usize, Option<String>), String>
        + Send
        + 'static,
{
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;

    let expanded = crate::sessions::expand_tilde(cwd.trim());
    if expanded.is_empty() {
        return Err("工作目录为空，无法创建检查点".into());
    }
    let root = crate::paths::canonicalize_plain(Path::new(&expanded))
        .map_err(|e| format!("工作目录无效：{e}"))?;
    if !root.is_dir() {
        return Err("工作目录不存在".into());
    }
    let bucket = session_bucket_dir(base, session_key)?;
    let cp_id = format!("cp-{}", uuid::Uuid::new_v4().simple());
    let mode = normalize_capture_mode(capture_mode);
    let session_owned = session_key.trim().to_string();
    let label_clean = sanitize_label(label);
    let cwd_str = root.to_string_lossy().into_owned();

    let timed_out = std::sync::Arc::new(AtomicBool::new(false));
    let timed_out_bg = timed_out.clone();
    let base_bg = base.to_path_buf();
    let bucket_bg = bucket.clone();
    let root_bg = root.clone();
    let cp_id_bg = cp_id.clone();
    let session_bg = session_owned.clone();
    let label_bg = label_clean.clone();
    let cwd_bg = cwd_str.clone();
    let mode_bg = mode.clone();
    let (tx, rx) = mpsc::channel::<Result<CheckpointEntryDto, String>>();

    std::thread::spawn(move || {
        let dirty_before_send = attribution::git_dirty_before_send(&root_bg);
        let res = snap_fn(&base_bg, &bucket_bg, &cp_id_bg, &root_bg);
        let outcome = match res {
            Ok((kind, file_count, tree_sha)) => {
                let guard = CHECKPOINT_LOCK.lock().map_err(|_| "检查点锁异常".to_string());
                match guard {
                    Ok(_guard) => {
                        if timed_out_bg.load(Ordering::Acquire) {
                            if kind == "fs" {
                                let _ = fs::remove_file(bucket_bg.join(format!("{cp_id_bg}.json")));
                            }
                            return;
                        }
                        let entry = CheckpointEntryDto {
                            id: cp_id_bg,
                            session_key: session_bg,
                            turn_index,
                            label: label_bg,
                            cwd: cwd_bg,
                            kind,
                            created_at_ms: now_ms(),
                            file_count,
                            snapshot_before_send: true,
                            capture_mode: mode_bg,
                            discarded_late: false,
                        };
                        let outcome = persist_record_locked(&bucket_bg, CheckpointRecord { entry: entry.clone(), tree_sha, dirty_before_send })
                            .map(|()| entry);
                        let _ = tx.send(outcome);
                        return;
                    }
                    Err(e) => Err(e),
                }
            }
            Err(e) => {
                if timed_out_bg.load(Ordering::Acquire) {
                    return;
                }
                Err(e)
            }
        };
        let _ = tx.send(outcome);
    });

    match rx.recv_timeout(std::time::Duration::from_millis(budget_ms)) {
        Ok(res) => res,
        Err(mpsc::RecvTimeoutError::Timeout) => {
            let _guard = CHECKPOINT_LOCK
                .lock()
                .map_err(|_| "检查点锁异常".to_string())?;
            // 锁内复查：若后台线程刚好在拿锁前 1 微秒已写入完成，直接返回成功结果，避免重复写盘
            if let Ok(res) = rx.try_recv() {
                return res;
            }
            timed_out.store(true, Ordering::Release);
            let marker = CheckpointEntryDto {
                id: cp_id,
                session_key: session_owned,
                turn_index,
                label: label_clean,
                cwd: cwd_str,
                kind: "fs".into(),
                created_at_ms: now_ms(),
                file_count: 0,
                snapshot_before_send: false,
                capture_mode: "timeout_discarded".into(),
                discarded_late: true,
            };
            persist_record_locked(&bucket, CheckpointRecord { entry: marker.clone(), tree_sha: None, dirty_before_send: None })?;
            Ok(marker)
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => Err("检查点快照线程意外中止".into()),
    }
}

fn capture_with_budget_in_base(
    base: &Path,
    session_key: &str,
    turn_index: usize,
    label: &str,
    cwd: &str,
    capture_mode: Option<&str>,
    budget_ms: u64,
) -> Result<CheckpointEntryDto, String> {
    capture_with_budget_using(
        base,
        session_key,
        turn_index,
        label,
        cwd,
        capture_mode,
        budget_ms,
        |b, bucket, cp_id, root| {
            if let Some(git_root) = detect_exact_git_root(root) {
                let (sha, count) = capture_git(&git_root)?;
                Ok(("git".to_string(), count, Some(sha)))
            } else {
                fs::create_dir_all(bucket).map_err(|e| format!("创建会话检查点目录失败：{e}"))?;
                let count = capture_fs(b, bucket, cp_id, root)?;
                Ok(("fs".to_string(), count, None))
            }
        },
    )
}

#[tauri::command]
pub async fn checkpoint_capture(
    session_key: String,
    turn_index: usize,
    label: String,
    cwd: String,
    budget_ms: Option<u64>,
    capture_mode: Option<String>,
) -> Result<CheckpointEntryDto, String> {
    let eff_budget = budget_ms.unwrap_or(DEFAULT_PRE_SEND_BUDGET_MS).clamp(100, 1000);
    tauri::async_runtime::spawn_blocking(move || {
        let base = checkpoints_base_dir()?;
        capture_with_budget_in_base(
            &base,
            &session_key,
            turn_index,
            &label,
            &cwd,
            capture_mode.as_deref(),
            eff_budget,
        )
    })
    .await
    .map_err(|e| format!("检查点任务异常：{e}"))?
}

#[tauri::command]
pub async fn checkpoint_list(session_key: String) -> Result<Vec<CheckpointEntryDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base = checkpoints_base_dir()?;
        list_in_base(&base, &session_key)
    })
    .await
    .map_err(|e| format!("检查点任务异常：{e}"))?
}

#[tauri::command]
pub async fn checkpoint_preview(
    session_key: String,
    checkpoint_id: String,
) -> Result<CheckpointPreviewDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base = checkpoints_base_dir()?;
        preview_in_base(&base, &session_key, &checkpoint_id)
    })
    .await
    .map_err(|e| format!("检查点任务异常：{e}"))?
}

#[tauri::command]
pub async fn checkpoint_restore(
    session_key: String,
    checkpoint_id: String,
    options: Option<CheckpointRestoreOptionsDto>,
) -> Result<CheckpointRestoreResultDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base = checkpoints_base_dir()?;
        let (_, record) = find_record(&base, &session_key, &checkpoint_id)?;
        let active_writer_busy = crate::runs::has_active_writable_run_in(&record.entry.cwd)
            .unwrap_or(false)
            || !crate::host_jobs::active_blocking_run_ids(Some(&record.entry.cwd))
                .unwrap_or_default()
                .is_empty();
        restore_with_options_in_base(
            &base,
            &session_key,
            &checkpoint_id,
            options.as_ref(),
            active_writer_busy,
        )
    })
    .await
    .map_err(|e| format!("检查点任务异常：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "mesa-cp-test-{name}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn git_ok(repo: &Path, args: &[&str]) -> String {
        let out = run_git_cmd(repo, args, None, None).unwrap();
        assert!(
            out.success,
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    #[test]
    fn git_checkpoint_captures_previews_and_restores_without_touching_real_index() {
        let base = temp_dir("git-base");
        let repo = temp_dir("git-repo");

        git_ok(&repo, &["init"]);
        git_ok(&repo, &["config", "user.email", "test@mesa.dev"]);
        git_ok(&repo, &["config", "user.name", "Mesa Test"]);
        fs::write(repo.join(".gitignore"), "ignored.log\n").unwrap();
        fs::write(repo.join("keep.txt"), "initial-keep\n").unwrap();
        fs::write(repo.join("edit.txt"), "v1\n").unwrap();
        fs::write(repo.join("delete_me.txt"), "will-be-deleted\n").unwrap();
        git_ok(&repo, &["add", "-A"]);
        git_ok(&repo, &["commit", "-m", "init"]);

        // 模拟用户自己已经暂存了一份待提交修改（验证检查点绝不破坏真实 .git/index）
        fs::write(repo.join("staged.txt"), "user-staged\n").unwrap();
        git_ok(&repo, &["add", "staged.txt"]);
        let head_before = git_ok(&repo, &["rev-parse", "HEAD"]);
        let cached_before = git_ok(&repo, &["diff", "--cached", "--name-only"]);

        // 拍下检查点（包含未忽略的本地修改 + staged.txt，忽略 ignored.log）
        fs::write(repo.join("ignored.log"), "secret-log\n").unwrap();
        let cp = capture_in_base(
            &base,
            "session:s-git-1",
            0,
            "请修改 edit.txt 并清理旧文件",
            repo.to_str().unwrap(),
        )
        .unwrap();
        assert_eq!(cp.kind, "git");
        assert!(cp.file_count >= 5);

        // 验证尚未修改时 preview 为空
        let clean = preview_in_base(&base, "session:s-git-1", &cp.id).unwrap();
        assert!(clean.files.is_empty(), "刚拍完检查点不应有差异：{:?}", clean.files);

        // 模拟 AI 这一轮做了三种操作：改文件、删文件、建新文件（含嵌套子目录）
        fs::write(repo.join("edit.txt"), "v2-broken\n").unwrap();
        fs::remove_file(repo.join("delete_me.txt")).unwrap();
        fs::create_dir_all(repo.join("sub")).unwrap();
        fs::write(repo.join("sub/new_file.txt"), "generated\n").unwrap();

        let prev = preview_in_base(&base, "session:s-git-1", &cp.id).unwrap();
        assert_eq!(
            prev.files
                .iter()
                .map(|f| (f.path.as_str(), f.action.as_str()))
                .collect::<Vec<_>>(),
            vec![
                ("delete_me.txt", "create"),
                ("edit.txt", "restore"),
                ("sub/new_file.txt", "delete"),
            ]
        );
        assert!(prev.files.iter().all(|f| !f.disk_fingerprint.is_empty()));
        assert!(!prev.preview_token.is_empty());
        assert!(prev.unchanged_count >= 3);

        // 执行回退
        let res = restore_in_base(&base, "session:s-git-1", &cp.id).unwrap();
        assert_eq!(res.restored, 2);
        assert_eq!(res.deleted, 1);

        // 验证文件内容精确还原、新增文件与空子目录已清理、被忽略文件 untouched、真实 Git HEAD & staging 未变
        assert_eq!(fs::read_to_string(repo.join("edit.txt")).unwrap(), "v1\n");
        assert_eq!(
            fs::read_to_string(repo.join("delete_me.txt")).unwrap(),
            "will-be-deleted\n"
        );
        assert!(!repo.join("sub/new_file.txt").exists());
        assert!(!repo.join("sub").exists());
        assert_eq!(
            fs::read_to_string(repo.join("ignored.log")).unwrap(),
            "secret-log\n"
        );
        assert_eq!(git_ok(&repo, &["rev-parse", "HEAD"]), head_before);
        assert_eq!(
            git_ok(&repo, &["diff", "--cached", "--name-only"]),
            cached_before
        );

        let _ = fs::remove_dir_all(&base);
        let _ = fs::remove_dir_all(&repo);
    }

    #[test]
    fn fs_checkpoint_works_for_non_git_research_folder_and_rejects_traversal() {
        let base = temp_dir("fs-base");
        let work = temp_dir("fs-work");

        fs::create_dir_all(work.join("notes")).unwrap();
        fs::write(work.join("notes/intro.md"), "# 初稿\n内容 A\n").unwrap();
        fs::write(work.join("table.csv"), "a,b\n1,2\n").unwrap();

        let cp = capture_in_base(
            &base,
            "session:s-fs-1",
            1,
            "润色引言并整理表格",
            work.to_str().unwrap(),
        )
        .unwrap();
        assert_eq!(cp.kind, "fs");
        assert_eq!(cp.file_count, 2);

        let listed = list_in_base(&base, "session:s-fs-1").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, cp.id);

        // AI 改写、删除并新建子目录草稿
        fs::write(work.join("notes/intro.md"), "# 改坏了\n").unwrap();
        fs::remove_file(work.join("table.csv")).unwrap();
        fs::create_dir_all(work.join("drafts")).unwrap();
        fs::write(work.join("drafts/extra.md"), "临时草稿").unwrap();

        let prev = preview_in_base(&base, "session:s-fs-1", &cp.id).unwrap();
        assert_eq!(
            prev.files
                .iter()
                .map(|f| (f.path.as_str(), f.action.as_str()))
                .collect::<Vec<_>>(),
            vec![
                ("drafts/extra.md", "delete"),
                ("notes/intro.md", "restore"),
                ("table.csv", "create"),
            ]
        );
        assert!(prev.files.iter().all(|f| !f.disk_fingerprint.is_empty()));
        assert!(!prev.preview_token.is_empty());
        assert_eq!(prev.unchanged_count, 0);

        let res = restore_in_base(&base, "session:s-fs-1", &cp.id).unwrap();
        assert_eq!(res.restored, 2);
        assert_eq!(res.deleted, 1);
        assert_eq!(
            fs::read_to_string(work.join("notes/intro.md")).unwrap(),
            "# 初稿\n内容 A\n"
        );
        assert_eq!(
            fs::read_to_string(work.join("table.csv")).unwrap(),
            "a,b\n1,2\n"
        );
        assert!(!work.join("drafts/extra.md").exists());
        assert!(!work.join("drafts").exists());

        // 路径穿越校验
        assert!(normalize_rel_path("../escape.txt").is_err());
        assert!(normalize_rel_path(".git/config").is_err());
        assert!(normalize_rel_path("C:/Windows/win.ini").is_err());
        assert!(normalize_rel_path("d:\\foo.txt").is_err());

        let _ = fs::remove_dir_all(&base);
        let _ = fs::remove_dir_all(&work);
    }

    #[cfg(unix)]
    #[test]
    fn unix_checkpoint_preserves_exec_mode_allows_colon_names_and_handles_symlinks() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let base = temp_dir("unix-base");
        let work = temp_dir("unix-work");

        // macOS 允许文件名含 `:`（如时间戳记录），不该被 Windows 盘符规则误拦
        assert_eq!(normalize_rel_path("notes/meeting 14:30.md").unwrap(), "notes/meeting 14:30.md");

        let script = work.join("run.sh");
        let note = work.join("note 12:30.md");
        fs::write(&script, "#!/bin/sh\necho ok\n").unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(&note, "hello\n").unwrap();
        fs::set_permissions(&note, fs::Permissions::from_mode(0o644)).unwrap();

        let cp = capture_in_base(
            &base,
            "session:s-unix-1",
            0,
            "保留脚本执行位与冒号文件名",
            work.to_str().unwrap(),
        )
        .unwrap();

        // 删除脚本与冒号文件后回退：重建的脚本应保持 0755、普通文件保持 0644（绝不落成 0600）
        fs::remove_file(&script).unwrap();
        fs::remove_file(&note).unwrap();
        let res = restore_in_base(&base, "session:s-unix-1", &cp.id).unwrap();
        assert_eq!(res.restored, 2);
        assert_eq!(fs::metadata(&script).unwrap().permissions().mode() & 0o777, 0o755);
        assert_eq!(fs::metadata(&note).unwrap().permissions().mode() & 0o777, 0o644);

        // 符号链接校验：祖先目录为符号链接必须拒绝，叶节点自身为符号链接（如 Git 新增链接）允许解析以执行删除
        let outside = temp_dir("unix-outside");
        symlink(&outside, work.join("linkdir")).unwrap();
        symlink(outside.join("missing"), work.join("dangling-leaf")).unwrap();
        assert!(safe_target_path(&work, "linkdir/sub.txt").is_err());
        assert!(safe_target_path(&work, "dangling-leaf").is_ok());

        let _ = fs::remove_dir_all(&base);
        let _ = fs::remove_dir_all(&work);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn r03_budget_timeout_returns_immediately_and_permanently_discards_late_snapshot() {
        let base = std::env::temp_dir().join(format!("mesa-r03-base-{}", uuid::Uuid::new_v4().simple()));
        let work = std::env::temp_dir().join(format!("mesa-r03-work-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&base).unwrap();
        fs::create_dir_all(&work).unwrap();
        fs::write(work.join("draft.md"), "v1
").unwrap();

        let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let done_bg = done.clone();
        let entry = capture_with_budget_using(
            &base,
            "session:r03-timeout",
            0,
            "超时快照测试",
            &work.to_string_lossy(),
            Some("native_pre_send"),
            30,
            move |_b, bucket, cp_id, _root| {
                std::thread::sleep(std::time::Duration::from_millis(160));
                fs::create_dir_all(bucket).ok();
                let _ = fs::write(bucket.join(format!("{cp_id}.json")), "{}");
                done_bg.store(true, std::sync::atomic::Ordering::Release);
                Ok(("fs".to_string(), 1, None))
            },
        )
        .unwrap();

        assert!(!entry.snapshot_before_send, "超时必须标 snapshotBeforeSend=false");
        assert!(entry.discarded_late);
        assert_eq!(entry.capture_mode, "timeout_discarded");

        // 等后台迟到线程彻底跑完，验证迟到快照被永久作废、没有回写本轮基线，且临时文件已清理
        for _ in 0..40 {
            if done.load(std::sync::atomic::Ordering::Acquire) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(15));
        }
        std::thread::sleep(std::time::Duration::from_millis(40));

        let list = list_in_base(&base, "session:r03-timeout").unwrap();
        assert_eq!(list.len(), 1, "迟到快照不得追加或覆盖生成第二条基线");
        assert!(!list[0].snapshot_before_send);
        assert!(list[0].discarded_late);
        let bucket = session_bucket_dir(&base, "session:r03-timeout").unwrap();
        assert!(!bucket.join(format!("{}.json", entry.id)).exists(), "迟到的 fs 快照文件必须被清理作废");
        assert!(preview_in_base(&base, "session:r03-timeout", &entry.id).is_err(), "作废标记不得被当成可回退基线");

        let _ = fs::remove_dir_all(&base);
        let _ = fs::remove_dir_all(&work);
    }

    #[test]
    fn pre_send_snapshot_within_budget_and_pty_session_segment_mode() {
        let base = std::env::temp_dir().join(format!("mesa-r03-ok-{}", uuid::Uuid::new_v4().simple()));
        let work = std::env::temp_dir().join(format!("mesa-r03-okw-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&base).unwrap();
        fs::create_dir_all(&work).unwrap();
        fs::write(work.join("draft.md"), "hello
").unwrap();

        let fast = capture_with_budget_in_base(
            &base,
            "session:r03-ok",
            0,
            "预算内完成",
            &work.to_string_lossy(),
            Some("native_pre_send"),
            900,
        )
        .unwrap();
        assert!(fast.snapshot_before_send);
        assert!(!fast.discarded_late);
        assert_eq!(fast.capture_mode, "native_pre_send");

        let pty = capture_with_budget_in_base(
            &base,
            "session:r03-ok",
            1,
            "PTY 整段记录",
            &work.to_string_lossy(),
            Some("session_segment"),
            900,
        )
        .unwrap();
        assert!(pty.snapshot_before_send);
        assert_eq!(pty.capture_mode, "session_segment");

        let _ = fs::remove_dir_all(&base);
        let _ = fs::remove_dir_all(&work);
    }

    #[test]
    fn r03_preview_bound_restore_blocks_external_edits_supports_subset_and_saves_backup() {
        // 1. Git 仓库场景：保留真实 .git/index 暂存区、检测同名同大小改写/外部编辑/新增文件/活动写者，支持选定子集恢复与备份回执
        let base = temp_dir("r03-git-base");
        let repo = temp_dir("r03-git-repo");
        git_ok(&repo, &["init"]);
        git_ok(&repo, &["config", "user.email", "test@mesa.dev"]);
        git_ok(&repo, &["config", "user.name", "Mesa Test"]);
        fs::write(repo.join("keep.txt"), "keep-01\n").unwrap();
        fs::write(repo.join("edit.txt"), "orig-01\n").unwrap();
        git_ok(&repo, &["add", "-A"]);
        git_ok(&repo, &["commit", "-m", "init"]);

        // 用户暂存一份修改（验证过期拦截和正常恢复均绝不破坏 .git/index）
        fs::write(repo.join("staged.txt"), "staged-user\n").unwrap();
        git_ok(&repo, &["add", "staged.txt"]);
        let cached_before = git_ok(&repo, &["diff", "--cached", "--name-only"]);

        let cp = capture_in_base(
            &base,
            "session:r03-git",
            0,
            "修改 edit.txt 并生成新文件",
            repo.to_str().unwrap(),
        )
        .unwrap();

        // 模拟 AI 改写了 edit.txt（8 字节）并新建了 extra.txt
        fs::write(repo.join("edit.txt"), "ai-v001\n").unwrap();
        fs::write(repo.join("extra.txt"), "ai-added\n").unwrap();
        let preview1 = preview_in_base(&base, "session:r03-git", &cp.id).unwrap();
        assert_eq!(preview1.files.len(), 2);

        // (a) 活动写者占用时禁止回退且零改动
        let busy_err = restore_with_options_in_base(
            &base,
            "session:r03-git",
            &cp.id,
            Some(&CheckpointRestoreOptionsDto {
                expected_preview: Some(preview1.clone()),
                selected_paths: None,
            }),
            true,
        )
        .unwrap_err();
        assert!(busy_err.contains("正在运行的可写任务"));
        assert_eq!(fs::read_to_string(repo.join("edit.txt")).unwrap(), "ai-v001\n");

        // (b) 预览后外部编辑器做了同名同字节数改写（"ai-v001\n" -> "ext-002\n"，同为 8 字节）
        fs::write(repo.join("edit.txt"), "ext-002\n").unwrap();
        let stale_same_size = restore_with_options_in_base(
            &base,
            "session:r03-git",
            &cp.id,
            Some(&CheckpointRestoreOptionsDto {
                expected_preview: Some(preview1.clone()),
                selected_paths: None,
            }),
            false,
        )
        .unwrap_err();
        assert!(stale_same_size.contains("edit.txt"), "应指出被外部改写的文件: {stale_same_size}");
        assert_eq!(fs::read_to_string(repo.join("edit.txt")).unwrap(), "ext-002\n");
        assert!(repo.join("extra.txt").exists());
        assert_eq!(git_ok(&repo, &["diff", "--cached", "--name-only"]), cached_before);

        // (c) 重新预览后，外部编辑器在原本未改动的 keep.txt 上保存，或新增了 third.txt
        let preview2 = preview_in_base(&base, "session:r03-git", &cp.id).unwrap();
        fs::write(repo.join("third.txt"), "external-new\n").unwrap();
        let stale_added = restore_with_options_in_base(
            &base,
            "session:r03-git",
            &cp.id,
            Some(&CheckpointRestoreOptionsDto {
                expected_preview: Some(preview2),
                selected_paths: Some(vec!["edit.txt".into()]),
            }),
            false,
        )
        .unwrap_err();
        assert!(stale_added.contains("third.txt"));
        assert_eq!(fs::read_to_string(repo.join("edit.txt")).unwrap(), "ext-002\n");

        // (d) 重新预览最新差异后，仅勾选恢复 edit.txt（保留 extra.txt 与 third.txt 不删），验证备份回执与暂存区不变
        let preview3 = preview_in_base(&base, "session:r03-git", &cp.id).unwrap();
        let res = restore_with_options_in_base(
            &base,
            "session:r03-git",
            &cp.id,
            Some(&CheckpointRestoreOptionsDto {
                expected_preview: Some(preview3),
                selected_paths: Some(vec!["edit.txt".into()]),
            }),
            false,
        )
        .unwrap();
        assert_eq!(res.restored, 1);
        assert_eq!(res.deleted, 0);
        assert_eq!(res.processed_paths, vec!["edit.txt".to_string()]);
        assert!(res.failed_paths.is_empty());
        let backup_dir = PathBuf::from(res.backup_dir.as_ref().expect("应生成备份目录"));
        assert!(backup_dir.join("receipt.json").is_file());
        assert_eq!(
            fs::read_to_string(backup_dir.join("files/edit.txt")).unwrap(),
            "ext-002\n",
            "回退前应将覆盖前的磁盘内容保存在可恢复备份中"
        );
        assert_eq!(fs::read_to_string(repo.join("edit.txt")).unwrap(), "orig-01\n");
        assert!(repo.join("extra.txt").exists(), "未勾选的 extra.txt 不应被删除");
        assert!(repo.join("third.txt").exists(), "未勾选的 third.txt 不应被删除");
        assert_eq!(git_ok(&repo, &["diff", "--cached", "--name-only"]), cached_before);

        // 2. 普通非 Git 目录场景：外部编辑拦截 + 模拟单文件只读写入失败时的部分失败核算
        let fs_base = temp_dir("r03-fs-base");
        let work = temp_dir("r03-fs-work");
        fs::write(work.join("a.md"), "alpha-1\n").unwrap();
        fs::write(work.join("b.md"), "bravo-1\n").unwrap();
        let cp_fs = capture_in_base(
            &fs_base,
            "session:r03-fs",
            0,
            "整理两份笔记",
            work.to_str().unwrap(),
        )
        .unwrap();
        fs::write(work.join("a.md"), "alpha-2\n").unwrap();
        fs::write(work.join("b.md"), "bravo-2\n").unwrap();
        let fs_prev1 = preview_in_base(&fs_base, "session:r03-fs", &cp_fs.id).unwrap();

        // 同名同大小外部保存（"bravo-2\n" -> "bravo-3\n"）必须被拦截
        fs::write(work.join("b.md"), "bravo-3\n").unwrap();
        assert!(
            restore_with_options_in_base(
                &fs_base,
                "session:r03-fs",
                &cp_fs.id,
                Some(&CheckpointRestoreOptionsDto {
                    expected_preview: Some(fs_prev1),
                    selected_paths: None,
                }),
                false,
            )
            .is_err()
        );
        assert_eq!(fs::read_to_string(work.join("a.md")).unwrap(), "alpha-2\n");
        assert_eq!(fs::read_to_string(work.join("b.md")).unwrap(), "bravo-3\n");

        // 重新预览后模拟 b.md 被只读锁定（Windows 与 Unix 上把目标替换成非空目录或只读目标使 atomic_write rename 失败）
        // 先拿最新预览，再在锁外通过把 b.md 设为只读（Windows rename 到只读目标会拒绝访问）验证单文件写入失败回执；
        // 为三平台稳定模拟写入失败，在预览校验后测试 restore_fs_targets 对只读/目录阻碍的精确拆分：
        let fs_prev2 = preview_in_base(&fs_base, "session:r03-fs", &cp_fs.id).unwrap();
        let (b_id, b_dir) = save_pre_restore_backup(
            &fs_base,
            "session:r03-fs",
            &cp_fs.id,
            &work,
            &fs_prev2.files,
        )
        .unwrap();
        // 将 b.md 换成非空目录，使 atomic_write 替换 b.md 在所有平台上稳定失败，而 a.md 正常恢复
        fs::remove_file(work.join("b.md")).unwrap();
        fs::create_dir_all(work.join("b.md/locked_inner")).unwrap();
        fs::write(work.join("b.md/locked_inner/keep"), "x").unwrap();
        let bucket = session_bucket_dir(&fs_base, "session:r03-fs").unwrap();
        let partial = restore_fs_targets(
            &fs_base,
            &bucket,
            &cp_fs.id,
            &work,
            &fs_prev2.files,
            b_id,
            b_dir,
        )
        .unwrap();
        assert_eq!(partial.restored, 1);
        assert_eq!(partial.processed_paths, vec!["a.md".to_string()]);
        assert_eq!(partial.failed_paths.len(), 1);
        assert_eq!(partial.failed_paths[0].path, "b.md");
        assert_eq!(fs::read_to_string(work.join("a.md")).unwrap(), "alpha-1\n");

        let _ = fs::remove_dir_all(&base);
        let _ = fs::remove_dir_all(&repo);
        let _ = fs::remove_dir_all(&fs_base);
        let _ = fs::remove_dir_all(&work);
    }
}
