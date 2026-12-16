//! 应用数据与本机占用统计、可再生缓存安全清理与研究历史分项盘点（自 `settings.rs` 拆出，R30 / V30A / V30B）。
//!
//! 红线：
//! 1. 默认一键清缓存只清理可再生临时目录 `tmp`（自动跳过未发送草稿仍在引用的附件路径），绝不触碰侧聊（`aside-threads`）、
//!    回退点（`checkpoints`）与已固定会话备份（`snapshots`）。
//! 2. 扫描不完整（超出条目预算或子目录读取失败）、文件被占用或移入系统回收站失败时，如实返回 `blocked / partial`，
//!    绝不虚报已释放字节、绝不扩大清理范围、绝不降级为永久硬删除。
//! 3. 清理动作通过可注入 `trash_fn` 解耦，单元测试全程在系统临时目录注入隔离回收桩，零触碰操作系统真实回收站。

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

/// 应用数据占用（设置页「数据与存储」）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageEntryDto {
    /// 展示名（app.db / 技能库 / 会话快照 …）
    pub label: String,
    /// 绝对路径（前端只展示与「打开目录」，不参与任何写操作）
    pub path: String,
    pub bytes: u64,
    pub exists: bool,
    /// 可清理（快照与缓存可单项清理；profiles/keys/app.db 一律 false）
    pub clearable: bool,
    /// 清理用的条目键（= 配置目录下的相对名；工作副本为 `~worktrees` / `~workspaces`）
    pub id: String,
    /// 目录太大达到预算上限或子目录读取失败：bytes 是下限，前端显示「≥」
    pub approx: bool,
    /// 归属：config = Mesa 配置目录；home = 当前家目录工作副本；home-old = 旧家目录遗留工作副本
    pub root: String,
    /// 分类：cache（可再生缓存）/ history（研究与对话历史，默认批清不触碰）/ core / workspace
    #[serde(default)]
    pub category: String,
    /// 用途与清理影响说明
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purpose: Option<String>,
    /// 回收站还原路径提示
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_hint: Option<String>,
    /// 最近更新时间（YYYY-MM-DD HH:MM）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_modified: Option<String>,
    /// 条目计数（侧聊文件数 / 检查点数 / 固定快照数）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_count: Option<usize>,
    /// 关联项目、会话主题或 Agent 摘要（上限 8 条）
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub projects: Vec<String>,
    /// 扫描期间遇到的读取异常说明
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scan_error: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StorageClearResultDto {
    pub id: String,
    /// `"cleared"` | `"partial"` | `"blocked"`
    pub status: String,
    pub moved_count: usize,
    pub freed_bytes: u64,
    pub skipped_protected_count: usize,
    pub failed_count: usize,
    pub scan_incomplete: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OrphanWorktreeDto {
    pub path: String,
    pub label: String,
    pub bytes: u64,
    pub approx: bool,
    pub reason: String,
}

/// 可单项清理条目白名单（clear_storage_entry 只认这里的相对名，防前端传任意路径）。
/// 注意：其中仅 `tmp` 属于默认一键缓存清理；`aside-threads` / `checkpoints` / `snapshots` 属于研究与对话历史，仅限用户逐项显式确认。
pub(crate) const CLEARABLE_STORAGE: [&str; 4] = ["snapshots", "tmp", "checkpoints", "aside-threads"];
const DEFAULT_SCAN_BUDGET: u32 = 20_000;

struct DirScanStats {
    bytes: u64,
    io_error: bool,
    latest_mtime_secs: Option<i64>,
}

fn scan_dir_stats(path: &Path, budget: &mut u32) -> DirScanStats {
    if *budget == 0 {
        return DirScanStats {
            bytes: 0,
            io_error: false,
            latest_mtime_secs: None,
        };
    }
    let meta = match std::fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(_) => {
            return DirScanStats {
                bytes: 0,
                io_error: true,
                latest_mtime_secs: None,
            };
        }
    };
    let self_mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64);
    if meta.is_file() {
        *budget = budget.saturating_sub(1);
        return DirScanStats {
            bytes: meta.len(),
            io_error: false,
            latest_mtime_secs: self_mtime,
        };
    }
    if meta.is_symlink() || !meta.is_dir() {
        return DirScanStats {
            bytes: 0,
            io_error: false,
            latest_mtime_secs: None,
        };
    }
    let rd = match std::fs::read_dir(path) {
        Ok(r) => r,
        Err(_) => {
            return DirScanStats {
                bytes: 0,
                io_error: true,
                latest_mtime_secs: self_mtime,
            };
        }
    };
    let mut total = 0u64;
    let mut io_error = false;
    let mut latest = self_mtime;
    for entry_res in rd {
        if *budget == 0 {
            break;
        }
        match entry_res {
            Ok(e) => {
                let sub = scan_dir_stats(&e.path(), budget);
                total = total.saturating_add(sub.bytes);
                if sub.io_error {
                    io_error = true;
                }
                if let Some(ts) = sub.latest_mtime_secs {
                    latest = Some(latest.map_or(ts, |cur| cur.max(ts)));
                }
            }
            Err(_) => {
                io_error = true;
            }
        }
    }
    DirScanStats {
        bytes: total,
        io_error,
        latest_mtime_secs: latest,
    }
}

fn format_epoch_date(secs: i64) -> Option<String> {
    DateTime::<Utc>::from_timestamp(secs, 0).map(|dt| dt.format("%Y-%m-%d %H:%M UTC").to_string())
}

fn short_project_name(raw_cwd: &str) -> Option<String> {
    let clean = raw_cwd.trim().trim_end_matches(['/', '\\']);
    if clean.is_empty() {
        return None;
    }
    let tail = clean
        .rsplit(['/', '\\'])
        .find(|seg| !seg.is_empty())
        .unwrap_or(clean);
    Some(tail.to_string())
}

fn inspect_history_metadata(id: &str, dir: &Path) -> (Option<usize>, Vec<String>) {
    if !dir.is_dir() {
        return (Some(0), Vec::new());
    }
    match id {
        "aside-threads" => {
            let Ok(rd) = std::fs::read_dir(dir) else {
                return (None, Vec::new());
            };
            let mut thread_count = 0usize;
            let mut titles = BTreeSet::new();
            for entry in rd.flatten() {
                let p = entry.path();
                if p.extension().and_then(|e| e.to_str()) != Some("json") {
                    continue;
                }
                if let Ok(raw) = std::fs::read_to_string(&p) {
                    if let Ok(arr) = serde_json::from_str::<Vec<serde_json::Value>>(&raw) {
                        if arr.is_empty() {
                            continue;
                        }
                        thread_count += arr.len();
                        for item in arr {
                            if titles.len() >= 6 {
                                break;
                            }
                            if let Some(t) = item
                                .get("title")
                                .and_then(|v| v.as_str())
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                            {
                                titles.insert(t.chars().take(32).collect::<String>());
                            }
                        }
                    }
                }
            }
            (Some(thread_count), titles.into_iter().take(6).collect())
        }
        "checkpoints" => {
            let Ok(rd) = std::fs::read_dir(dir) else {
                return (None, Vec::new());
            };
            let mut cp_count = 0usize;
            let mut projects = BTreeSet::new();
            for entry in rd.flatten() {
                let bucket = entry.path();
                let name = entry.file_name().to_string_lossy().into_owned();
                if !bucket.is_dir() || name.starts_with('_') {
                    continue;
                }
                let manifest = bucket.join("manifest.json");
                if let Ok(raw) = std::fs::read_to_string(&manifest) {
                    if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                        if let Some(records) = val.get("records").and_then(|v| v.as_array()) {
                            cp_count += records.len();
                            for rec in records {
                                if projects.len() >= 8 {
                                    break;
                                }
                                if let Some(cwd) = rec.get("cwd").and_then(|v| v.as_str()) {
                                    if let Some(short) = short_project_name(cwd) {
                                        projects.insert(short);
                                    }
                                }
                            }
                        }
                    }
                }
            }
            (Some(cp_count), projects.into_iter().take(8).collect())
        }
        "snapshots" => {
            let Ok(rd) = std::fs::read_dir(dir) else {
                return (None, Vec::new());
            };
            let mut snap_count = 0usize;
            let mut agents = Vec::new();
            for entry in rd.flatten() {
                let sub = entry.path();
                if !sub.is_dir() {
                    continue;
                }
                let agent_name = entry.file_name().to_string_lossy().into_owned();
                let count = std::fs::read_dir(&sub)
                    .ok()
                    .map(|iter| {
                        iter.flatten()
                            .filter(|f| f.path().is_file())
                            .count()
                    })
                    .unwrap_or(0);
                if count > 0 {
                    snap_count += count;
                    if agents.len() < 8 {
                        agents.push(format!("{agent_name} ({count})"));
                    }
                }
            }
            (Some(snap_count), agents)
        }
        "tmp" => {
            let count = std::fs::read_dir(dir)
                .ok()
                .map(|iter| iter.flatten().count())
                .unwrap_or(0);
            (Some(count), Vec::new())
        }
        _ => (None, Vec::new()),
    }
}

fn entry_purpose_and_category(id: &str, root: &str) -> (&'static str, Option<&'static str>) {
    if root != "config" {
        return ("workspace", None);
    }
    match id {
        "tmp" => (
            "cache",
            Some("剪贴板粘贴图、随手抓屏图片与文档预览临时缓存（默认一键清缓存仅清理此项，且自动保留未发送草稿仍在引用的附件）"),
        ),
        "aside-threads" => (
            "history",
            Some("各会话右侧「侧边对话」本地研究讨论与选区追问记录；清理后无法回看尚未带回主对话或审阅的侧聊内容"),
        ),
        "checkpoints" => (
            "history",
            Some("每轮提问前自动记录的工作区文件回退点与恢复前备份；清理后历史气泡无法再点「回退到此步」，不影响当前项目文件"),
        ),
        "snapshots" => (
            "history",
            Some("固定（pin）会话时保存的本地备份；当原 CLI 会话已被外部清理时，这是对话列表继续读取该会话的唯一副本"),
        ),
        _ => ("core", None),
    }
}

pub(crate) fn app_storage_usage_in(
    config_root: &Path,
    homes: &[PathBuf],
    scan_budget: u32,
) -> Vec<StorageEntryDto> {
    let items: [(&str, &str, bool); 10] = [
        ("会话索引与用量（app.db）", "app.db", false),
        ("配置（profiles.json）", "profiles.json", false),
        ("技能库", "skills", false),
        ("会话快照（pin 保留的）", "snapshots", true),
        ("临时截图与预览缓存", "tmp", true),
        ("对话回退检查点", "checkpoints", true),
        ("侧边对话记录", "aside-threads", true),
        ("配置改写备份", "backups", false),
        ("Codex 模型目录", "catalogs", false),
        ("定时冻结证据与恢复备份", "watch-reviews", false),
    ];
    let mut out = Vec::new();
    for (label, rel, clearable) in items {
        out.push(build_storage_entry(
            label,
            config_root.join(rel),
            rel,
            clearable,
            "config",
            scan_budget,
        ));
    }
    for (idx, home_root) in homes.iter().enumerate() {
        let (root, tag) = if idx == 0 {
            ("home", "")
        } else {
            ("home-old", "old-")
        };
        if idx > 0 && !home_root.exists() {
            continue;
        }
        for (label, dir) in [
            ("编程工作树", "worktrees"),
            ("科研工作副本", "workspaces"),
            ("定时隔离树", "watch-worktrees"),
        ] {
            let path = home_root.join(dir);
            if idx > 0 && !path.exists() {
                continue;
            }
            out.push(build_storage_entry(
                label,
                path,
                &format!("~{tag}{dir}"),
                false,
                root,
                scan_budget,
            ));
        }
    }
    out
}

pub(crate) fn app_storage_usage_sync() -> Result<Vec<StorageEntryDto>, String> {
    let root = crate::storage::config_root().ok_or("无法确定平台配置目录")?;
    let homes = crate::ccode_home::all_roots();
    Ok(app_storage_usage_in(&root, &homes, DEFAULT_SCAN_BUDGET))
}

fn build_storage_entry(
    label: &str,
    path: PathBuf,
    id: &str,
    clearable: bool,
    root: &str,
    scan_budget: u32,
) -> StorageEntryDto {
    let exists = path.exists();
    let mut budget = scan_budget;
    let stats = if exists {
        scan_dir_stats(&path, &mut budget)
    } else {
        DirScanStats {
            bytes: 0,
            io_error: false,
            latest_mtime_secs: None,
        }
    };
    let approx = exists && (budget == 0 || stats.io_error);
    let (category, purpose) = entry_purpose_and_category(id, root);
    let (item_count, projects) = if exists && matches!(category, "cache" | "history") {
        inspect_history_metadata(id, &path)
    } else {
        (None, Vec::new())
    };
    let path_str = path.to_string_lossy().to_string();
    let recovery_hint = clearable.then(|| {
        format!("移入系统回收站后，可将对应文件夹拖回原路径恢复：{path_str}")
    });
    StorageEntryDto {
        label: label.to_string(),
        path: path_str,
        bytes: stats.bytes,
        exists,
        clearable,
        id: id.to_string(),
        approx,
        root: root.to_string(),
        category: category.to_string(),
        purpose: purpose.map(str::to_string),
        recovery_hint,
        latest_modified: stats.latest_mtime_secs.and_then(format_epoch_date),
        item_count,
        projects,
        scan_error: stats
            .io_error
            .then(|| "部分子目录无法读取，占用统计不完整".to_string()),
    }
}

fn is_path_protected(candidate: &Path, protected_paths: &[String]) -> bool {
    let cand_str = candidate.to_string_lossy();
    protected_paths.iter().any(|raw| {
        let p = raw.trim();
        !p.is_empty()
            && (crate::paths::same_path(p, &cand_str)
                || crate::paths::path_within(p, &cand_str)
                || crate::paths::path_within(&cand_str, p))
    })
}

pub(crate) fn clear_storage_entry_in<F>(
    config_root: &Path,
    id: &str,
    protected_paths: &[String],
    scan_budget: u32,
    mut trash_fn: F,
) -> Result<StorageClearResultDto, String>
where
    F: FnMut(&Path) -> Result<(), String>,
{
    if !CLEARABLE_STORAGE.contains(&id) {
        return Err(format!("这一项不能在这里清理：{id}"));
    }
    let path = config_root.join(id);
    if !path.exists() {
        return Ok(StorageClearResultDto {
            id: id.to_string(),
            status: "cleared".into(),
            moved_count: 0,
            freed_bytes: 0,
            skipped_protected_count: 0,
            failed_count: 0,
            scan_incomplete: false,
            message: "目录为空，无需清理".into(),
        });
    }

    let mut budget = scan_budget;
    let pre = scan_dir_stats(&path, &mut budget);
    if budget == 0 || pre.io_error {
        return Ok(StorageClearResultDto {
            id: id.to_string(),
            status: "blocked".into(),
            moved_count: 0,
            freed_bytes: 0,
            skipped_protected_count: 0,
            failed_count: 0,
            scan_incomplete: true,
            message: "目录扫描不完整（包含无法读取的子项或超出单次核验上限），已停止清理，未释放任何空间".into(),
        });
    }

    if id == "tmp" {
        let rd = match std::fs::read_dir(&path) {
            Ok(r) => r,
            Err(e) => {
                return Ok(StorageClearResultDto {
                    id: id.to_string(),
                    status: "blocked".into(),
                    moved_count: 0,
                    freed_bytes: 0,
                    skipped_protected_count: 0,
                    failed_count: 1,
                    scan_incomplete: true,
                    message: format!("读取临时缓存目录失败，未释放空间：{e}"),
                });
            }
        };

        let mut moved_count = 0usize;
        let mut freed_bytes = 0u64;
        let mut skipped_protected_count = 0usize;
        let mut failed_count = 0usize;
        let mut last_err = String::new();

        for entry_res in rd {
            let entry = match entry_res {
                Ok(e) => e,
                Err(e) => {
                    failed_count += 1;
                    last_err = e.to_string();
                    continue;
                }
            };
            let child = entry.path();
            if is_path_protected(&child, protected_paths) {
                skipped_protected_count += 1;
                continue;
            }
            let mut child_budget = DEFAULT_SCAN_BUDGET;
            let child_stats = scan_dir_stats(&child, &mut child_budget);
            if child_budget == 0 || child_stats.io_error {
                failed_count += 1;
                last_err = "子项扫描不完整".into();
                continue;
            }
            match trash_fn(&child) {
                Ok(()) => {
                    moved_count += 1;
                    freed_bytes = freed_bytes.saturating_add(child_stats.bytes);
                }
                Err(err) => {
                    failed_count += 1;
                    last_err = err;
                }
            }
        }
        let _ = std::fs::create_dir_all(&path);
        let status = if failed_count > 0 && moved_count == 0 {
            "blocked"
        } else if failed_count > 0 || skipped_protected_count > 0 {
            "partial"
        } else {
            "cleared"
        };
        let message = match status {
            "blocked" => format!("临时缓存文件被占用或移入回收站失败，未释放空间：{last_err}"),
            "partial" => {
                let mut notes = Vec::new();
                if skipped_protected_count > 0 {
                    notes.push(format!("已自动保留 {skipped_protected_count} 个未发送草稿正在引用的附件"));
                }
                if failed_count > 0 {
                    notes.push(format!("{failed_count} 个文件被占用或移入回收站失败（原文件保留未删）"));
                }
                format!("已移入回收站 {moved_count} 项（{}）", notes.join("；"))
            }
            _ => format!("已将 {moved_count} 项可再生临时缓存移入系统回收站"),
        };
        return Ok(StorageClearResultDto {
            id: id.to_string(),
            status: status.into(),
            moved_count,
            freed_bytes,
            skipped_protected_count,
            failed_count,
            scan_incomplete: false,
            message,
        });
    }

    // 研究与对话历史单项清理（aside-threads / checkpoints / snapshots）：整目录移入回收站后重建空目录
    match trash_fn(&path) {
        Ok(()) => {
            std::fs::create_dir_all(&path)
                .map_err(|e| format!("已移入回收站，但重建空目录失败: {e}"))?;
            Ok(StorageClearResultDto {
                id: id.to_string(),
                status: "cleared".into(),
                moved_count: 1,
                freed_bytes: pre.bytes,
                skipped_protected_count: 0,
                failed_count: 0,
                scan_incomplete: false,
                message: "已移入系统回收站（可从回收站拖回原路径恢复）".into(),
            })
        }
        Err(err) => Ok(StorageClearResultDto {
            id: id.to_string(),
            status: "blocked".into(),
            moved_count: 0,
            freed_bytes: 0,
            skipped_protected_count: 0,
            failed_count: 1,
            scan_incomplete: false,
            message: format!("移入回收站失败（可能正被占用），未删除原文件、未释放空间：{err}"),
        }),
    }
}

pub(crate) fn clear_storage_entry_sync(
    id: &str,
    protected_paths: Option<Vec<String>>,
) -> Result<StorageClearResultDto, String> {
    let root = crate::storage::config_root().ok_or("无法确定平台配置目录")?;
    let _lock = crate::storage::config_lock(&format!("storage-clear-{id}"))?;
    let protected = protected_paths.unwrap_or_default();
    clear_storage_entry_in(&root, id, &protected, DEFAULT_SCAN_BUDGET, |target| {
        crate::projects::trash_delete_retry(target, "应用数据目录")
    })
}

/// 严格判定一个目录是否为「已失效的孤儿 git worktree」
pub(crate) fn orphan_worktree_reason(dir: &Path) -> Option<String> {
    let dot_git = dir.join(".git");
    let meta = std::fs::symlink_metadata(&dot_git).ok()?;
    if !meta.is_file() {
        return None;
    }
    let content = std::fs::read_to_string(&dot_git).ok()?;
    let first = content.lines().next()?.trim();
    let target_raw = first.strip_prefix("gitdir:")?.trim();
    if target_raw.is_empty() {
        return None;
    }
    let target = if Path::new(target_raw).is_absolute() {
        PathBuf::from(target_raw)
    } else {
        dir.join(target_raw)
    };
    if target.exists() {
        return None;
    }
    Some("原仓库或工作树元数据已不存在".to_string())
}

pub(crate) fn scan_orphan_worktrees_in(roots: &[PathBuf]) -> Vec<OrphanWorktreeDto> {
    let mut found = Vec::new();
    for home_root in roots {
        for sub in ["worktrees", "watch-worktrees"] {
            let base = home_root.join(sub);
            let Ok(repos) = std::fs::read_dir(&base) else {
                continue;
            };
            for repo_entry in repos.flatten() {
                let repo_dir = repo_entry.path();
                if !repo_dir.is_dir() {
                    continue;
                }
                let Ok(wts) = std::fs::read_dir(&repo_dir) else {
                    continue;
                };
                for wt_entry in wts.flatten() {
                    let wt_dir = wt_entry.path();
                    if !wt_dir.is_dir() {
                        continue;
                    }
                    let Some(reason) = orphan_worktree_reason(&wt_dir) else {
                        continue;
                    };
                    let mut budget = 10_000u32;
                    let stats = scan_dir_stats(&wt_dir, &mut budget);
                    let repo_name = repo_dir
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("");
                    let wt_name = wt_dir
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("");
                    let label = if repo_name.is_empty() {
                        wt_name.to_string()
                    } else {
                        format!("{repo_name}/{wt_name}")
                    };
                    found.push(OrphanWorktreeDto {
                        path: wt_dir.to_string_lossy().to_string(),
                        label,
                        bytes: stats.bytes,
                        approx: budget == 0 || stats.io_error,
                        reason,
                    });
                }
            }
        }
    }
    found.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.label.cmp(&b.label)));
    found
}

pub(crate) fn prune_orphan_worktrees_sync(paths: Vec<String>) -> Result<usize, String> {
    let roots = crate::ccode_home::all_roots();
    let allowed_bases: Vec<PathBuf> = roots
        .iter()
        .flat_map(|r| [r.join("worktrees"), r.join("watch-worktrees")])
        .collect();
    let mut removed = 0usize;
    for raw in paths {
        let p = PathBuf::from(raw.trim());
        if !p.is_dir() {
            continue;
        }
        let in_allowed = allowed_bases
            .iter()
            .any(|base| crate::paths::path_within_path(&p, base));
        if !in_allowed {
            return Err(format!("拒绝清理隔离目录之外的路径：{}", p.display()));
        }
        if orphan_worktree_reason(&p).is_none() {
            continue;
        }
        crate::projects::trash_delete_retry(&p, "失效工作树")?;
        removed += 1;
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn orphan_worktree_scanner_only_flags_dangling_gitdir() {
        let root = std::env::temp_dir().join(format!("ccode-orphan-wt-{}", uuid::Uuid::new_v4()));
        let alive_meta = root.join("real-repo/.git/worktrees/wt-alive");
        fs::create_dir_all(&alive_meta).unwrap();

        let wt_alive = root.join("ccode/worktrees/demo/wt-alive");
        fs::create_dir_all(&wt_alive).unwrap();
        fs::write(
            wt_alive.join(".git"),
            format!("gitdir: {}\n", alive_meta.display()),
        )
        .unwrap();

        let wt_dead = root.join("ccode/worktrees/demo/wt-dead");
        fs::create_dir_all(&wt_dead).unwrap();
        fs::write(wt_dead.join("note.txt"), "hello world").unwrap();
        fs::write(
            wt_dead.join(".git"),
            format!("gitdir: {}\n", root.join("deleted-repo/.git/worktrees/wt-dead").display()),
        )
        .unwrap();

        let regular = root.join("ccode/worktrees/demo/not-git");
        fs::create_dir_all(&regular).unwrap();

        let hits = scan_orphan_worktrees_in(&[root.join("ccode")]);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].label, "demo/wt-dead");
        assert!(hits[0].bytes > 0);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn r30_v30a_bulk_tmp_clean_preserves_draft_attachments_aside_threads_checkpoints_and_pinned_snapshots() {
        let base = std::env::temp_dir().join(format!("ccode-r30-v30a-{}", uuid::Uuid::new_v4()));
        let cfg = base.join("ccode");
        let fake_recycle = base.join("fake-recycle-bin");
        fs::create_dir_all(&cfg).unwrap();
        fs::create_dir_all(&fake_recycle).unwrap();

        // 1. 临时缓存：1 张草稿引用中的图片 + 1 张可安全清理的旧截图
        let tmp_dir = cfg.join("tmp");
        fs::create_dir_all(&tmp_dir).unwrap();
        let active_draft_img = tmp_dir.join("paste-active-draft.png");
        let stale_cache_img = tmp_dir.join("paste-old-preview.png");
        fs::write(&active_draft_img, vec![1u8; 320]).unwrap();
        fs::write(&stale_cache_img, vec![2u8; 780]).unwrap();

        // 2. 未带回的侧边对话（aside-threads）
        let aside_dir = cfg.join("aside-threads");
        fs::create_dir_all(&aside_dir).unwrap();
        fs::write(
            aside_dir.join("0123456789abcdef01234567.json"),
            r#"[{"id":"th-1","title":"HER 催化剂对比未带回讨论","turns":[{"id":"t1","question":"问","answer":"答","how":"copy"}]}]"#,
        )
        .unwrap();

        // 3. 回退检查点（checkpoints）
        let cp_bucket = cfg.join("checkpoints/fedcba9876543210fedcba98");
        fs::create_dir_all(&cp_bucket).unwrap();
        fs::write(
            cp_bucket.join("manifest.json"),
            r#"{"records":[{"id":"cp-1","sessionKey":"s1","turnIndex":0,"label":"初稿","cwd":"/projects/her-paper","kind":"fs","createdAtMs":1765800000000,"fileCount":2}]}"#,
        )
        .unwrap();

        // 4. 已固定（pin）会话快照（snapshots）
        let snap_dir = cfg.join("snapshots/claude-code");
        fs::create_dir_all(&snap_dir).unwrap();
        fs::write(snap_dir.join("sess-pinned-1.jsonl"), "{\"role\":\"user\"}\n").unwrap();

        // 盘点：研究历史三项独立带出关联项目/条数、用途与还原路径
        let usage = app_storage_usage_in(&cfg, &[], DEFAULT_SCAN_BUDGET);
        let aside_entry = usage.iter().find(|e| e.id == "aside-threads").unwrap();
        assert_eq!(aside_entry.category, "history");
        assert_eq!(aside_entry.item_count, Some(1));
        assert!(aside_entry.projects.iter().any(|p| p.contains("HER 催化剂对比")));
        assert!(aside_entry.recovery_hint.as_deref().unwrap_or("").contains("aside-threads"));

        let cp_entry = usage.iter().find(|e| e.id == "checkpoints").unwrap();
        assert_eq!(cp_entry.category, "history");
        assert_eq!(cp_entry.item_count, Some(1));
        assert_eq!(cp_entry.projects, vec!["her-paper".to_string()]);

        let snap_entry = usage.iter().find(|e| e.id == "snapshots").unwrap();
        assert_eq!(snap_entry.category, "history");
        assert_eq!(snap_entry.item_count, Some(1));
        assert_eq!(snap_entry.projects, vec!["claude-code (1)".to_string()]);

        // 执行默认一键缓存清理（仅传 id="tmp"，附带活跃草稿引用路径，使用本地隔离回收桩、零触系统回收站）
        let mut trashed: Vec<PathBuf> = Vec::new();
        let res = clear_storage_entry_in(
            &cfg,
            "tmp",
            &[active_draft_img.to_string_lossy().to_string()],
            DEFAULT_SCAN_BUDGET,
            |target| {
                let dst = fake_recycle.join(target.file_name().unwrap());
                fs::rename(target, dst).map_err(|e| e.to_string())?;
                trashed.push(target.to_path_buf());
                Ok(())
            },
        )
        .unwrap();

        assert_eq!(res.status, "partial");
        assert_eq!(res.moved_count, 1);
        assert_eq!(res.freed_bytes, 780);
        assert_eq!(res.skipped_protected_count, 1);
        assert_eq!(res.failed_count, 0);

        // 模拟重启后核对：草稿引用图片、未带回侧聊、回退检查点、已固定会话快照全部完好可用
        assert!(active_draft_img.is_file(), "未发送草稿引用的粘贴图必须保留");
        assert!(!stale_cache_img.exists(), "未被引用的过期临时图片应已移入隔离回收目录");
        assert!(fake_recycle.join("paste-old-preview.png").is_file());
        assert!(aside_dir.join("0123456789abcdef01234567.json").is_file(), "未带回侧聊不得被清走");
        assert!(cp_bucket.join("manifest.json").is_file(), "回退检查点不得被清走");
        assert!(snap_dir.join("sess-pinned-1.jsonl").is_file(), "pin 会话快照不得被清走");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn r30_v30b_incomplete_scan_or_locked_move_never_claims_freed_never_expands_or_permanently_deletes() {
        let base = std::env::temp_dir().join(format!("ccode-r30-v30b-{}", uuid::Uuid::new_v4()));
        let cfg = base.join("ccode");
        let tmp_dir = cfg.join("tmp");
        let cp_dir = cfg.join("checkpoints");
        fs::create_dir_all(&tmp_dir).unwrap();
        fs::create_dir_all(&cp_dir).unwrap();
        let f1 = tmp_dir.join("a.png");
        let f2 = tmp_dir.join("b.png");
        fs::write(&f1, vec![9u8; 500]).unwrap();
        fs::write(&f2, vec![9u8; 600]).unwrap();
        fs::write(cp_dir.join("cp.json"), "{}").unwrap();

        // 1. 模拟扫描不完整（预算仅够 1 个文件）：立即中止，freed_bytes = 0，trash_fn 调用次数为 0
        let mut trash_calls = 0usize;
        let incomplete = clear_storage_entry_in(&cfg, "tmp", &[], 1, |_p| {
            trash_calls += 1;
            Ok(())
        })
        .unwrap();
        assert_eq!(incomplete.status, "blocked");
        assert!(incomplete.scan_incomplete);
        assert_eq!(incomplete.freed_bytes, 0);
        assert_eq!(trash_calls, 0);
        assert!(f1.is_file() && f2.is_file());

        // 2. 模拟文件被占用 / 移入回收站失败：不声称已释放，不降级永久删除，更不扩大到其他目录
        let locked_tmp = clear_storage_entry_in(&cfg, "tmp", &[], DEFAULT_SCAN_BUDGET, |_p| {
            Err("文件正被另一进程占用".into())
        })
        .unwrap();
        assert_eq!(locked_tmp.status, "blocked");
        assert_eq!(locked_tmp.freed_bytes, 0);
        assert_eq!(locked_tmp.moved_count, 0);
        assert_eq!(locked_tmp.failed_count, 2);
        assert!(f1.is_file() && f2.is_file(), "移动失败时严禁降级为永久硬删除");
        assert!(cp_dir.join("cp.json").is_file(), "严禁扩大清理范围");

        // 3. 单项清理研究历史遇到占用失败同样 freed_bytes = 0 且原文件完好
        let locked_cp = clear_storage_entry_in(&cfg, "checkpoints", &[], DEFAULT_SCAN_BUDGET, |_p| {
            Err("回收站不可用".into())
        })
        .unwrap();
        assert_eq!(locked_cp.status, "blocked");
        assert_eq!(locked_cp.freed_bytes, 0);
        assert!(cp_dir.join("cp.json").is_file());

        let _ = fs::remove_dir_all(&base);
    }
}
