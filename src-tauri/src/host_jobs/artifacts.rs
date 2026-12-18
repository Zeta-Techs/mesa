//! M4b 跨代次大产物复用（`CheckpointReceipt` + 原生 `clonefile()`/`--reflink=always` + `ArtifactRef`/`attempt_artifact_refs`）、
//! 热修补新代次与正向登记 `ManagedScratch` 人工精确清理（零预先移动、永不覆盖原收据，过 R18）。

use chrono::Utc;
use rusqlite::{params, Connection, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use super::authoring::{bytes_to_hex, is_link_or_reparse_point};
use super::identity::write_json_atomic;
use super::spec::{load_attempt_by_id, AttemptSpec, AttemptState};

/// 跨平台物理文件身份（设备/卷号 + inode/文件索引 + 硬链接计数），用于防硬链与删除前防替换核验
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

/// 只读引用清单项（挂入 `attempt_artifact_refs` 事务关联表，防清理误删上游）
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

/// 人工精确清理计划中的单条候选（仅来自正向登记的 `ManagedScratch`，零预先移动）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupPlanItem {
    pub rel_path: String,
    pub abs_path: String,
    pub category: String,
    pub size_bytes: u64,
    pub mtime_nanos: String,
    pub file_identity: OsFileIdentity,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupProtectedItem {
    pub rel_path: String,
    pub abs_path: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupPlan {
    pub attempt_id: String,
    pub attempt_dir: String,
    pub plan_digest: String,
    pub total_reclaim_bytes: u64,
    pub candidates: Vec<CleanupPlanItem>,
    pub protected: Vec<CleanupProtectedItem>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupReceipt {
    pub attempt_id: String,
    pub plan_digest: String,
    pub executed_at: String,
    pub deleted_files: Vec<String>,
    pub skipped_files: Vec<CleanupProtectedItem>,
    pub reclaimed_bytes: u64,
    /// 永不覆盖原核验收据，仅在独立清理收据中加注
    pub original_receipt_annotation: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetainedManifest {
    pub attempt_id: String,
    pub recorded_at: String,
    pub retained_files: Vec<String>,
}

/// 建表：`attempt_artifact_refs` 跨代引用关联表 + `managed_scratch_registry` 正向登记表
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
        CREATE INDEX IF NOT EXISTS idx_aar_consumer ON attempt_artifact_refs(consumer_attempt_id);
        CREATE TABLE IF NOT EXISTS managed_scratch_registry (
            id TEXT PRIMARY KEY,
            attempt_id TEXT NOT NULL,
            rel_path TEXT NOT NULL,
            abs_path TEXT NOT NULL,
            category TEXT NOT NULL,
            registered_at TEXT NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_msr_unique ON managed_scratch_registry(attempt_id, abs_path);",
    )
    .map_err(|e| format!("初始化 M4b 产物引用与暂存登记表失败: {e}"))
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
/// 3. 常规只读检查点优先原生 CoW（若 `prefer_cow`），否则登记只读 `ArtifactRef` 并写入 `attempt_artifact_refs` 事务关联表防上游被清理误删。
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

/// 永久免疫清理的关键收据/元数据文件名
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

/// 正向登记 `ManagedScratch`（只有运行目录内明确登记的非符号链接、非硬链接普通暂存文件才可进入未来清理候选）
pub(crate) fn register_managed_scratch(
    conn: &Connection,
    attempt_id: &str,
    attempt_dir: &Path,
    rel_path: &str,
    category: &str,
) -> Result<(), String> {
    let clean = rel_path.trim().replace('\\', "/");
    if is_immutable_receipt_or_meta(&clean) {
        return Err(format!("核心收据与冻结脚本永久免疫，不可登记为暂存：{clean}"));
    }
    let abs = safe_join_inside_attempt(attempt_dir, &clean)?;
    let ident = query_os_file_identity(&abs)?;
    if ident.nlink > 1 {
        return Err(format!("硬链接文件（nlink={}）不可登记为可删暂存：{clean}", ident.nlink));
    }
    let abs_key = crate::paths::path_key_folded(&abs.to_string_lossy());
    let now = Utc::now().to_rfc3339();
    conn.execute(
        "INSERT OR IGNORE INTO managed_scratch_registry
            (id, attempt_id, rel_path, abs_path, category, registered_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            format!("msr-{}", uuid::Uuid::new_v4().simple()),
            attempt_id,
            clean,
            abs_key,
            category.trim(),
            now,
        ],
    )
    .map_err(|e| format!("登记 ManagedScratch 失败: {e}"))?;
    Ok(())
}

pub(crate) fn register_declared_scratch(
    conn: &Connection,
    attempt_id: &str,
    dir: &Path,
    globs: &[String],
) -> Result<(), String> {
    if globs.is_empty() {
        return Ok(());
    }
    let patterns: Vec<_> = globs.iter().map(|g| g.trim().replace('\\', "/")).collect();
    for rel in collect_retained_relative_files(dir) {
        if !is_immutable_receipt_or_meta(&rel)
            && patterns.iter().any(|pattern| matches_scratch_glob(&rel, pattern))
            && safe_join_inside_attempt(dir, &rel).ok()
                .and_then(|p| query_os_file_identity(&p).ok()).is_some_and(|id| id.nlink == 1)
        {
            register_managed_scratch(conn, attempt_id, dir, &rel, "scratch")?;
        }
    }
    Ok(())
}

fn matches_scratch_glob(path: &str, pattern: &str) -> bool {
    let path = crate::paths::path_key(path);
    let pattern = crate::paths::path_key(pattern.trim_start_matches("./"));
    let parts: Vec<_> = pattern.split('/').collect();
    let mut matched = vec![false; parts.len() + 1];
    matched[0] = true;
    for segment in path.split('/') {
        for (i, pat) in parts.iter().enumerate() {
            if *pat == "**" && matched[i] {
                matched[i + 1] = true;
            }
        }
        for (i, pat) in parts.iter().enumerate().rev() {
            matched[i + 1] = if *pat == "**" { matched[i] || matched[i + 1] }
                else { matched[i] && super::probe::wildcard_match_name(segment, pat) };
        }
        matched[0] = false;
    }
    for (i, pat) in parts.iter().enumerate() {
        if *pat == "**" && matched[i] {
            matched[i + 1] = true;
        }
    }
    matched[parts.len()]
}

/// 生成人工确认清理计划 `CleanupPlan`（零预先移动、零文件修改；自动排除所有被 `attempt_artifact_refs` 引用的上游文件）
pub(crate) fn build_cleanup_plan(
    conn: &Connection,
    attempt_id: &str,
    attempt_dir: &Path,
) -> Result<CleanupPlan, String> {
    let mut stmt = conn
        .prepare(
            "SELECT rel_path, abs_path, category FROM managed_scratch_registry
             WHERE attempt_id = ?1 ORDER BY rel_path ASC",
        )
        .map_err(|e| e.to_string())?;
    let rows: Vec<(String, String, String)> = stmt
        .query_map(params![attempt_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .map_err(|e| e.to_string())?
        .collect::<Result<_, _>>()
        .map_err(|e| e.to_string())?;

    let mut candidates = Vec::new();
    let mut protected = Vec::new();
    let mut total_bytes = 0u64;

    for (rel_path, stored_abs, category) in rows {
        if is_immutable_receipt_or_meta(&rel_path) {
            protected.push(CleanupProtectedItem {
                rel_path: rel_path.clone(),
                abs_path: attempt_dir.join(&rel_path).to_string_lossy().into_owned(),
                reason: "核心收据或冻结脚本永久免疫".into(),
            });
            continue;
        }
        let abs = match safe_join_inside_attempt(attempt_dir, &rel_path) {
            Ok(p) => p,
            Err(e) => {
                protected.push(CleanupProtectedItem {
                    rel_path,
                    abs_path: String::new(),
                    reason: e,
                });
                continue;
            }
        };
        if !abs.exists() {
            continue;
        }
        let abs_key = crate::paths::path_key_folded(&abs.to_string_lossy());
        if abs_key != crate::paths::path_key_folded(&stored_abs) {
            protected.push(CleanupProtectedItem {
                rel_path,
                abs_path: abs.to_string_lossy().into_owned(),
                reason: "当前路径与暂存登记不一致".into(),
            });
            continue;
        }
        if let Some(consumer) = find_referencing_consumer(conn, attempt_id, &abs_key)? {
            protected.push(CleanupProtectedItem {
                rel_path,
                abs_path: abs.to_string_lossy().into_owned(),
                reason: format!("正被下游代次 {consumer} 的 attempt_artifact_refs 引用，禁止清理"),
            });
            continue;
        }
        let ident = match query_os_file_identity(&abs) {
            Ok(id) => id,
            Err(e) => {
                protected.push(CleanupProtectedItem {
                    rel_path,
                    abs_path: abs.to_string_lossy().into_owned(),
                    reason: e,
                });
                continue;
            }
        };
        if ident.nlink > 1 {
            protected.push(CleanupProtectedItem {
                rel_path,
                abs_path: abs.to_string_lossy().into_owned(),
                reason: format!("硬链接文件（nlink={}）永久免疫清理", ident.nlink),
            });
            continue;
        }
        let meta = fs::symlink_metadata(&abs).map_err(|e| e.to_string())?;
        let mtime_nanos = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_nanos().to_string())
            .unwrap_or_else(|| "0".into());
        total_bytes = total_bytes.saturating_add(meta.len());
        candidates.push(CleanupPlanItem {
            rel_path,
            abs_path: abs.to_string_lossy().into_owned(),
            category,
            size_bytes: meta.len(),
            mtime_nanos,
            file_identity: ident,
        });
    }

    let attempt_dir = attempt_dir.to_string_lossy().into_owned();
    let plan_digest = compute_plan_digest(attempt_id, &attempt_dir, &candidates);
    Ok(CleanupPlan {
        attempt_id: attempt_id.to_string(),
        attempt_dir,
        plan_digest,
        total_reclaim_bytes: total_bytes,
        candidates,
        protected,
        created_at: Utc::now().to_rfc3339(),
    })
}

/// 用户批准后执行精确清理：逐项重核 `attempt_artifact_refs`、大小、mtime 与 OS inode 身份后直接删除（不进回收站），
/// 落盘独立 `cleanup_receipt.json` 与 `retained_manifest.json`，永不覆盖原始核验收据。
pub(crate) fn execute_cleanup_plan(
    conn: &Connection,
    trusted_attempt_dir: &str,
    plan: &CleanupPlan,
    confirmed_digest: &str,
) -> Result<(CleanupReceipt, RetainedManifest), String> {
    if !crate::paths::same_path(&plan.attempt_dir, trusted_attempt_dir) {
        return Err("清理计划目录与登记的代次目录不一致".into());
    }
    let expected = compute_plan_digest(&plan.attempt_id, trusted_attempt_dir, &plan.candidates);
    if confirmed_digest.trim() != expected || plan.plan_digest != expected {
        return Err("清理计划摘要（plan_digest）校验不通过，拒绝执行删除".into());
    }
    let attempt_dir = Path::new(trusted_attempt_dir);
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)
        .map_err(|e| format!("无法锁定暂存登记和产物引用: {e}"))?;
    let mut stmt = tx.prepare("SELECT abs_path FROM managed_scratch_registry WHERE attempt_id=?1")
        .map_err(|e| e.to_string())?;
    let registered_paths: HashSet<_> = stmt.query_map([&plan.attempt_id], |row| {
        let path: String = row.get(0)?;
        Ok(crate::paths::path_key_folded(&path))
    }).map_err(|e| e.to_string())?.collect::<Result<_, _>>().map_err(|e| e.to_string())?;
    drop(stmt);
    for item in &plan.candidates {
        if is_immutable_receipt_or_meta(&item.rel_path) {
            continue;
        }
        let Ok(abs) = safe_join_inside_attempt(attempt_dir, &item.rel_path) else {
            continue;
        };
        if !registered_paths.contains(&crate::paths::path_key_folded(&abs.to_string_lossy())) {
            return Err(format!("清理候选未登记为暂存：{}", item.rel_path));
        }
    }
    let receipt_path = safe_join_inside_attempt(attempt_dir, "cleanup_receipt.json")?;
    let manifest_path = safe_join_inside_attempt(attempt_dir, "retained_manifest.json")?;
    let mut deleted_files = Vec::new();
    let mut skipped_files = plan.protected.clone();
    let mut reclaimed_bytes = 0u64;

    for item in &plan.candidates {
        if is_immutable_receipt_or_meta(&item.rel_path) {
            skipped_files.push(CleanupProtectedItem {
                rel_path: item.rel_path.clone(),
                abs_path: item.abs_path.clone(),
                reason: "核心收据永久免疫".into(),
            });
            continue;
        }
        let abs = match safe_join_inside_attempt(attempt_dir, &item.rel_path) {
            Ok(p) => p,
            Err(e) => {
                skipped_files.push(CleanupProtectedItem {
                    rel_path: item.rel_path.clone(),
                    abs_path: item.abs_path.clone(),
                    reason: e,
                });
                continue;
            }
        };
        let abs_key = crate::paths::path_key_folded(&abs.to_string_lossy());
        if !registered_paths.contains(&abs_key) {
            skipped_files.push(CleanupProtectedItem {
                rel_path: item.rel_path.clone(),
                abs_path: item.abs_path.clone(),
                reason: "删除前复核发现登记路径发生变化".into(),
            });
            continue;
        }
        // 删前二次事务查询引用表（挡住批准后到删除前并发新增的 Attempt 18 引用！）
        if let Some(consumer) = find_referencing_consumer(&tx, &plan.attempt_id, &abs_key)? {
            skipped_files.push(CleanupProtectedItem {
                rel_path: item.rel_path.clone(),
                abs_path: item.abs_path.clone(),
                reason: format!("删除前复核发现已被下游代次 {consumer} 引用，已中止删除该文件"),
            });
            continue;
        }
        // 删前重核符号链接、硬链计数、大小、mtime 与 OS inode（防批准后文件被替换！）
        let cur_ident = match query_os_file_identity(&abs) {
            Ok(id) => id,
            Err(e) => {
                skipped_files.push(CleanupProtectedItem {
                    rel_path: item.rel_path.clone(),
                    abs_path: item.abs_path.clone(),
                    reason: format!("删前复核失败：{e}"),
                });
                continue;
            }
        };
        let cur_meta = match fs::symlink_metadata(&abs) {
            Ok(m) => m,
            Err(e) => {
                skipped_files.push(CleanupProtectedItem {
                    rel_path: item.rel_path.clone(),
                    abs_path: item.abs_path.clone(),
                    reason: format!("删前读取元信息失败：{e}"),
                });
                continue;
            }
        };
        let cur_mtime = cur_meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_nanos().to_string())
            .unwrap_or_else(|| "0".into());
        if cur_ident.nlink > 1
            || cur_ident != item.file_identity
            || cur_meta.len() != item.size_bytes
            || cur_mtime != item.mtime_nanos
        {
            skipped_files.push(CleanupProtectedItem {
                rel_path: item.rel_path.clone(),
                abs_path: item.abs_path.clone(),
                reason: "批准后文件发生变更、替换或出现硬链接，已跳过删除以保安全".into(),
            });
            continue;
        }

        // 只在所有核验全部通过后对该精确暂存文件清只读位并直接删除（不进回收站）
        let mut perms = cur_meta.permissions();
        if perms.readonly() {
            perms.set_readonly(false);
            let _ = fs::set_permissions(&abs, perms);
        }
        fs::remove_file(&abs).map_err(|e| format!("精确删除暂存失败（{}）: {e}", item.rel_path))?;
        deleted_files.push(item.rel_path.clone());
        reclaimed_bytes = reclaimed_bytes.saturating_add(item.size_bytes);
    }
    tx.commit().map_err(|e| e.to_string())?;

    let now = Utc::now().to_rfc3339();
    let receipt = CleanupReceipt {
        attempt_id: plan.attempt_id.clone(),
        plan_digest: expected,
        executed_at: now.clone(),
        deleted_files,
        skipped_files,
        reclaimed_bytes,
        original_receipt_annotation: "原件已清理，复核不可再现（原 checkpoint_receipt.json 未被覆盖）".into(),
    };
    let retained_files = collect_retained_relative_files(attempt_dir);
    let retained = RetainedManifest {
        attempt_id: plan.attempt_id.clone(),
        recorded_at: now,
        retained_files,
    };

    // 写入独立清理收据与保留清单，绝不覆写 checkpoint_receipt.json
    write_json_atomic(&receipt_path, &receipt)?;
    write_json_atomic(&manifest_path, &retained)?;
    Ok((receipt, retained))
}

fn find_referencing_consumer(
    conn: &Connection,
    source_attempt_id: &str,
    abs_key: &str,
) -> Result<Option<String>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT consumer_attempt_id, source_abs_path FROM attempt_artifact_refs
             WHERE source_attempt_id = ?1 AND reuse_mode IN ('readonly_ref','hardlink')",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map(params![source_attempt_id], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
    }).map_err(|e| e.to_string())?;
    for row in rows {
        let (consumer, source) = row.map_err(|e| e.to_string())?;
        if crate::paths::path_key_folded(&source) == abs_key {
            return Ok(Some(consumer));
        }
    }
    Ok(None)
}

fn compute_plan_digest(attempt_id: &str, attempt_dir: &str, items: &[CleanupPlanItem]) -> String {
    let mut h = Sha256::new();
    h.update(b"mesa-cleanup-plan-v2\0");
    h.update(attempt_id.as_bytes());
    h.update([0]);
    h.update(crate::paths::path_key_folded(attempt_dir).as_bytes());
    h.update([0]);
    for it in items {
        h.update(it.rel_path.as_bytes());
        h.update([0]);
        h.update(it.size_bytes.to_le_bytes());
        h.update(it.mtime_nanos.as_bytes());
        h.update([0]);
        h.update(it.file_identity.volume_id.to_le_bytes());
        h.update(it.file_identity.file_index.to_le_bytes());
        h.update(it.file_identity.nlink.to_le_bytes());
    }
    bytes_to_hex(&h.finalize())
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
    for rel in collect_retained_relative_files(dir) {
        restore_write_bit_only_on_copy(&dir.join(rel));
    }
    let _ = fs::remove_dir_all(dir);
}

fn collect_retained_relative_files(attempt_dir: &Path) -> Vec<String> {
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
