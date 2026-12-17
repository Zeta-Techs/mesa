//! 检查点预览磁盘指纹计算、预览凭据重验、回退前可恢复备份与按选定目标写回（自 turn_checkpoints.rs 拆出）。
use super::{
    blobs_dir, load_fs_snapshot, normalize_rel_path, prune_empty_parents, run_git_cmd,
    safe_target_path, temp_git_index_path, CheckpointDiffFileDto, CheckpointFailedFileDto,
    CheckpointPreviewDto, CheckpointRestoreResultDto,
};
use crate::util::{now_ms, sha256_hex};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

fn compute_disk_fingerprint(root: &Path, rel: &str) -> Result<String, String> {
    let target = safe_target_path(root, rel)?;
    let meta = match fs::symlink_metadata(&target) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok("missing".to_string()),
        Err(e) => return Err(format!("读取工作区文件状态失败（{rel}）：{e}")),
    };
    if meta.file_type().is_symlink() {
        let link = fs::read_link(&target)
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        return Ok(format!("symlink:{}", sha256_hex(link.as_bytes())));
    }
    if meta.is_dir() {
        return Ok("dir".to_string());
    }
    let mut file =
        fs::File::open(&target).map_err(|e| format!("读取工作区文件失败（{rel}）：{e}"))?;
    let mut hasher = Sha256::new();
    let mut total = 0u64;
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("读取工作区文件失败（{rel}）：{e}"))?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        hasher.update(&buf[..n]);
    }
    Ok(format!("file:{total}:{:x}", hasher.finalize()))
}

pub(super) fn populate_preview_fingerprints(
    root: &Path,
    checkpoint_id: &str,
    kind: &str,
    files: &mut [CheckpointDiffFileDto],
) -> Result<String, String> {
    let mut hasher = Sha256::new();
    hasher.update(crate::paths::path_key(&root.to_string_lossy()).as_bytes());
    hasher.update(b"\0");
    hasher.update(checkpoint_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(kind.as_bytes());
    hasher.update(b"\n");
    for item in files.iter_mut() {
        item.disk_fingerprint = compute_disk_fingerprint(root, &item.path)?;
        hasher.update(item.path.as_bytes());
        hasher.update(b"\0");
        hasher.update(item.action.as_bytes());
        hasher.update(b"\0");
        hasher.update(item.disk_fingerprint.as_bytes());
        hasher.update(b"\n");
    }
    Ok(format!("pt1:{:x}", hasher.finalize()))
}

pub(super) fn verify_expected_preview(
    root: &Path,
    expected: &CheckpointPreviewDto,
    fresh: &CheckpointPreviewDto,
) -> Result<(), String> {
    if expected.id != fresh.id {
        return Err("预览凭据与目标检查点不匹配，请重新预览后再确认回退".into());
    }
    if !crate::paths::same_path(&expected.cwd, &root.to_string_lossy())
        || !crate::paths::same_path(&expected.cwd, &fresh.cwd)
    {
        return Err("预览凭据的工作目录与当前检查点目录不一致，已拒绝回退".into());
    }
    let exp_map: BTreeMap<&str, (&str, &str)> = expected
        .files
        .iter()
        .map(|f| (f.path.as_str(), (f.action.as_str(), f.disk_fingerprint.as_str())))
        .collect();
    let fresh_map: BTreeMap<&str, (&str, &str)> = fresh
        .files
        .iter()
        .map(|f| (f.path.as_str(), (f.action.as_str(), f.disk_fingerprint.as_str())))
        .collect();
    let mut drifted: BTreeSet<String> = BTreeSet::new();
    for (path, &(exp_act, exp_fp)) in &exp_map {
        match fresh_map.get(path) {
            None => {
                drifted.insert((*path).to_string());
            }
            Some(&(cur_act, cur_fp)) => {
                if exp_act != cur_act || (!exp_fp.is_empty() && exp_fp != cur_fp) {
                    drifted.insert((*path).to_string());
                }
            }
        }
    }
    for path in fresh_map.keys() {
        if !exp_map.contains_key(path) {
            drifted.insert((*path).to_string());
        }
    }
    if !drifted.is_empty()
        || (!expected.preview_token.is_empty() && expected.preview_token != fresh.preview_token)
    {
        let list: Vec<String> = drifted.into_iter().take(8).collect();
        let detail = if list.is_empty() {
            "预览摘要已过期".to_string()
        } else {
            list.join("、")
        };
        return Err(format!(
            "自打开预览后工作区文件已发生变化（{detail}），未修改任何文件，请重新预览最新差异"
        ));
    }
    Ok(())
}

pub(super) fn filter_selected_files(
    files: &[CheckpointDiffFileDto],
    selected: Option<&[String]>,
) -> Result<Vec<CheckpointDiffFileDto>, String> {
    let Some(sel) = selected else {
        return Ok(files.to_vec());
    };
    let mut wanted = BTreeSet::new();
    for raw in sel {
        let norm = normalize_rel_path(raw)?;
        wanted.insert(norm);
    }
    let available: BTreeSet<&str> = files.iter().map(|f| f.path.as_str()).collect();
    for req in &wanted {
        if !available.contains(req.as_str()) {
            return Err(format!("所选文件不在本次检查点差异清单中：{req}"));
        }
    }
    Ok(files
        .iter()
        .filter(|f| wanted.contains(&f.path))
        .cloned()
        .collect())
}

pub(super) fn save_pre_restore_backup(
    base: &Path,
    session_key: &str,
    checkpoint_id: &str,
    root: &Path,
    targets: &[CheckpointDiffFileDto],
) -> Result<(String, PathBuf), String> {
    let short = &uuid::Uuid::new_v4().simple().to_string()[..8];
    let backup_id = format!("rb-{}-{short}", now_ms());
    let backup_dir = base.join("_restore_backups").join(&backup_id);
    let files_root = backup_dir.join("files");
    fs::create_dir_all(&files_root)
        .map_err(|e| format!("创建回退前安全备份目录失败：{e}"))?;

    let mut backed_up = Vec::new();
    for item in targets {
        let target = safe_target_path(root, &item.path)?;
        if let Ok(meta) = fs::symlink_metadata(&target) {
            if meta.is_file() {
                let dest = files_root.join(&item.path);
                if let Some(parent) = dest.parent() {
                    fs::create_dir_all(parent)
                        .map_err(|e| format!("创建备份子目录失败（{}）：{e}", item.path))?;
                }
                fs::copy(&target, &dest)
                    .map_err(|e| format!("保存回退前备份失败（{}）：{e}", item.path))?;
                backed_up.push(item.path.clone());
            }
        }
    }
    let receipt = serde_json::json!({
        "backupId": backup_id,
        "sessionKey": session_key,
        "checkpointId": checkpoint_id,
        "cwd": root.to_string_lossy(),
        "createdAtMs": now_ms(),
        "targets": targets,
        "backedUpExistingFiles": backed_up,
    });
    let receipt_bytes = serde_json::to_vec_pretty(&receipt).map_err(|e| e.to_string())?;
    crate::storage::atomic_write(&backup_dir.join("receipt.json"), &receipt_bytes, true)?;
    Ok((backup_id, backup_dir))
}

pub(super) fn restore_git_targets(
    repo: &Path,
    tree_sha: &str,
    targets: &[CheckpointDiffFileDto],
    backup_id: String,
    backup_dir: PathBuf,
) -> Result<CheckpointRestoreResultDto, String> {
    let mut to_delete: Vec<(String, PathBuf)> = Vec::new();
    let mut to_checkout: Vec<(String, String)> = Vec::new();
    for item in targets {
        let target = safe_target_path(repo, &item.path)?;
        if item.action == "delete" {
            to_delete.push((item.path.clone(), target));
        } else {
            to_checkout.push((item.path.clone(), item.action.clone()));
        }
    }

    let mut deleted = 0usize;
    let mut restored = 0usize;
    let mut processed_paths = Vec::new();
    let mut failed_paths = Vec::new();

    for (rel, target) in &to_delete {
        if fs::symlink_metadata(target).is_ok() {
            match fs::remove_file(target) {
                Ok(()) => {
                    prune_empty_parents(repo, target);
                    deleted += 1;
                    processed_paths.push(rel.clone());
                }
                Err(e) => {
                    failed_paths.push(CheckpointFailedFileDto {
                        path: rel.clone(),
                        action: "delete".into(),
                        error: format!("删除新增文件失败：{e}"),
                    });
                }
            }
        } else {
            processed_paths.push(rel.clone());
        }
    }

    if !to_checkout.is_empty() {
        let idx = temp_git_index_path();
        let rt = run_git_cmd(repo, &["read-tree", tree_sha], Some(&idx.0), None)?;
        if !rt.success {
            return Err(format!(
                "装载检查点树失败：{}",
                String::from_utf8_lossy(&rt.stderr).trim()
            ));
        }
        let mut stdin_buf = Vec::new();
        for (rel, _) in &to_checkout {
            stdin_buf.extend_from_slice(rel.as_bytes());
            stdin_buf.push(0);
        }
        let co = run_git_cmd(
            repo,
            &["checkout-index", "-f", "--stdin", "-z"],
            Some(&idx.0),
            Some(&stdin_buf),
        )?;
        if co.success {
            restored = to_checkout.len();
            for (rel, _) in &to_checkout {
                processed_paths.push(rel.clone());
            }
        } else {
            for (rel, action) in &to_checkout {
                let mut single = Vec::with_capacity(rel.len() + 1);
                single.extend_from_slice(rel.as_bytes());
                single.push(0);
                let one = run_git_cmd(
                    repo,
                    &["checkout-index", "-f", "--stdin", "-z"],
                    Some(&idx.0),
                    Some(&single),
                )?;
                if one.success {
                    restored += 1;
                    processed_paths.push(rel.clone());
                } else {
                    failed_paths.push(CheckpointFailedFileDto {
                        path: rel.clone(),
                        action: action.clone(),
                        error: String::from_utf8_lossy(&one.stderr).trim().to_string(),
                    });
                }
            }
        }
    }

    Ok(CheckpointRestoreResultDto {
        restored,
        deleted,
        backup_id: Some(backup_id),
        backup_dir: Some(backup_dir.to_string_lossy().into_owned()),
        processed_paths,
        failed_paths,
    })
}

pub(super) fn restore_fs_targets(
    base: &Path,
    bucket: &Path,
    cp_id: &str,
    cwd: &Path,
    targets: &[CheckpointDiffFileDto],
    backup_id: String,
    backup_dir: PathBuf,
) -> Result<CheckpointRestoreResultDto, String> {
    let snap = load_fs_snapshot(bucket, cp_id)?;
    let bdir = blobs_dir(base);
    let mut to_write: Vec<(String, String, PathBuf, Vec<u8>, Option<u32>)> = Vec::new();
    let mut to_delete: Vec<(String, PathBuf)> = Vec::new();

    for item in targets {
        let target = safe_target_path(cwd, &item.path)?;
        if item.action == "delete" {
            to_delete.push((item.path.clone(), target));
        } else {
            let hash = snap
                .files
                .get(&item.path)
                .ok_or_else(|| format!("找不到检查点文件记录：{}", item.path))?;
            let blob_path = bdir.join(hash);
            let bytes = fs::read(&blob_path)
                .map_err(|_| format!("检查点文件数据缺失：{}", item.path))?;
            if &sha256_hex(&bytes) != hash {
                return Err(format!("检查点文件校验失败：{}", item.path));
            }
            let saved_mode = snap.modes.get(&item.path).copied();
            to_write.push((
                item.path.clone(),
                item.action.clone(),
                target,
                bytes,
                saved_mode,
            ));
        }
    }

    let mut deleted = 0usize;
    let mut restored = 0usize;
    let mut processed_paths = Vec::new();
    let mut failed_paths = Vec::new();

    for (rel, target) in &to_delete {
        if fs::symlink_metadata(target).is_ok() {
            match fs::remove_file(target) {
                Ok(()) => {
                    prune_empty_parents(cwd, target);
                    deleted += 1;
                    processed_paths.push(rel.clone());
                }
                Err(e) => {
                    failed_paths.push(CheckpointFailedFileDto {
                        path: rel.clone(),
                        action: "delete".into(),
                        error: format!("删除新增文件失败：{e}"),
                    });
                }
            }
        } else {
            processed_paths.push(rel.clone());
        }
    }

    for (rel, action, target, bytes, saved_mode) in &to_write {
        let write_res = (|| -> Result<(), String> {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("创建目录 {} 失败：{e}", parent.display()))?;
            }
            crate::storage::atomic_write(target, bytes, false)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = saved_mode.unwrap_or(0o644) & 0o777;
                let _ = fs::set_permissions(target, fs::Permissions::from_mode(mode));
            }
            #[cfg(not(unix))]
            let _ = saved_mode;
            Ok(())
        })();
        match write_res {
            Ok(()) => {
                restored += 1;
                processed_paths.push(rel.clone());
            }
            Err(err) => {
                failed_paths.push(CheckpointFailedFileDto {
                    path: rel.clone(),
                    action: action.clone(),
                    error: err,
                });
            }
        }
    }

    Ok(CheckpointRestoreResultDto {
        restored,
        deleted,
        backup_id: Some(backup_id),
        backup_dir: Some(backup_dir.to_string_lossy().into_owned()),
        processed_paths,
        failed_paths,
    })
}
