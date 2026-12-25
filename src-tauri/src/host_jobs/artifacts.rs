//! M4b 跨代次大产物复用（`CheckpointReceipt` + 原生 `clonefile()`/`--reflink=always` + `ArtifactRef`/`attempt_artifact_refs`）、
//! 热修补新代次封存（过 R18）。

use chrono::Utc;
use rusqlite::{params, Connection, Transaction};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use super::authoring::{bytes_to_hex, is_link_or_reparse_point};
use super::spec::{load_attempt_by_id, AttemptSpec, AttemptState};

/// 跨平台物理文件身份（设备/卷号 + inode/文件索引 + 硬链接计数），用于拒绝复用硬链接产物
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OsFileIdentity {
    pub volume_id: u64,
    pub file_index: u64,
    pub nlink: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointArtifactEntry {
    pub rel_path: String,
    pub size_bytes: u64,
    pub sha256: String,
    /// 若求解器必须原地修改该检查点文件，则严格禁止零拷贝只读引用
    #[serde(default)]
    pub requires_inplace_write: bool,
}

/// 跨代复用唯一合法凭证（绝不裸认空 `PASS` 文件）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointReceipt {
    pub attempt_id: String,
    pub run_id: String,
    pub input_digest: String,
    pub script_digest: String,
    pub params_digest: String,
    pub env_digest: String,
    pub upstream_digest: String,
    pub artifacts: Vec<CheckpointArtifactEntry>,
    pub created_at: String,
}

/// 只读引用清单项（记入 `attempt_artifact_refs`，可查谁在用上游产物）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactReuseResult {
    pub ref_id: String,
    pub source_attempt_id: String,
    pub consumer_attempt_id: String,
    pub source_abs_path: String,
    pub consumer_path: String,
    /// `"cow_clone" | "readonly_ref" | "explicit_physical_copy"`
    pub reuse_mode: String,
    pub sha256: String,
    pub size_bytes: u64,
}

/// 建表：`attempt_artifact_refs` 跨代引用关联表
pub(crate) fn ensure_artifacts_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS attempt_artifact_refs (
            id TEXT PRIMARY KEY,
            consumer_attempt_id TEXT NOT NULL,
            source_attempt_id TEXT NOT NULL,
            source_rel_path TEXT NOT NULL,
            source_abs_path TEXT NOT NULL,
            source_sha256 TEXT NOT NULL,
            reuse_mode TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_aar_source ON attempt_artifact_refs(source_attempt_id, source_abs_path);
        CREATE INDEX IF NOT EXISTS idx_aar_consumer ON attempt_artifact_refs(consumer_attempt_id);",
    )
    .map_err(|e| format!("初始化产物引用表失败: {e}"))
}

pub(crate) fn open_artifacts_db() -> Result<Connection, String> {
    let conn = super::spec::open_db()?;
    crate::storage::ensure_db_schema_once(&conn, "host_jobs_artifacts_v1", ensure_artifacts_schema)?;
    Ok(conn)
}

/// 查询文件原生身份与硬链接计数（Unix `MetadataExt`；Windows 极简 `extern "system"` 调 `GetFileInformationByHandle`，零新依赖）
pub(crate) fn query_os_file_identity(path: &Path) -> Result<OsFileIdentity, String> {
    let sm = fs::symlink_metadata(path).map_err(|e| format!("读取文件元信息失败: {e}"))?;
    if is_link_or_reparse_point(&sm) {
        return Err("拒绝符号链接文件".into());
    }
    if !sm.file_type().is_file() {
        return Err("目标不是普通文件".into());
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(OsFileIdentity {
            volume_id: sm.dev(),
            file_index: sm.ino(),
            nlink: sm.nlink(),
        })
    }

    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        #[repr(C)]
        struct FileTimeRaw {
            low: u32,
            high: u32,
        }
        #[repr(C)]
        struct ByHandleFileInfo {
            file_attributes: u32,
            creation_time: FileTimeRaw,
            last_access_time: FileTimeRaw,
            last_write_time: FileTimeRaw,
            volume_serial_number: u32,
            file_size_high: u32,
            file_size_low: u32,
            number_of_links: u32,
            file_index_high: u32,
            file_index_low: u32,
        }
        extern "system" {
            fn GetFileInformationByHandle(
                h_file: *mut std::ffi::c_void,
                lp_info: *mut ByHandleFileInfo,
            ) -> i32;
        }
        let file = File::open(path).map_err(|e| format!("打开文件核验身份失败: {e}"))?;
        let mut info: ByHandleFileInfo = unsafe { std::mem::zeroed() };
        let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) };
        if ok == 0 {
            return Err(format!("读取 Windows 文件身份失败: {}", std::io::Error::last_os_error()));
        }
        let file_index = ((info.file_index_high as u64) << 32) | (info.file_index_low as u64);
        Ok(OsFileIdentity {
            volume_id: info.volume_serial_number as u64,
            file_index,
            nlink: info.number_of_links as u64,
        })
    }

    #[cfg(not(any(unix, windows)))]
    {
        Ok(OsFileIdentity {
            volume_id: 0,
            file_index: sm.len(),
            nlink: 1,
        })
    }
}

pub(crate) fn compute_file_sha256(path: &Path) -> Result<(u64, String), String> {
    let mut f = File::open(path).map_err(|e| format!("打开文件算哈希失败: {e}"))?;
    let mut h = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = f.read(&mut buf).map_err(|e| format!("读取文件失败: {e}"))?;
        if n == 0 {
            break;
        }
        total += n as u64;
        h.update(&buf[..n]);
    }
    Ok((total, bytes_to_hex(&h.finalize())))
}

/// 严格校验上游 `checkpoint_receipt.json`（绝不裸认空 `PASS` 文件），核对声明摘要与真实磁盘哈希。
pub(crate) fn validate_checkpoint_for_reuse(
    source_attempt_dir: &Path,
    expected_attempt_id: &str,
    rel_artifact: &str,
) -> Result<(CheckpointReceipt, CheckpointArtifactEntry, PathBuf), String> {
    let receipt_path = source_attempt_dir.join("checkpoint_receipt.json");
    if !receipt_path.is_file() {
        return Err("缺少有效 checkpoint_receipt.json（绝不凭裸 PASS 文件复用上游大产物）".into());
    }
    let raw = fs::read_to_string(&receipt_path)
        .map_err(|e| format!("读取 checkpoint_receipt.json 失败: {e}"))?;
    let receipt: CheckpointReceipt = serde_json::from_str(&raw)
        .map_err(|e| format!("解析 checkpoint_receipt.json 失败: {e}"))?;
    if receipt.attempt_id != expected_attempt_id {
        return Err("checkpoint_receipt.json 的 attempt_id 与来源代次不匹配".into());
    }
    if receipt.input_digest.trim().is_empty()
        || receipt.script_digest.trim().is_empty()
        || receipt.params_digest.trim().is_empty()
    {
        return Err("checkpoint_receipt.json 缺少输入/脚本/参数摘要绑定，拒绝复用".into());
    }
    let clean_rel = rel_artifact.trim().replace('\\', "/");
    let entry = receipt
        .artifacts
        .iter()
        .find(|a| a.rel_path.replace('\\', "/") == clean_rel)
        .cloned()
        .ok_or_else(|| format!("checkpoint_receipt.json 未登记产物：{clean_rel}"))?;

    let src_path = safe_join_inside_attempt(source_attempt_dir, &clean_rel)?;
    let ident = query_os_file_identity(&src_path)?;
    if ident.nlink > 1 {
        return Err(format!(
            "拒绝复用硬链接文件（nlink={}）：{clean_rel}",
            ident.nlink
        ));
    }
    let (actual_len, actual_sha) = compute_file_sha256(&src_path)?;
    if actual_len != entry.size_bytes || actual_sha != entry.sha256 {
        return Err(format!(
            "上游产物哈希或字节数与 checkpoint_receipt.json 不一致，拒绝复用：{clean_rel}"
        ));
    }
    Ok((receipt, entry, src_path))
}

/// 原生零拷贝克隆（macOS 经极简 `extern "C"` 调 `clonefile()` 失败即返、绝不静默拷贝；Linux 用 `cp --reflink=always`）。
/// 克隆成功后**仅恢复克隆副本的写权限**，绝不动源件权限！
pub(crate) fn try_native_cow_clone(src: &Path, dst: &Path) -> Result<bool, String> {
    if dst.exists() {
        return Err(format!("目标路径已存在，禁止覆盖：{}", dst.display()));
    }
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目标目录失败: {e}"))?;
    }

    #[cfg(target_os = "macos")]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        extern "C" {
            fn clonefile(src: *const std::ffi::c_char, dst: *const std::ffi::c_char, flags: u32) -> i32;
        }
        let c_src = CString::new(src.as_os_str().as_bytes()).map_err(|_| "源路径含空字节")?;
        let c_dst = CString::new(dst.as_os_str().as_bytes()).map_err(|_| "目标路径含空字节")?;
        let rc = unsafe { clonefile(c_src.as_ptr(), c_dst.as_ptr(), 0) };
        if rc == 0 {
            restore_write_bit_only_on_copy(dst);
            return Ok(true);
        }
        // clonefile 失败绝不静默拷贝，返回 Ok(false) 交上层诚实决策
        return Ok(false);
    }

    #[cfg(target_os = "linux")]
    {
        let status = crate::process::background_command("cp")
            .args(["--reflink=always", "--"])
            .arg(src)
            .arg(dst)
            .status();
        if matches!(status, Ok(st) if st.success()) {
            restore_write_bit_only_on_copy(dst);
            return Ok(true);
        }
        let _ = fs::remove_file(dst);
        return Ok(false);
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = src;
        Ok(false)
    }
}

fn restore_write_bit_only_on_copy(copy_path: &Path) {
    if let Ok(meta) = fs::metadata(copy_path) {
        let mut perms = meta.permissions();
        perms.set_readonly(false);
        let _ = fs::set_permissions(copy_path, perms);
    }
}

/// 跨代次大产物复用（过 R18）：
/// 1. 强校验 `CheckpointReceipt`（禁裸 `PASS`）+ 禁符号链接与硬链接（`nlink > 1`）；
/// 2. `requires_inplace_write == true` 时绝不放行只读引用；先试原生 CoW，不支持则必须有足够 `user_approved_copy_budget_bytes` 才物理拷贝；
/// 3. 常规只读检查点优先原生 CoW（若 `prefer_cow`），否则登记只读 `ArtifactRef` 并写入 `attempt_artifact_refs` 关联表。
#[allow(clippy::too_many_arguments)]
pub(crate) fn reuse_artifact_across_attempts(
    conn: &Connection,
    source_attempt_id: &str,
    source_attempt_dir: &Path,
    consumer_attempt_id: &str,
    consumer_attempt_dir: &Path,
    rel_artifact: &str,
    prefer_cow: bool,
    user_approved_copy_budget_bytes: Option<u64>,
) -> Result<ArtifactReuseResult, String> {
    let (_receipt, entry, src_path) =
        validate_checkpoint_for_reuse(source_attempt_dir, source_attempt_id, rel_artifact)?;
    let dst_path = safe_join_inside_attempt(consumer_attempt_dir, &entry.rel_path)?;
    let src_abs = crate::paths::path_key_folded(&src_path.to_string_lossy());

    let (reuse_mode, consumer_path_str) = if entry.requires_inplace_write {
        // 原地可写检查点严禁只读引用
        if try_native_cow_clone(&src_path, &dst_path)? {
            ("cow_clone".to_string(), dst_path.to_string_lossy().into_owned())
        } else {
            let budget = user_approved_copy_budget_bytes.unwrap_or(0);
            if budget < entry.size_bytes {
                return Err(format!(
                    "检查点「{}」要求求解器原地可写且当前卷不支持零拷贝克隆（需复制 {} 字节，已批准预算 {} 字节），拒绝零拷贝引用与静默物理复制",
                    entry.rel_path, entry.size_bytes, budget
                ));
            }
            if let Some(p) = dst_path.parent() {
                fs::create_dir_all(p).map_err(|e| e.to_string())?;
            }
            fs::copy(&src_path, &dst_path).map_err(|e| format!("物理复制检查点失败: {e}"))?;
            restore_write_bit_only_on_copy(&dst_path);
            ("explicit_physical_copy".to_string(), dst_path.to_string_lossy().into_owned())
        }
    } else if prefer_cow && try_native_cow_clone(&src_path, &dst_path)? {
        ("cow_clone".to_string(), dst_path.to_string_lossy().into_owned())
    } else {
        // 只读引用直指不可变上游代次（不建硬链、不建软链、不静默复制）
        ("readonly_ref".to_string(), src_path.to_string_lossy().into_owned())
    };

    let ref_id = format!("aref-{}", uuid::Uuid::new_v4().simple());
    if reuse_mode == "readonly_ref" {
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO attempt_artifact_refs
                (id, consumer_attempt_id, source_attempt_id, source_rel_path, source_abs_path, source_sha256, reuse_mode, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                ref_id,
                consumer_attempt_id,
                source_attempt_id,
                entry.rel_path,
                src_abs,
                entry.sha256,
                reuse_mode,
                now,
            ],
        )
        .map_err(|e| format!("写入 attempt_artifact_refs 失败: {e}"))?;
    }

    Ok(ArtifactReuseResult {
        ref_id,
        source_attempt_id: source_attempt_id.to_string(),
        consumer_attempt_id: consumer_attempt_id.to_string(),
        source_abs_path: src_path.to_string_lossy().into_owned(),
        consumer_path: consumer_path_str,
        reuse_mode,
        sha256: entry.sha256,
        size_bytes: entry.size_bytes,
    })
}

/// 在新代次的写事务中封存已结束的同一作业代次。
pub(crate) fn hot_patch_archive(
    tx: &Transaction<'_>,
    old_attempt_id: &str,
    next: &AttemptSpec,
) -> Result<(), String> {
    let old = load_attempt_by_id(tx, old_attempt_id)?.ok_or("找不到热修补来源代次")?;
    if old.run_id != next.run_id || old.seq + 1 != next.seq
        || !crate::paths::same_path(&old.project_root, &next.project_root)
    {
        return Err("热修补来源须是当前项目同一作业的上一代次".into());
    }
    if !old.state.is_terminal() || old.state.freezes_destructive_actions() {
        return Err("热修补来源仍在运行或已冻结，请先核对并结束原代次".into());
    }
    tx.execute(
        "UPDATE run_execution_attempts SET state=?2, reason=?3, updated_at=?4 WHERE attempt_id=?1",
        params![old_attempt_id, AttemptState::Archived.as_str(), "热修补升级到新不可变执行代次", Utc::now().to_rfc3339()],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

/// 不可改写的关键收据/元数据文件名
pub(super) fn is_immutable_receipt_or_meta(rel: &str) -> bool {
    let lower = rel.trim().replace('\\', "/").to_ascii_lowercase();
    let lower = lower
        .split('/')
        .filter(|s| !matches!(*s, "" | "."))
        .collect::<Vec<_>>()
        .join("/");
    lower == "frozen-scripts" || lower.starts_with("frozen-scripts/")
        || matches!(
            lower.as_str(),
            "spec.json"
                | "identity.json"
                | "exit.json"
                | "probe.jsonl"
                | "checkpoint_receipt.json"
                | "cleanup_receipt.json"
                | "retained_manifest.json"
        )
}

fn safe_join_inside_attempt(attempt_dir: &Path, rel: &str) -> Result<PathBuf, String> {
    let clean = rel.trim().replace('\\', "/");
    if clean.is_empty() || clean.starts_with('/') || clean.contains(':') {
        return Err("产物路径必须为非空相对路径".into());
    }
    let root_meta = fs::symlink_metadata(attempt_dir).map_err(|e| e.to_string())?;
    if !root_meta.is_dir() || is_link_or_reparse_point(&root_meta) {
        return Err("代次目录必须为普通目录".into());
    }
    let root_canon = fs::canonicalize(attempt_dir)
        .map_err(|e| format!("无法规范化代次目录: {e}"))?;
    let rel_p = Path::new(&clean);
    let mut cur = root_canon.clone();
    for comp in rel_p.components() {
        match comp {
            Component::Normal(seg) => {
                #[cfg(windows)]
                crate::paths::validate_fs_name(&seg.to_string_lossy())?;
                cur.push(seg);
                match fs::symlink_metadata(&cur) {
                    Ok(m) if is_link_or_reparse_point(&m) => {
                        return Err("路径包含符号链接，已拒绝".into());
                    }
                    Ok(_) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Err(e.to_string()),
                }
            }
            Component::CurDir => {}
            _ => return Err("路径包含非法越界段".into()),
        }
    }
    if !crate::paths::path_within(&cur.to_string_lossy(), &root_canon.to_string_lossy()) {
        return Err("路径越出代次目录边界".into());
    }
    Ok(cur)
}

pub(crate) fn discard_unreserved_attempt(dir: &Path) {
    #[cfg(windows)]
    for rel in collect_relative_files(dir) {
        restore_write_bit_only_on_copy(&dir.join(rel));
    }
    let _ = fs::remove_dir_all(dir);
}

#[cfg(windows)]
fn collect_relative_files(attempt_dir: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let mut stack = vec![attempt_dir.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else {
            continue;
        };
        for ent in rd.flatten() {
            let p = ent.path();
            let Ok(m) = fs::symlink_metadata(&p) else {
                continue;
            };
            if is_link_or_reparse_point(&m) {
                continue;
            }
            if m.is_dir() {
                stack.push(p);
            } else if m.is_file() {
                if let Ok(rel) = p.strip_prefix(attempt_dir) {
                    out.push(rel.to_string_lossy().replace('\\', "/"));
                }
            }
        }
    }
    out.sort();
    out
}
