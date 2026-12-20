//! 合并门「方案 ② 窄版安全试合」（M2a-1，过红队 R01 四组子反例）。
//!
//! 共同底线：任何时候，Mesa 都不能为了让一次采纳显得丝滑，而丢失、覆盖、暂存或偷偷提交
//! 用户主文件夹里原有的未提交修改；九条前置条件中任意一条不满足，立刻退回现行干净门并给出人话提示。

use super::{run_cmd_full, run_git, run_git_porcelain};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::time::Duration;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct DirtyFileSnapshot {
    pub rel_path: String,
    pub existed: bool,
    pub bytes: Vec<u8>,
    pub sha256: String,
}

#[derive(Debug, Clone)]
pub(super) struct TrialMergeGuard {
    pub pre_merge_head: String,
    pub pre_merge_tree: String,
    pub dirty_snapshots: Vec<DirtyFileSnapshot>,
    /// 本次合并会改写的路径（已核实与脏路径不相交）；失败回退时按原 HEAD 还原
    pub merge_paths: Vec<String>,
    /// 其中由合并新增、原 HEAD 没有的路径；失败回退时删掉合并写出的副本
    pub added_paths: Vec<String>,
}

#[derive(Debug, Clone)]
pub(super) enum DirtyMergePlan {
    Clean,
    SafeTrialMerge(TrialMergeGuard),
    Eligible,
    RejectCleanGate(String),
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn normalize_rel(raw: &str) -> String {
    raw.trim()
        .trim_matches('"')
        .replace('\\', "/")
        .trim_start_matches("./")
        .trim_end_matches('/')
        .to_string()
}

/// 解析 git porcelain 脏路径（含重命名两侧），按统一正斜杠归一
pub(super) fn parse_porcelain_paths(porcelain: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in porcelain.lines() {
        if line.len() < 4 {
            continue;
        }
        let body = &line[3..];
        for side in body.split(" -> ") {
            let norm = normalize_rel(side);
            if !norm.is_empty() && !out.contains(&norm) {
                out.push(norm);
            }
        }
    }
    out
}

/// 路径前缀 + 大小写无关撞车判定（防 macOS/Windows 大小写撞车与 `a` vs `a/x` 目录/文件互换）
pub(super) fn paths_overlap_or_prefix(a: &str, b: &str) -> bool {
    let ka = crate::paths::path_key(&normalize_rel(a)).to_ascii_lowercase();
    let kb = crate::paths::path_key(&normalize_rel(b)).to_ascii_lowercase();
    if ka.is_empty() || kb.is_empty() {
        return false;
    }
    if ka == kb {
        return true;
    }
    let a_prefix = format!("{ka}/");
    let b_prefix = format!("{kb}/");
    kb.starts_with(&a_prefix) || ka.starts_with(&b_prefix)
}

fn git_succeeds(repo: &Path, args: &[&str], timeout: Duration) -> Result<bool, String> {
    let git = crate::agents::resolve_binary("git").ok_or("找不到 git 命令")?;
    let mut cmd = crate::process::background_command(git);
    cmd.arg("-C").arg(repo).args(args);
    let out = run_cmd_full(cmd, timeout)?;
    Ok(out.success)
}

fn git_output_allow_fail(
    repo: &Path,
    args: &[&str],
    timeout: Duration,
) -> Result<(bool, String, String), String> {
    let git = crate::agents::resolve_binary("git").ok_or("找不到 git 命令")?;
    let mut cmd = crate::process::background_command(git);
    cmd.arg("-C").arg(repo).args(args);
    let out = run_cmd_full(cmd, timeout)?;
    Ok((
        out.success,
        String::from_utf8_lossy(&out.stdout).to_string(),
        String::from_utf8_lossy(&out.stderr).to_string(),
    ))
}

fn format_dirty_list(dirty_paths: &[String]) -> String {
    let shown = dirty_paths
        .iter()
        .take(5)
        .cloned()
        .collect::<Vec<_>>()
        .join("、");
    if dirty_paths.len() > 5 {
        format!("{shown} 等 {} 个文件", dirty_paths.len())
    } else {
        shown
    }
}

fn reject_msg(dirty_paths: &[String], reason: &str) -> String {
    let list = format_dirty_list(dirty_paths);
    format!(
        "主文件夹里还有没保存的改动（{list}），{reason}；请先查看主文件夹改动并保存后再合并进项目"
    )
}

/// 采样当前主仓所有非豁免脏文件的精确字节与哈希（只读，绝不改动原文件）
fn snapshot_dirty_files(repo: &Path, dirty_paths: &[String]) -> Result<Vec<DirtyFileSnapshot>, String> {
    let mut snaps = Vec::with_capacity(dirty_paths.len());
    for rel in dirty_paths {
        let full = repo.join(rel);
        match fs::symlink_metadata(&full) {
            Ok(meta) if meta.is_file() => {
                let bytes = fs::read(&full)
                    .map_err(|e| format!("读取主文件夹未保存文件 {rel} 失败：{e}"))?;
                let sha256 = sha256_hex(&bytes);
                snaps.push(DirtyFileSnapshot {
                    rel_path: rel.clone(),
                    existed: true,
                    bytes,
                    sha256,
                });
            }
            Ok(_) => {
                // 目录或符号链接：不满足窄版安全试合条件，由调用方退干净门
                return Err(format!("主文件夹未保存路径 {rel} 不是普通文件"));
            }
            Err(_) => {
                // 主仓删除了某已跟踪文件
                snaps.push(DirtyFileSnapshot {
                    rel_path: rel.clone(),
                    existed: false,
                    bytes: Vec::new(),
                    sha256: String::new(),
                });
            }
        }
    }
    Ok(snaps)
}

/// 方案 ② 九条前置条件纯预检（须在 `_apply_lock` 内执行）。
/// - 主仓非豁免脏列表为空 → `Clean`；
/// - 全部九条前置通过且完成 `capture_git` 拍帧兜底 → `SafeTrialMerge`；
/// - 任意一条不满足 → `RejectCleanGate`（给出清晰人话提示）。
pub(super) fn plan_dirty_merge(
    repo: &Path,
    base_branch: &str,
    tip: &str,
    deliverable_copy_paths: &[String],
    active_writable_in_main: bool,
) -> Result<DirtyMergePlan, String> {
    plan_dirty_merge_inner(repo, base_branch, tip, deliverable_copy_paths, active_writable_in_main, true)
}

pub(super) fn dirty_merge_eligible(
    repo: &Path, base_branch: &str, tip: &str, deliverable_copy_paths: &[String],
    active_writable_in_main: bool,
) -> bool {
    matches!(
        plan_dirty_merge_inner(repo, base_branch, tip, deliverable_copy_paths, active_writable_in_main, false),
        Ok(DirtyMergePlan::Eligible)
    )
}

fn plan_dirty_merge_inner(
    repo: &Path, base_branch: &str, tip: &str, deliverable_copy_paths: &[String],
    active_writable_in_main: bool, capture: bool,
) -> Result<DirtyMergePlan, String> {
    let porcelain = run_git_porcelain(
        repo,
        &["status", "--porcelain", "--untracked-files=all"],
        Duration::from_secs(30),
    )?;
    let non_exempt: Vec<&str> = porcelain
        .lines()
        .filter(|line| !crate::review_contract::is_untracked_ledger_file(line))
        .collect();
    if non_exempt.is_empty() {
        return Ok(DirtyMergePlan::Clean);
    }
    let dirty_text = non_exempt.join("\n");
    let dirty_paths = parse_porcelain_paths(&dirty_text);

    // 前置 6：主对话处于可写轮进行中时禁止合并
    if active_writable_in_main {
        return Ok(DirtyMergePlan::RejectCleanGate(
            "主对话正在这一轮修改文件，请等这一轮结束后再保存进项目".into(),
        ));
    }

    // 前置 1：零暂存区改动（staged 必须与 HEAD 一致）
    if !git_succeeds(repo, &["diff", "--cached", "--quiet"], Duration::from_secs(15))? {
        return Ok(DirtyMergePlan::RejectCleanGate(reject_msg(
            &dirty_paths,
            "暂存区（staged）已有已暂存改动，不能在脏主仓直接试合",
        )));
    }

    // 前置 2：用 `--no-renames` 与 `--raw` 检查待合并路径，凡符号链接/子模块/文件模式变更一律退干净门
    let range = format!("{base_branch}...{tip}");
    let raw_diff = run_git(
        repo,
        &["diff", "--raw", "--no-renames", &range],
        Duration::from_secs(30),
    )?;
    let mut branch_paths: BTreeSet<String> = BTreeSet::new();
    let mut added_paths: BTreeSet<String> = BTreeSet::new();
    for line in raw_diff.lines() {
        let Some(rest) = line.strip_prefix(':') else {
            continue;
        };
        let Some((meta, path_part)) = rest.split_once('\t') else {
            continue;
        };
        let cols: Vec<&str> = meta.split_whitespace().collect();
        if cols.len() < 5 {
            continue;
        }
        let old_mode = cols[0];
        let new_mode = cols[1];
        if old_mode == "120000"
            || new_mode == "120000"
            || old_mode == "160000"
            || new_mode == "160000"
            || (old_mode != "000000" && new_mode != "000000" && old_mode != new_mode)
        {
            return Ok(DirtyMergePlan::RejectCleanGate(reject_msg(
                &dirty_paths,
                "待合并分支包含符号链接、子模块或文件权限变化，退回干净门",
            )));
        }
        for side in path_part.split('\t') {
            let norm = normalize_rel(side);
            if !norm.is_empty() {
                if old_mode == "000000" {
                    added_paths.insert(norm.clone());
                }
                branch_paths.insert(norm);
            }
        }
    }
    let name_only = run_git(
        repo,
        &["diff", "--name-only", "--no-renames", &range],
        Duration::from_secs(30),
    )?;
    for line in name_only.lines() {
        let norm = normalize_rel(line);
        if !norm.is_empty() {
            branch_paths.insert(norm);
        }
    }

    // 前置 7：动主仓前用 `git merge-tree --write-tree` 预演（Git <2.38 或冲突退干净门）
    let (mt_ok, mt_out, _mt_err) = git_output_allow_fail(
        repo,
        &["merge-tree", "--write-tree", "HEAD", tip],
        Duration::from_secs(30),
    )?;
    if !mt_ok {
        return Ok(DirtyMergePlan::RejectCleanGate(reject_msg(
            &dirty_paths,
            "安全试合预演未通过（可能存在冲突或 Git 版本低于 2.38）",
        )));
    }
    let merged_tree = mt_out
        .lines()
        .next()
        .map(str::trim)
        .filter(|s| s.len() >= 7 && s.chars().all(|c| c.is_ascii_hexdigit()))
        .ok_or_else(|| "merge-tree 未返回有效树对象".to_string())?
        .to_string();

    // 前置 5：不仅比 base...branch，还核对当前 HEAD 与试合结果树的实际差异 + 冻结派生产物写回路径
    let head_vs_merged = run_git(
        repo,
        &[
            "diff-tree",
            "-r",
            "--no-commit-id",
            "--raw",
            "--no-renames",
            "HEAD",
            &merged_tree,
        ],
        Duration::from_secs(30),
    )?;
    let mut effective_paths: BTreeSet<String> = branch_paths;
    for line in head_vs_merged.lines() {
        let Some(rest) = line.strip_prefix(':') else {
            continue;
        };
        let Some((meta, path_part)) = rest.split_once('\t') else {
            continue;
        };
        let cols: Vec<&str> = meta.split_whitespace().collect();
        if cols.len() >= 5 {
            let old_mode = cols[0];
            let new_mode = cols[1];
            if old_mode == "120000"
                || new_mode == "120000"
                || old_mode == "160000"
                || new_mode == "160000"
                || (old_mode != "000000" && new_mode != "000000" && old_mode != new_mode)
            {
                return Ok(DirtyMergePlan::RejectCleanGate(reject_msg(
                    &dirty_paths,
                    "试合结果包含符号链接、子模块或文件权限变化，退回干净门",
                )));
            }
            if old_mode == "000000" {
                let norm = normalize_rel(path_part);
                if !norm.is_empty() {
                    added_paths.insert(norm);
                }
            }
        }
        for side in path_part.split('\t') {
            let norm = normalize_rel(side);
            if !norm.is_empty() {
                effective_paths.insert(norm);
            }
        }
    }
    for deliv in deliverable_copy_paths {
        let norm = normalize_rel(deliv);
        if !norm.is_empty() {
            effective_paths.insert(norm);
        }
    }

    // 前置 3：与主仓脏路径（含未跟踪）按路径前缀 + path_key 判无交集
    for dp in &dirty_paths {
        for mp in &effective_paths {
            if paths_overlap_or_prefix(dp, mp) {
                return Ok(DirtyMergePlan::RejectCleanGate(reject_msg(
                    &dirty_paths,
                    &format!("未保存文件「{dp}」与待合并路径「{mp}」存在重叠或父子路径冲突"),
                )));
            }
        }
    }

    // 前置 4：待合并新增路径若主仓磁盘已存在同名文件（覆盖 gitignored 派生产物场景）退干净门
    for ap in &added_paths {
        if repo.join(ap).symlink_metadata().is_ok() {
            return Ok(DirtyMergePlan::RejectCleanGate(reject_msg(
                &dirty_paths,
                &format!("待合并新增文件「{ap}」在主文件夹磁盘已存在（可能是被忽略的派生产物），为防覆盖退回干净门"),
            )));
        }
    }

    if !capture {
        return Ok(DirtyMergePlan::Eligible);
    }

    // 前置 8：锁内采原脏文件字节快照并调用 capture_git 拍帧兜底
    let pre_merge_head = run_git(repo, &["rev-parse", "HEAD"], Duration::from_secs(10))?;
    let dirty_snapshots = match snapshot_dirty_files(repo, &dirty_paths) {
        Ok(snaps) => snaps,
        Err(why) => return Ok(DirtyMergePlan::RejectCleanGate(reject_msg(&dirty_paths, &why))),
    };
    let (pre_merge_tree, _) = crate::turn_checkpoints::capture_git(repo)
        .map_err(|e| format!("合并前安全快照拍帧失败，已中止合并以保护主文件夹：{e}"))?;

    Ok(DirtyMergePlan::SafeTrialMerge(TrialMergeGuard {
        pre_merge_head,
        pre_merge_tree,
        dirty_snapshots,
        merge_paths: effective_paths.into_iter().collect(),
        added_paths: added_paths.into_iter().collect(),
    }))
}

/// 合并执行前一刻锁内二次复查：HEAD、暂存区与每个原脏文件字节必须完全未漂移
/// `settle_main_overlaps` 提交主仓豁免积累面文件后，同步刷新安全试合快照的 HEAD / tree 与已提交路径，
/// 防止后续 `reverify_before_merge` 误把 Mesa 自己的豁免提交判成外部漂移（T13）。
pub(super) fn refresh_after_settle(
    repo: &Path,
    guard: &mut TrialMergeGuard,
    settled_paths: &[String],
) -> Result<(), String> {
    if settled_paths.is_empty() {
        return Ok(());
    }
    guard.pre_merge_head = run_git(repo, &["rev-parse", "HEAD"], Duration::from_secs(10))?;
    guard.pre_merge_tree = run_git(repo, &["rev-parse", "HEAD^{tree}"], Duration::from_secs(10))?;
    guard.dirty_snapshots.retain(|snap| {
        !settled_paths
            .iter()
            .any(|p| paths_overlap_or_prefix(&snap.rel_path, p))
    });
    Ok(())
}

pub(super) fn reverify_before_merge(repo: &Path, guard: &TrialMergeGuard) -> Result<(), String> {
    let cur_head = run_git(repo, &["rev-parse", "HEAD"], Duration::from_secs(10))?;
    if cur_head != guard.pre_merge_head {
        return Err("合并前主仓 HEAD 发生变化，安全试合已取消以防搅乱主文件夹".into());
    }
    if !git_succeeds(repo, &["diff", "--cached", "--quiet"], Duration::from_secs(15))? {
        return Err("合并前主仓暂存区出现新改动，安全试合已取消".into());
    }
    for snap in &guard.dirty_snapshots {
        let full = repo.join(&snap.rel_path);
        if snap.existed {
            let bytes = fs::read(&full)
                .map_err(|_| format!("合并前原未保存文件 {} 已消失，安全试合已取消", snap.rel_path))?;
            if sha256_hex(&bytes) != snap.sha256 {
                return Err(format!(
                    "合并前原未保存文件 {} 正在被外部改动，安全试合已取消",
                    snap.rel_path
                ));
            }
        } else if full.symlink_metadata().is_ok() {
            return Err(format!(
                "合并前原已删除文件 {} 重新出现，安全试合已取消",
                snap.rel_path
            ));
        }
    }
    Ok(())
}

/// 合并完成后校验原脏文件字节级丝毫不损；万一意外漂移则按快照精确恢复
pub(super) fn verify_dirty_files_intact(
    repo: &Path,
    guard: &TrialMergeGuard,
) -> Result<(), String> {
    let mut drifted = Vec::new();
    for snap in &guard.dirty_snapshots {
        let full = repo.join(&snap.rel_path);
        if snap.existed {
            let intact = fs::read(&full)
                .map(|b| sha256_hex(&b) == snap.sha256)
                .unwrap_or(false);
            if !intact {
                if let Some(parent) = full.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                let _ = fs::write(&full, &snap.bytes);
                drifted.push(snap.rel_path.clone());
            }
        } else if full.is_file() {
            let _ = fs::remove_file(&full);
            drifted.push(snap.rel_path.clone());
        }
    }
    if !drifted.is_empty() {
        return Err(format!(
            "检测到原未保存文件受合并波及（{}），已按合并前快照原样还原（安全树 {}）",
            drifted.join("、"),
            &guard.pre_merge_tree[..guard.pre_merge_tree.len().min(8)]
        ));
    }
    Ok(())
}

/// 把合并触及的路径还原为原 HEAD（索引已 reset 到原 HEAD）；返回是否全部还原成功
fn restore_merge_paths(repo: &Path, guard: &TrialMergeGuard) -> bool {
    if guard.merge_paths.is_empty() {
        return true;
    }
    let mut ls_args = vec!["--literal-pathspecs", "ls-files", "-z", "--"];
    ls_args.extend(guard.merge_paths.iter().map(String::as_str));
    let Ok(tracked_raw) = run_git(repo, &ls_args, Duration::from_secs(15)) else {
        return false;
    };
    let tracked: BTreeSet<String> = tracked_raw
        .split('\0')
        .map(normalize_rel)
        .filter(|p| !p.is_empty())
        .collect();
    let mut ok = true;
    if !tracked.is_empty() {
        let mut co_args = vec!["--literal-pathspecs", "checkout-index", "-f", "--"];
        co_args.extend(tracked.iter().map(String::as_str));
        ok &= run_git(repo, &co_args, Duration::from_secs(30)).is_ok();
    }
    for added in &guard.added_paths {
        if tracked.contains(added) {
            continue;
        }
        let full = repo.join(added);
        if full.symlink_metadata().is_ok_and(|m| m.is_file()) && fs::remove_file(&full).is_err() {
            ok = false;
        }
    }
    ok
}

/// 前置 9：脏主仓试合失败时绝不盲目执行 `git merge --abort`（防覆写用户原有改动），
/// 改为只清理 MERGE_* 元数据、重置索引回原 HEAD，并逐字节保活原未保存文件。
pub(super) fn recover_failed_dirty_merge(repo: &Path, guard: &TrialMergeGuard) -> String {
    let git_dir_raw = run_git(repo, &["rev-parse", "--git-dir"], Duration::from_secs(10))
        .unwrap_or_else(|_| ".git".into());
    let git_dir = if Path::new(&git_dir_raw).is_absolute() {
        Path::new(&git_dir_raw).to_path_buf()
    } else {
        repo.join(&git_dir_raw)
    };
    for marker in ["MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "AUTO_MERGE", "ORIG_HEAD"] {
        let _ = fs::remove_file(git_dir.join(marker));
    }
    let mut restored_all = run_git(
        repo,
        &["read-tree", "--reset", &guard.pre_merge_head],
        Duration::from_secs(15),
    )
    .is_ok();
    // 合并失败前可能已把分支内容写进工作区：这些路径与原脏文件不相交，按原 HEAD 还原，
    // 合并新增而原 HEAD 没有的文件删掉，主文件夹不留半截合并内容
    if restored_all && !restore_merge_paths(repo, guard) {
        restored_all = false;
    }
    for snap in &guard.dirty_snapshots {
        let full = repo.join(&snap.rel_path);
        if snap.existed {
            let ok = fs::read(&full)
                .map(|b| sha256_hex(&b) == snap.sha256)
                .unwrap_or(false);
            if !ok {
                if let Some(parent) = full.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                if fs::write(&full, &snap.bytes).is_err() {
                    restored_all = false;
                }
            }
        } else if full.is_file() && fs::remove_file(&full).is_err() {
            restored_all = false;
        }
    }
    if restored_all {
        format!(
            "已安全撤销本次试合状态并完整保留主文件夹原有未保存改动（未执行破坏性 merge --abort，安全快照 {}）",
            &guard.pre_merge_tree[..guard.pre_merge_tree.len().min(8)]
        )
    } else {
        format!(
            "试合回退部分未恢复，请按安全快照 {} 核对主文件夹原有改动",
            &guard.pre_merge_tree[..guard.pre_merge_tree.len().min(8)]
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn git_bin() -> std::path::PathBuf {
        crate::agents::resolve_binary("git").expect("需要 git")
    }

    fn sh(dir: &Path, args: &[&str]) {
        let out = Command::new(git_bin())
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {:?} 失败: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    fn init_repo_with_branch() -> (std::path::PathBuf, String) {
        let dir = std::env::temp_dir().join(format!("ccode-r01-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        sh(&dir, &["init", "-b", "main"]);
        sh(&dir, &["config", "user.email", "r01@test"]);
        sh(&dir, &["config", "user.name", "r01"]);
        sh(&dir, &["config", "core.autocrlf", "false"]);
        fs::write(dir.join("README.md"), "base\n").unwrap();
        fs::write(dir.join(".gitignore"), "ignored_out.txt\n").unwrap();
        sh(&dir, &["add", "README.md", ".gitignore"]);
        sh(&dir, &["commit", "-m", "init"]);

        sh(&dir, &["checkout", "-b", "sub-step"]);
        fs::create_dir_all(dir.join("chapters")).unwrap();
        fs::write(dir.join("chapters/sec2.md"), "new section 2\n").unwrap();
        sh(&dir, &["add", "chapters/sec2.md"]);
        sh(&dir, &["commit", "-m", "add sec2"]);
        let tip = run_git(&dir, &["rev-parse", "HEAD"], Duration::from_secs(10)).unwrap();
        sh(&dir, &["checkout", "main"]);
        (dir, tip)
    }

    #[test]
    fn r01_sub1_staged_changes_in_main_repo_rejected_cleanly() {
        let (dir, tip) = init_repo_with_branch();
        fs::write(dir.join("user_draft.md"), "staged content\n").unwrap();
        sh(&dir, &["add", "user_draft.md"]);

        let plan = plan_dirty_merge(&dir, "main", &tip, &[], false).unwrap();
        match plan {
            DirtyMergePlan::RejectCleanGate(msg) => {
                assert!(msg.contains("暂存区"), "应人话提示暂存区有改动: {msg}");
            }
            other => panic!("暂存区有改动必须退干净门，实际: {other:?}"),
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn r01_sub2_and_sub3_disjoint_dirty_trial_merge_preserves_dirty_bytes_and_blocks_prefix_case_and_ignored() {
        let (dir, tip) = init_repo_with_branch();
        let original = "用户正在主文件夹手写的草稿内容 — 100% 不可丢失\n";
        fs::write(dir.join("user_notes.md"), original).unwrap();

        // 1. 路径前缀 & 大小写碰撞工具单测（含 a vs a/x 与大小写撞车）
        assert!(paths_overlap_or_prefix("chapters", "chapters/sec2.md"));
        assert!(paths_overlap_or_prefix("chapters/sec2.md", "chapters"));
        assert!(paths_overlap_or_prefix("Chapters/Sec2.md", "chapters/sec2.md"));
        assert!(!paths_overlap_or_prefix("user_notes.md", "chapters/sec2.md"));

        assert!(dirty_merge_eligible(&dir, "main", &tip, &[], false));
        assert!(!dirty_merge_eligible(&dir, "main", &tip, &[], true));
        assert!(!dirty_merge_eligible(&dir, "main", &tip, &["user_notes.md".into()], false));
        assert_eq!(fs::read_to_string(dir.join("user_notes.md")).unwrap(), original);

        // 2. 主对话可写轮进行中 → 禁合并
        let blocked_turn = plan_dirty_merge(&dir, "main", &tip, &[], true).unwrap();
        assert!(matches!(blocked_turn, DirtyMergePlan::RejectCleanGate(m) if m.contains("等这一轮结束")));

        // 3. 交付写回路径与脏文件撞车 → 退干净门
        let blocked_deliv = plan_dirty_merge(&dir, "main", &tip, &["user_notes.md".into()], false).unwrap();
        assert!(matches!(blocked_deliv, DirtyMergePlan::RejectCleanGate(_)));

        // 4. 九条前置全过 → 安全试合成功，且原脏文件字节丝毫不损
        let plan = plan_dirty_merge(&dir, "main", &tip, &[], false).unwrap();
        let guard = match plan {
            DirtyMergePlan::SafeTrialMerge(g) => g,
            other => panic!("不相交脏文件应允许安全试合，实际: {other:?}"),
        };
        reverify_before_merge(&dir, &guard).unwrap();
        sh(&dir, &["-c", "commit.gpgsign=false", "merge", "--no-ff", &tip]);
        verify_dirty_files_intact(&dir, &guard).unwrap();

        assert_eq!(fs::read_to_string(dir.join("user_notes.md")).unwrap(), original);
        assert_eq!(fs::read_to_string(dir.join("chapters/sec2.md")).unwrap(), "new section 2\n");

        // 5. 新增路径撞主仓 gitignored 已有文件 → 退干净门绝不覆盖
        sh(&dir, &["checkout", "-b", "add-ignored"]);
        fs::write(dir.join("ignored_out.txt"), "branch version\n").unwrap();
        sh(&dir, &["add", "-f", "ignored_out.txt"]);
        sh(&dir, &["commit", "-m", "add ignored file"]);
        let tip2 = run_git(&dir, &["rev-parse", "HEAD"], Duration::from_secs(10)).unwrap();
        sh(&dir, &["checkout", "main"]);
        fs::write(dir.join("ignored_out.txt"), "local derived artifact\n").unwrap();

        let blocked_ign = plan_dirty_merge(&dir, "main", &tip2, &[], false).unwrap();
        match blocked_ign {
            DirtyMergePlan::RejectCleanGate(msg) => {
                assert!(msg.contains("已存在"), "应拦截覆盖 gitignored 已有文件: {msg}");
            }
            other => panic!("新增文件撞主仓已有磁盘文件必须退干净门，实际: {other:?}"),
        }
        assert_eq!(fs::read_to_string(dir.join("ignored_out.txt")).unwrap(), "local derived artifact\n");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn r01_sub4_failed_dirty_merge_recovery_never_clobbers_user_dirty_edits() {
        let (dir, tip) = init_repo_with_branch();
        let precious = "用户尚未提交的关键实验记录 42.7%\n";
        fs::write(dir.join("README.md"), precious).unwrap();

        // 构造一个已落盘快照的 guard，模拟试合中途异常留下 MERGE_HEAD 且 README 被意外改写
        let guard = TrialMergeGuard {
            pre_merge_head: run_git(&dir, &["rev-parse", "HEAD"], Duration::from_secs(10)).unwrap(),
            pre_merge_tree: crate::turn_checkpoints::capture_git(&dir).unwrap().0,
            dirty_snapshots: snapshot_dirty_files(&dir, &["README.md".into()]).unwrap(),
            merge_paths: vec![".gitignore".into(), "chapters/sec2.md".into()],
            added_paths: vec!["chapters/sec2.md".into()],
        };
        let git_dir = dir.join(".git");
        fs::write(git_dir.join("MERGE_HEAD"), format!("{tip}\n")).unwrap();
        fs::write(dir.join("README.md"), "corrupted during failed merge\n").unwrap();
        // 合并中途已写进工作区的分支内容：改过的已跟踪文件与新增文件
        fs::write(dir.join(".gitignore"), "half merged\n").unwrap();
        fs::create_dir_all(dir.join("chapters")).unwrap();
        fs::write(dir.join("chapters/sec2.md"), "new section 2\n").unwrap();

        let note = recover_failed_dirty_merge(&dir, &guard);
        assert!(note.contains("未执行破坏性 merge --abort"), "{note}");
        assert!(!git_dir.join("MERGE_HEAD").exists(), "MERGE_HEAD 应已清理");
        assert_eq!(
            fs::read_to_string(dir.join("README.md")).unwrap(),
            precious,
            "失败恢复绝不得丢失用户原有未保存修改"
        );
        assert_eq!(
            fs::read_to_string(dir.join(".gitignore")).unwrap(),
            "ignored_out.txt\n",
            "合并写进工作区的已跟踪文件应还原为原 HEAD"
        );
        assert!(!dir.join("chapters/sec2.md").exists(), "合并新增的文件应删掉");
        let _ = fs::remove_dir_all(&dir);
    }
}
