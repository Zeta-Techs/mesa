//! 非 Git 科研产物快照（`pending-admission/delivery-reviews/<workspace_id>/`）的硬链接去重与生命周期回收。
//!
//! 两个事实：
//! 1. 同一工作区每次打开评审都会冻一份新快照（`KEEP = 3`），PDF/DOCX 等大产物若逐份深拷贝会占 3 倍硬盘；
//!    冻结快照一旦写完即只读不可变，跨同工作区快照复用硬链接零额外空间且绝不触碰工作树原件。
//! 2. 工作区归档、标记归档或删除后，若不存在未收尾的 `apply-pending.json` 或验收恢复单，其冻结快照目录
//!    再无读取方，应随工作区一起回收；开机后台顺手扫一遍存量孤儿/已归档目录并对活跃快照做幂等去重。

use super::{
    copy_delivery_snapshot, delivery_hash, delivery_review_root, read_delivery_pending,
    DeliverableReviewDto,
};
use rusqlite::Connection;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

pub(super) enum FreezeCopyOutcome {
    Conflict,
    Written { size: u64, sha: String },
}

/// 同一工作区既有不可变快照的内容索引：`(size, sha256) -> 已有快照文件绝对路径`。
pub(super) struct SiblingSnapshotIndex {
    sizes: HashSet<u64>,
    by_key: HashMap<(u64, String), PathBuf>,
}

impl SiblingSnapshotIndex {
    pub(super) fn load_for(workspace_id: &str) -> Self {
        let mut sizes = HashSet::new();
        let mut by_key = HashMap::new();
        let Ok(root) = delivery_review_root(workspace_id) else {
            return Self { sizes, by_key };
        };
        let Ok(entries) = fs::read_dir(&root) else {
            return Self { sizes, by_key };
        };
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if uuid::Uuid::parse_str(&name).is_err() {
                continue;
            }
            let Ok(bytes) = fs::read(dir.join("review.json")) else {
                continue;
            };
            let Ok(review) = serde_json::from_slice::<DeliverableReviewDto>(&bytes) else {
                continue;
            };
            let payload_root = dir.join("payload");
            for file in review.files {
                if !matches!(file.disposition.as_str(), "copy" | "skipped") {
                    continue;
                }
                let Some(sha) = file.sha256 else { continue };
                let candidate = payload_root.join(&file.path);
                let ok = fs::symlink_metadata(&candidate)
                    .map(|m| m.is_file() && !m.file_type().is_symlink() && m.len() == file.size)
                    .unwrap_or(false);
                if ok {
                    sizes.insert(file.size);
                    by_key.entry((file.size, sha)).or_insert(candidate);
                }
            }
        }
        Self { sizes, by_key }
    }

    /// 优先硬链接复用同工作区已有不可变快照；未命中或跨文件系统失败时退回常规复制。
    /// 绝不直接硬链接到工作树原件（防止后续编辑篡改已冻结内容）。
    pub(super) fn freeze_file(
        &self,
        source: &Path,
        payload_dest: &Path,
        declared_size: u64,
        same_size_dest_sha: Option<&str>,
    ) -> Result<FreezeCopyOutcome, String> {
        if self.sizes.contains(&declared_size) {
            let (actual_size, sha) = delivery_hash(source)?;
            if same_size_dest_sha.is_some_and(|d| d != sha) {
                return Ok(FreezeCopyOutcome::Conflict);
            }
            if let Some(prev) = self.by_key.get(&(actual_size, sha.clone())) {
                // 二次校验已有快照本体指纹，杜绝链接到外部损坏的旧快照
                let prev_valid = delivery_hash(prev)
                    .map(|(psz, psha)| psz == actual_size && psha == sha)
                    .unwrap_or(false);
                if prev_valid {
                    if let Some(parent) = payload_dest.parent() {
                        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                    }
                    if fs::hard_link(prev, payload_dest).is_ok() {
                        return Ok(FreezeCopyOutcome::Written {
                            size: actual_size,
                            sha,
                        });
                    }
                }
            }
        }
        let (actual_size, sha) = copy_delivery_snapshot(source, payload_dest)?;
        if same_size_dest_sha.is_some_and(|d| d != sha) {
            let _ = fs::remove_file(payload_dest);
            return Ok(FreezeCopyOutcome::Conflict);
        }
        Ok(FreezeCopyOutcome::Written {
            size: actual_size,
            sha,
        })
    }
}

/// 工作区归档、标记归档或删除后回收其冻结产物目录（best-effort）：
/// 只要存在未收尾的 `apply-pending.json` 或验收恢复记录，绝不触碰。
pub(super) fn cleanup_delivery_reviews_for(id: &str) {
    if !matches!(read_delivery_pending(id), Ok(None))
        || crate::review_contract::pending_needs_attention(id)
    {
        return;
    }
    if let Ok(root) = delivery_review_root(id) {
        if root.is_dir() {
            let _ = fs::remove_dir_all(&root);
        }
    }
}

/// 同一活跃工作区下存量多份快照的幂等硬链接去重（只处理 `<ws>/<uuid>/payload/**` 普通文件）。
/// Unix 下用同目录临时硬链接 + 原子 `rename` 替换，零空窗且重复执行零写入。
fn dedup_workspace_snapshots_dir(ws_dir: &Path) -> usize {
    let Ok(entries) = fs::read_dir(ws_dir) else {
        return 0;
    };
    let mut payload_files: Vec<PathBuf> = Vec::new();
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if uuid::Uuid::parse_str(&name).is_err() {
            continue;
        }
        collect_regular_files(&dir.join("payload"), &mut payload_files);
    }
    payload_files.sort();
    let mut canonical_by_key: HashMap<(u64, String), PathBuf> = HashMap::new();
    let mut linked = 0usize;
    for path in payload_files {
        let Ok((size, sha)) = delivery_hash(&path) else {
            continue;
        };
        let key = (size, sha);
        if let Some(canonical) = canonical_by_key.get(&key) {
            if same_inode(canonical, &path) {
                continue;
            }
            if replace_with_hardlink(canonical, &path) {
                linked += 1;
            }
        } else {
            canonical_by_key.insert(key, path);
        }
    }
    linked
}

fn collect_regular_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        let Ok(meta) = fs::symlink_metadata(&p) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            collect_regular_files(&p, out);
        } else if meta.is_file() {
            out.push(p);
        }
    }
}

fn same_inode(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        match (fs::symlink_metadata(a), fs::symlink_metadata(b)) {
            (Ok(ma), Ok(mb)) => ma.dev() == mb.dev() && ma.ino() == mb.ino(),
            _ => false,
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (a, b);
        false
    }
}

fn replace_with_hardlink(canonical: &Path, target: &Path) -> bool {
    let Some(parent) = target.parent() else {
        return false;
    };
    let tmp = parent.join(format!(".ccode-dedup-{}.tmp", uuid::Uuid::new_v4()));
    if fs::hard_link(canonical, &tmp).is_err() {
        return false;
    }
    #[cfg(unix)]
    {
        if fs::rename(&tmp, target).is_ok() {
            return true;
        }
        let _ = fs::remove_file(&tmp);
        false
    }
    #[cfg(not(unix))]
    {
        // Windows rename 不覆盖已存在文件：已握有同内容 tmp 副本，移除原件再 rename，失败则回落复制
        if fs::remove_file(target).is_ok() && fs::rename(&tmp, target).is_ok() {
            return true;
        }
        let _ = fs::remove_file(&tmp);
        if !target.exists() {
            let _ = fs::copy(canonical, target);
        }
        false
    }
}

/// 扫描 `delivery-reviews/` 根目录：
/// - 凡含 `apply-pending.json` 或验收待处理记录的一律跳过（fail-closed）；
/// - 孤儿（workspaces 表无行）或已归档（`status='archived'`）工作区整目录回收；
/// - 活跃工作区保留目录并对跨快照重复文件做幂等硬链接去重。
pub(super) fn sweep_stale_delivery_reviews_in(
    base: &Path,
    conn: &Connection,
    pending_check: &dyn Fn(&str) -> bool,
) -> (usize, usize) {
    if !base.is_dir() {
        return (0, 0);
    }
    let Ok(mut stmt) = conn.prepare("SELECT id, status FROM workspaces") else {
        return (0, 0);
    };
    let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) else {
        return (0, 0);
    };
    let mut ws_status: HashMap<String, String> = HashMap::new();
    for row in rows {
        let Ok((id, status)) = row else {
            return (0, 0);
        };
        ws_status.insert(id, status);
    }
    // 防误删：数据库刚重建或从旧备份恢复时 workspaces 表可能为空，此时绝不能把全部快照目录当成孤儿清掉
    if ws_status.is_empty() {
        return (0, 0);
    }
    let Ok(entries) = fs::read_dir(base) else {
        return (0, 0);
    };
    let mut removed_dirs = 0usize;
    let mut deduped_files = 0usize;
    for entry in entries.flatten() {
        let ws_dir = entry.path();
        if !ws_dir.is_dir() {
            continue;
        }
        let ws_id = entry.file_name().to_string_lossy().into_owned();
        if crate::paths::validate_fs_name(&ws_id).is_err() {
            continue;
        }
        // 收尾恢复未完成：绝对不删也不改
        if ws_dir.join("apply-pending.json").exists() || pending_check(&ws_id) {
            continue;
        }
        match ws_status.get(&ws_id).map(String::as_str) {
            None | Some("archived") => {
                if fs::remove_dir_all(&ws_dir).is_ok() {
                    removed_dirs += 1;
                }
            }
            Some(_) => {
                deduped_files += dedup_workspace_snapshots_dir(&ws_dir);
            }
        }
    }
    (removed_dirs, deduped_files)
}

/// 启动后台回收已归档/孤儿工作区遗留的验收快照，并对活跃工作区存量快照做幂等去重。
pub(crate) fn prune_stale_delivery_reviews_at_startup() {
    let Ok(pending_root) = crate::review_contract::pending_dir() else {
        return;
    };
    let base = pending_root.join("delivery-reviews");
    if !base.is_dir() {
        return;
    }
    let Ok(conn) = super::db() else {
        return;
    };
    let (removed, deduped) = sweep_stale_delivery_reviews_in(
        &base,
        &conn,
        &crate::review_contract::pending_needs_attention,
    );
    if removed > 0 || deduped > 0 {
        crate::logbuf::record(
            "info",
            "workspaces",
            &format!("已回收 {removed} 个归档/孤儿验收快照目录，去重 {deduped} 份重复快照文件"),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspaces::ensure_workspaces_table;

    fn write_snapshot(ws_dir: &Path, token: &str, rel: &str, body: &[u8]) -> PathBuf {
        let p = ws_dir.join(token).join("payload").join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(&p, body).unwrap();
        p
    }

    #[test]
    fn sweep_reclaims_orphan_and_archived_skips_pending_and_dedups_active() {
        let conn = Connection::open_in_memory().unwrap();
        ensure_workspaces_table(&conn).unwrap();
        let insert_ws = |id: &str, status: &str| {
            conn.execute(
                "INSERT INTO workspaces(id,repo_path,name,branch,worktree_path,base_branch,port_base,status,created_at)
                 VALUES (?1,'/r','n','b','/wt','main',4000,?2,'2026-12-01T00:00:00Z')",
                rusqlite::params![id, status],
            )
            .unwrap();
        };
        insert_ws("ws-archived", "archived");
        insert_ws("ws-archived-pending", "archived");
        insert_ws("ws-archived-contract", "archived");
        insert_ws("ws-active", "active");

        let base = std::env::temp_dir().join(format!("ccode-delivery-gc-{}", uuid::Uuid::new_v4()));
        let t1 = uuid::Uuid::new_v4().to_string();
        let t2 = uuid::Uuid::new_v4().to_string();
        let t3 = uuid::Uuid::new_v4().to_string();

        // 1) 孤儿目录（表里无行）→ 回收
        write_snapshot(&base.join("ws-orphan"), &t1, "draft.pdf", b"orphan-pdf");
        // 2) 已归档且无恢复单 → 回收
        write_snapshot(&base.join("ws-archived"), &t1, "draft.pdf", b"archived-pdf");
        // 3) 已归档但有 apply-pending.json → 必须跳过
        write_snapshot(&base.join("ws-archived-pending"), &t1, "draft.pdf", b"keep-me");
        fs::write(base.join("ws-archived-pending").join("apply-pending.json"), "{}").unwrap();
        // 4) 已归档但 review_contract 待处理 → 必须跳过
        write_snapshot(&base.join("ws-archived-contract"), &t1, "draft.pdf", b"keep-me-2");
        // 5) 活跃工作区含 3 份相同快照 → 保留且去重成共享硬链接
        let a1 = write_snapshot(&base.join("ws-active"), &t1, "paper.pdf", b"same-big-pdf-content");
        let a2 = write_snapshot(&base.join("ws-active"), &t2, "paper.pdf", b"same-big-pdf-content");
        let a3 = write_snapshot(&base.join("ws-active"), &t3, "paper.pdf", b"same-big-pdf-content");

        let (removed, deduped) = sweep_stale_delivery_reviews_in(&base, &conn, &|id| {
            id == "ws-archived-contract"
        });
        assert_eq!(removed, 2, "只应回收 orphan + 普通 archived");
        assert_eq!(deduped, 2, "活跃工作区 3 份相同快照应合并 2 次");
        assert!(!base.join("ws-orphan").exists());
        assert!(!base.join("ws-archived").exists());
        assert!(base.join("ws-archived-pending").exists(), "有 apply-pending.json 不得删");
        assert!(base.join("ws-archived-contract").exists(), "有验收恢复单不得删");
        assert!(base.join("ws-active").exists());
        assert_eq!(fs::read(&a1).unwrap(), b"same-big-pdf-content");
        assert_eq!(fs::read(&a2).unwrap(), b"same-big-pdf-content");
        assert_eq!(fs::read(&a3).unwrap(), b"same-big-pdf-content");
        #[cfg(unix)]
        {
            assert!(same_inode(&a1, &a2));
            assert!(same_inode(&a1, &a3));
        }

        // 二次运行必须幂等（Unix 下同 inode 跳过，0 写入）
        let (removed2, deduped2) = sweep_stale_delivery_reviews_in(&base, &conn, &|id| {
            id == "ws-archived-contract"
        });
        assert_eq!(removed2, 0);
        #[cfg(unix)]
        assert_eq!(deduped2, 0, "二次去重应为 0 写入空操作");

        // 删掉旧快照目录后，剩余快照文件依然完整可读
        fs::remove_dir_all(base.join("ws-active").join(&t1)).unwrap();
        assert_eq!(fs::read(&a2).unwrap(), b"same-big-pdf-content");
        assert_eq!(fs::read(&a3).unwrap(), b"same-big-pdf-content");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn sweep_does_nothing_when_workspaces_table_is_empty() {
        let conn = Connection::open_in_memory().unwrap();
        ensure_workspaces_table(&conn).unwrap();

        let base = std::env::temp_dir().join(format!("ccode-delivery-gc-empty-{}", uuid::Uuid::new_v4()));
        let t1 = uuid::Uuid::new_v4().to_string();
        let kept = write_snapshot(&base.join("ws-existing"), &t1, "draft.pdf", b"must-keep");

        let (removed, deduped) = sweep_stale_delivery_reviews_in(&base, &conn, &|_| false);
        assert_eq!(removed, 0);
        assert_eq!(deduped, 0);
        assert!(kept.is_file(), "workspaces 表为空时绝不能把快照目录当孤儿误删");

        let _ = fs::remove_dir_all(&base);
    }
}
