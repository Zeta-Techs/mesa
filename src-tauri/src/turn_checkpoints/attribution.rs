//! 签字台只采用与候选工作目录匹配的发送前快照。
use super::{
    checkpoints_base_dir, detect_exact_git_root, load_manifest, session_bucket_dir, CheckpointRecord,
    CHECKPOINT_LOCK,
};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub(super) fn git_dirty_before_send(cwd: &Path) -> Option<bool> {
    let root = detect_exact_git_root(cwd)?;
    crate::workspaces::run_git_porcelain(
        &root,
        &["status", "--porcelain"],
        Duration::from_secs(2),
    )
    .ok()
    .map(|status| !status.is_empty())
}

pub(super) fn find_record(
    base: &Path,
    session_key: &str,
    checkpoint_id: &str,
) -> Result<(PathBuf, CheckpointRecord), String> {
    let bucket = session_bucket_dir(base, session_key)?;
    let _guard = CHECKPOINT_LOCK
        .lock()
        .map_err(|_| "检查点锁异常".to_string())?;
    let manifest = load_manifest(&bucket)?;
    let record = manifest
        .records
        .into_iter()
        .find(|r| r.entry.id == checkpoint_id)
        .ok_or_else(|| "找不到对应的检查点记录".to_string())?;
    Ok((bucket, record))
}

pub(crate) fn candidate_checkpoint(
    cwd: &Path, session_key: &str, checkpoint_id: &str,
) -> Option<(String, Option<bool>)> {
    let (_, record) = find_record(&checkpoints_base_dir().ok()?, session_key, checkpoint_id).ok()?;
    let entry = record.entry;
    if !entry.snapshot_before_send || entry.discarded_late || entry.capture_mode != "native_pre_send"
        || !crate::paths::same_path(&entry.cwd, &cwd.to_string_lossy())
    {
        return None;
    }
    Some((record.tree_sha?, record.dirty_before_send))
}

