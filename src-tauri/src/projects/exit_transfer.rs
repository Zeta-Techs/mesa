//! 项目归档、退出分层管理、受控复制与跨盘安全移动（R09 / V09A / V09B）。
//!
//! 跨机移交导出与「先试读」导入见姐妹模块 `transfer_bundle.rs`。

use super::lifecycle::{
    load_registered_dto, mint_fresh_project_id_at, register_with_policy_at, relocate_project_in,
};
use super::transfer_bundle::TransferExternalRefDto;
use super::{
    canonical_key, cleanup_project_db_traces, cleanup_records_for_missing_dir, config_path, db,
    guard_project_dir, is_registered_at, list_projects_in, read_config_at, remove_project_at,
    task_cards_at, with_project_toml_header, ProjectDto,
};
use rusqlite::{params, Connection};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

pub(super) const SKIP_SCAN_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "__pycache__",
    ".venv",
    "venv",
    ".quarto",
    ".next",
    "dist",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectExitInspectionDto {
    pub canonical_path: String,
    pub project_id: String,
    pub is_archived: bool,
    pub archived_at: Option<String>,
    pub active_runs: Vec<String>,
    pub enabled_schedules: Vec<String>,
    pub paused_schedules: Vec<String>,
    pub nested_projects: Vec<String>,
    pub sync_folder_kind: Option<String>,
    pub external_links: Vec<String>,
    pub undelivered_workspaces: Vec<String>,
    pub estimated_file_count: usize,
    pub estimated_bytes: u64,
    pub tool_dependencies: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectArchiveReceiptDto {
    pub project: ProjectDto,
    pub active_runs_kept: Vec<String>,
    pub paused_schedule_names: Vec<String>,
    pub kept_paused_schedule_names: Vec<String>,
    pub schedule_resume_note: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCopyReceiptDto {
    pub project: ProjectDto,
    pub copied_files: usize,
    pub copied_bytes: u64,
    pub excluded_items: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMoveReceiptDto {
    pub project: ProjectDto,
    pub verified_files: usize,
    pub verified_bytes: u64,
    pub used_copy_verify: bool,
    pub relocated_schedules: usize,
    pub source_cleanup_warning: Option<String>,
    pub schedule_migration_error: Option<String>,
}

pub(crate) fn detect_sync_folder_kind(path: &str) -> Option<String> {
    let lower = path.to_ascii_lowercase();
    for (needle, label) in [
        ("onedrive", "OneDrive 同步目录"),
        ("icloud", "iCloud 云盘目录"),
        ("mobile documents", "iCloud 云盘目录"),
        ("dropbox", "Dropbox 同步目录"),
        ("nutstore", "坚果云同步目录"),
        ("坚果云", "坚果云同步目录"),
        ("google drive", "Google Drive 同步目录"),
        ("googledrive", "Google Drive 同步目录"),
    ] {
        if lower.contains(needle) || path.contains(needle) {
            return Some(label.to_string());
        }
    }
    None
}

pub(super) fn find_nested_registered_projects(conn: &Connection, dir: &Path) -> Vec<String> {
    let key = canonical_key(dir);
    list_projects_in(conn)
        .unwrap_or_default()
        .into_iter()
        .filter(|p| !crate::paths::same_path(&p.path, &key) && crate::paths::path_within(&p.path, &key))
        .map(|p| format!("{}（{}）", p.name, p.path))
        .collect()
}

pub(super) fn delete_project_dir_with_trash_fn<F>(
    conn: &Connection,
    path: &Path,
    mut trash_fn: F,
) -> Result<String, String>
where
    F: FnMut(&Path) -> Result<(), String>,
{
    let dir = match fs::canonicalize(path) {
        Ok(d) => d,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return cleanup_records_for_missing_dir(conn, path);
        }
        Err(e) => return Err(format!("无法访问项目目录（未做清理）: {e}")),
    };
    if !dir.is_dir() {
        return Err("目标不是目录，拒绝删除".to_string());
    }
    let has_card = config_path(&dir).exists();
    let has_workspaces = !crate::workspaces::workspaces_of_repo(conn, &dir)?.is_empty();
    if !has_card && !is_registered_at(conn, &dir) && !has_workspaces {
        return Err(
            "该目录不是 Mesa 项目（无 .ccode/project.toml、注册或工作区记录），拒绝删除"
                .to_string(),
        );
    }
    guard_project_dir(&dir)?;
    let nested = find_nested_registered_projects(conn, &dir);
    if !nested.is_empty() {
        return Err(format!(
            "该目录内包含嵌套子项目（{}），为防止误伤子项目源文件已拒绝移入回收站；请先单独处理子项目",
            nested.join("、")
        ));
    }
    if crate::fs_tree::detect_active_writer_in_dir(&dir.to_string_lossy()) {
        return Err(
            "该项目仍有正在运行的可写任务或长作业，请先停止活动任务后再移入回收站".to_string(),
        );
    }
    let task_ids: Vec<String> = task_cards_at(&dir).into_iter().map(|c| c.id).collect();
    let workspaces = crate::workspaces::workspaces_of_repo(conn, &dir)?;
    for w in &workspaces {
        if Path::new(&w.worktree_path).exists() {
            crate::pty::ensure_workspace_free_global(&w.worktree_path, "删除")?;
        }
    }
    crate::pty::ensure_project_dir_free_global(&dir.to_string_lossy(), "删除")?;
    // 必须先成功将主项目移入回收站；回收站失败时原样保留全部工作区与数据库登记，绝不提前永久删 worktree（V09B）
    trash_fn(&dir)?;
    let mut deleted: Vec<String> = Vec::new();
    let mut trash_warns: Vec<String> = Vec::new();
    for w in &workspaces {
        let wt = Path::new(&w.worktree_path);
        if wt.exists() {
            if let Err(e) = trash_fn(wt) {
                trash_warns.push(format!("工作区「{}」未能移入回收站（原文件保留）：{e}", w.name));
                continue;
            }
        }
        if let Err(e) = crate::workspaces::remove_workspace_record_after_trash(conn, &w.id) {
            trash_warns.push(e);
            continue;
        }
        deleted.push(w.name.clone());
    }
    remove_project_at(conn, &dir)?;
    let (_, mut warn) = cleanup_project_db_traces(conn, &dir, &task_ids);
    warn.extend(trash_warns);
    let tail = warn.first().map(|w| format!("；{w}")).unwrap_or_default();
    if deleted.is_empty() {
        Ok(format!("目录已移入回收站，注册记录已删除{tail}"))
    } else {
        Ok(format!(
            "目录已移入回收站，已同步移入回收站并清理 {} 个工作区{tail}",
            deleted.len()
        ))
    }
}

pub(super) fn sha256_file(path: &Path) -> Result<(u64, String), String> {
    let mut file =
        fs::File::open(path).map_err(|e| format!("读取文件失败（{}）: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut total = 0u64;
    let mut buf = [0u8; 32 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("校验读取失败（{}）: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        total += n as u64;
        hasher.update(&buf[..n]);
    }
    Ok((total, format!("{:x}", hasher.finalize())))
}

pub(super) fn sha256_bytes(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn collect_active_run_descriptions(dir_str: &str) -> Vec<String> {
    if cfg!(test) {
        return Vec::new();
    }
    let mut out = Vec::new();
    if crate::runs::has_active_writable_run_in(dir_str).unwrap_or(false) {
        out.push("存在正在运行的后台 Agent 任务".to_string());
    }
    let jobs = crate::host_jobs::active_blocking_run_ids(Some(dir_str)).unwrap_or_default();
    if !jobs.is_empty() {
        out.push(format!("存在 {} 个本机长作业（{}）", jobs.len(), jobs.join("、")));
    }
    out
}

pub(super) fn scan_project_tree_summary(root: &Path) -> (usize, u64, Vec<String>) {
    let mut files = 0usize;
    let mut bytes = 0u64;
    let mut has_py = false;
    let mut has_quarto = false;
    let has_git = root.join(".git").exists();

    fn walk(
        cur: &Path,
        depth: usize,
        files: &mut usize,
        bytes: &mut u64,
        has_py: &mut bool,
        has_quarto: &mut bool,
    ) {
        if depth > 10 || *files >= 25_000 {
            return;
        }
        let Ok(entries) = fs::read_dir(cur) else {
            return;
        };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let p = entry.path();
            if ft.is_dir() {
                if SKIP_SCAN_DIRS.contains(&name.as_str()) {
                    continue;
                }
                walk(&p, depth + 1, files, bytes, has_py, has_quarto);
            } else if ft.is_file() {
                *files += 1;
                if let Ok(m) = entry.metadata() {
                    *bytes = bytes.saturating_add(m.len());
                }
                let lower = name.to_ascii_lowercase();
                if lower.ends_with(".py")
                    || lower == "pyproject.toml"
                    || lower == "requirements.txt"
                {
                    *has_py = true;
                }
                if lower.ends_with(".qmd") || lower == "_quarto.yml" {
                    *has_quarto = true;
                }
            }
        }
    }

    walk(root, 0, &mut files, &mut bytes, &mut has_py, &mut has_quarto);
    let mut deps = Vec::new();
    if has_git {
        deps.push("Git（工作树与版本历史）".to_string());
    }
    if has_py {
        deps.push("Python 3.8+（项目脚本与数据处理）".to_string());
    }
    if has_quarto {
        deps.push("Quarto / Pandoc（学术排版渲染）".to_string());
    }
    (files, bytes, deps)
}

pub(super) fn collect_external_resources(root: &Path) -> Vec<TransferExternalRefDto> {
    let read = read_config_at(root);
    let root_key = canonical_key(root);
    let mut out = Vec::new();
    for res in read.config.resources {
        let p = PathBuf::from(&res.path);
        let abs = if p.is_absolute() { p } else { root.join(&p) };
        let abs_str = abs.to_string_lossy().into_owned();
        if !crate::paths::path_within(&abs_str, &root_key) {
            let is_zotero = abs_str.to_ascii_lowercase().contains("zotero")
                || res.note.to_ascii_lowercase().contains("zotero");
            out.push(TransferExternalRefDto {
                path: res.path.clone(),
                title: if res.note.trim().is_empty() {
                    Path::new(&res.path)
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_else(|| res.path.clone())
                } else {
                    res.note.trim().to_string()
                },
                source_kind: if is_zotero {
                    "zotero".into()
                } else {
                    "external".into()
                },
                portable_note: "仅保留来源引用清单，不打包外部库或受版权限制的原文件".into(),
            });
        }
    }
    out
}

pub(crate) fn inspect_project_exit_status_in(
    conn: &Connection,
    sched_store: Option<&Path>,
    dir: &Path,
    active_runs_override: Option<Vec<String>>,
) -> Result<ProjectExitInspectionDto, String> {
    let key = canonical_key(dir);
    let registered = list_projects_in(conn).unwrap_or_default();
    let matched = registered
        .iter()
        .find(|p| crate::paths::same_path(&p.path, &key));
    let project_id = matched
        .map(|p| p.id.clone())
        .filter(|s| !s.is_empty())
        .or_else(|| super::project_id_at(dir))
        .unwrap_or_default();
    let archived_at = matched.and_then(|p| p.archived_at.clone());
    let is_archived = archived_at.is_some();

    let active_runs =
        active_runs_override.unwrap_or_else(|| collect_active_run_descriptions(&key));
    let (enabled_schedules, paused_schedules) = match sched_store {
        Some(st) => crate::scheduler::list_project_schedule_states_at(st, dir),
        None => crate::scheduler::list_project_schedule_states(dir),
    };
    let nested_projects = find_nested_registered_projects(conn, dir);
    let sync_folder_kind = detect_sync_folder_kind(&key);
    let ext_refs = collect_external_resources(dir);
    let external_links: Vec<String> = ext_refs.iter().map(|r| r.path.clone()).collect();
    let undelivered_workspaces: Vec<String> = crate::workspaces::workspaces_of_repo(conn, dir)
        .unwrap_or_default()
        .into_iter()
        .filter(|w| w.status != "archived" && w.merged_at.is_none())
        .map(|w| format!("{}（分支 {}）", w.name, w.branch))
        .collect();

    let (estimated_file_count, estimated_bytes, mut tool_dependencies) = if dir.is_dir() {
        scan_project_tree_summary(dir)
    } else {
        (0, 0, Vec::new())
    };
    if ext_refs.iter().any(|r| r.source_kind == "zotero") {
        tool_dependencies.push("Zotero 本地文献库（外部只读引用）".to_string());
    }

    Ok(ProjectExitInspectionDto {
        canonical_path: key,
        project_id,
        is_archived,
        archived_at,
        active_runs,
        enabled_schedules,
        paused_schedules,
        nested_projects,
        sync_folder_kind,
        external_links,
        undelivered_workspaces,
        estimated_file_count,
        estimated_bytes,
        tool_dependencies,
    })
}

pub(crate) fn set_project_archived_in(
    conn: &Connection,
    sched_store: Option<&Path>,
    dir: &Path,
    archived: bool,
    pause_schedules: bool,
    now: &str,
) -> Result<ProjectArchiveReceiptDto, String> {
    let key = canonical_key(dir);
    let exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM projects WHERE path=?1",
            params![key],
            |r| r.get(0),
        )
        .unwrap_or(0);
    if exists == 0 {
        return Err("该项目尚未在 Mesa 登记，无法切换归档状态".into());
    }

    let active_runs_kept = collect_active_run_descriptions(&key);
    let mut paused_schedule_names = Vec::new();
    let mut kept_paused_schedule_names = Vec::new();
    let mut schedule_resume_note = None;

    if archived {
        conn.execute(
            "UPDATE projects SET archived_at=?2 WHERE path=?1",
            params![key, now],
        )
        .map_err(|e| format!("归档项目失败: {e}"))?;
        if pause_schedules {
            paused_schedule_names = match sched_store {
                Some(st) => {
                    crate::scheduler::pause_schedules_for_project_at(st, dir, "项目归档时已暂停")?
                }
                None => crate::scheduler::pause_schedules_for_project(dir, "项目归档时已暂停")?,
            };
        }
    } else {
        conn.execute(
            "UPDATE projects SET archived_at=NULL, last_opened_at=?2 WHERE path=?1",
            params![key, now],
        )
        .map_err(|e| format!("恢复已归档项目失败: {e}"))?;
        let (_, paused) = match sched_store {
            Some(st) => crate::scheduler::list_project_schedule_states_at(st, dir),
            None => crate::scheduler::list_project_schedule_states(dir),
        };
        if !paused.is_empty() {
            kept_paused_schedule_names = paused;
            schedule_resume_note = Some(
                "已恢复项目，原已暂停的定时计划保持暂停状态，不会自动恢复付费或联网运行；如需运行请前往定时任务手动开启"
                    .to_string(),
            );
        }
    }

    let project = load_registered_dto(conn, &key)?;
    Ok(ProjectArchiveReceiptDto {
        project,
        active_runs_kept,
        paused_schedule_names,
        kept_paused_schedule_names,
        schedule_resume_note,
    })
}

fn is_private_copy_component(seg: &str) -> bool {
    let low = seg.to_ascii_lowercase();
    low == ".env"
        || low.starts_with(".env.")
        || low == "keys.json"
        || low == ".ssh"
        || low == ".aws"
        || low == ".gnupg"
        || low == "id_rsa"
        || low == "id_ed25519"
        || low.ends_with(".pem")
        || low.ends_with(".key")
        || low.ends_with(".p12")
        || low.ends_with(".pfx")
        || low.contains("credential")
        || low.contains("secret")
}

fn should_skip_for_project_copy(rel: &str, scope: &str) -> bool {
    let norm = rel.replace('\\', "/");
    let parts: Vec<&str> = norm.split('/').filter(|s| !s.is_empty()).collect();
    let Some(&first) = parts.first() else {
        return true;
    };
    if SKIP_SCAN_DIRS.contains(&first) {
        return true;
    }
    if parts.iter().any(|seg| is_private_copy_component(seg)) {
        return true;
    }
    if first == ".ccode" {
        let second = parts.get(1).copied().unwrap_or("");
        if matches!(
            second,
            "local"
                | "worktrees"
                | "assistant-history"
                | "consults"
                | "versions"
                | "checkpoints"
                | "pack-drafts"
                | "record.jsonl"
                | "ai-usage.md"
                | "memory.md"
        ) {
            return true;
        }
        return match scope {
            "settings_only" => second != "project.toml",
            "template_and_rules" => !matches!(
                second,
                "project.toml" | "settings.toml" | "rules.md" | "drafts"
            ),
            _ => !matches!(
                second,
                "project.toml" | "settings.toml" | "rules.md" | "drafts"
            ),
        };
    }
    match scope {
        "settings_only" => true,
        "template_and_rules" => {
            !matches!(norm.as_str(), "CLAUDE.md" | "AGENTS.md" | "GEMINI.md" | ".cursorrules")
        }
        _ => false,
    }
}

fn sanitize_copied_project_toml(toml_path: &Path, scope: &str) -> Result<String, String> {
    let raw = fs::read_to_string(toml_path).unwrap_or_default();
    let mut doc = raw
        .parse::<toml_edit::DocumentMut>()
        .unwrap_or_else(|_| toml_edit::DocumentMut::new());
    let fresh_id = uuid::Uuid::new_v4().to_string();
    doc["id"] = toml_edit::value(fresh_id.clone());
    // 清除潜在凭据/令牌字段，避免随项目副本外泄
    let sensitive_keys: Vec<String> = doc
        .as_table()
        .iter()
        .map(|(k, _)| k.to_string())
        .filter(|k| {
            let low = k.to_ascii_lowercase();
            low.contains("token") || low.contains("secret") || low.contains("api_key") || low.contains("password")
        })
        .collect();
    for k in sensitive_keys {
        doc.remove(&k);
    }
    if scope == "settings_only" {
        doc.remove("steps");
        doc.remove("resources");
    } else if scope == "template_and_rules" {
        doc.remove("resources");
    }
    let clean_toml = crate::sessions::redact_sensitive_text(&doc.to_string());
    crate::profiles::atomic_write(toml_path, &with_project_toml_header(clean_toml))?;
    Ok(fresh_id)
}

pub(crate) fn copy_project_to_dir_in(
    conn: &Connection,
    src_dir: &Path,
    dest_dir: &Path,
    new_name: Option<&str>,
    copy_scope: &str,
    now: &str,
) -> Result<ProjectCopyReceiptDto, String> {
    if !src_dir.is_dir() {
        return Err("源项目目录不存在".into());
    }
    if !matches!(
        copy_scope,
        "settings_only" | "template_and_rules" | "with_materials"
    ) {
        return Err(format!("不支持的复制范围：{copy_scope}"));
    }
    let src_key = canonical_key(src_dir);
    let dest_str = dest_dir.to_string_lossy().into_owned();
    if crate::paths::same_path(&src_key, &dest_str)
        || crate::paths::path_within(&dest_str, &src_key)
        || crate::paths::path_within(&src_key, &dest_str)
    {
        return Err("副本目标目录不能与原项目相同或互相嵌套".into());
    }
    if dest_dir.exists() {
        let mut rd = fs::read_dir(dest_dir).map_err(|e| format!("无法读取目标目录：{e}"))?;
        if rd.next().is_some() {
            return Err("副本目标文件夹非空，请选择一个新的空白文件夹".into());
        }
    } else {
        fs::create_dir_all(dest_dir).map_err(|e| format!("创建副本目标目录失败：{e}"))?;
    }

    let mut copied_files = 0usize;
    let mut copied_bytes = 0u64;

    fn copy_filtered(
        root: &Path,
        cur: &Path,
        dest_root: &Path,
        scope: &str,
        files: &mut usize,
        bytes: &mut u64,
    ) -> Result<(), String> {
        let entries = fs::read_dir(cur).map_err(|e| format!("读取源目录失败：{e}"))?;
        for entry in entries {
            let entry = entry.map_err(|e| format!("遍历源目录项失败：{e}"))?;
            let ft = entry.file_type().map_err(|e| e.to_string())?;
            if ft.is_symlink() {
                continue;
            }
            let src_p = entry.path();
            let rel = src_p
                .strip_prefix(root)
                .map_err(|e| e.to_string())?
                .to_string_lossy()
                .replace('\\', "/");
            if ft.is_dir() {
                let first = rel.split('/').next().unwrap_or("");
                if SKIP_SCAN_DIRS.contains(&first) {
                    continue;
                }
                if rel.starts_with(".ccode/") && should_skip_for_project_copy(&rel, scope) {
                    continue;
                }
                copy_filtered(root, &src_p, dest_root, scope, files, bytes)?;
            } else if ft.is_file() {
                if should_skip_for_project_copy(&rel, scope) {
                    continue;
                }
                let dst_p = dest_root.join(&rel);
                if let Some(parent) = dst_p.parent() {
                    fs::create_dir_all(parent)
                        .map_err(|e| format!("创建副本子目录失败：{e}"))?;
                }
                let n = fs::copy(&src_p, &dst_p)
                    .map_err(|e| format!("复制文件失败（{rel}）：{e}"))?;
                *files += 1;
                *bytes = bytes.saturating_add(n);
            }
        }
        Ok(())
    }

    if let Err(e) = copy_filtered(
        src_dir,
        src_dir,
        dest_dir,
        copy_scope,
        &mut copied_files,
        &mut copied_bytes,
    ) {
        let _ = fs::remove_dir_all(dest_dir);
        return Err(e);
    }

    let ccode_dir = dest_dir.join(".ccode");
    fs::create_dir_all(&ccode_dir).map_err(|e| format!("创建副本配置目录失败：{e}"))?;
    let toml_p = config_path(dest_dir);
    if toml_p.is_file() {
        sanitize_copied_project_toml(&toml_p, copy_scope)?;
    } else {
        mint_fresh_project_id_at(dest_dir)?;
    }

    let resolved_name = new_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| {
            dest_dir
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "项目副本".to_string())
        });

    let project = register_with_policy_at(conn, dest_dir, &resolved_name, now, Some("fork_new_id"))?;
    let mut excluded_items = vec![
        "历史 CLI 对话与项目助手历史记录".to_string(),
        "运行中任务、工作树分支与 .git 历史".to_string(),
        "旧临时授权与 .ccode/local 私密本机缓存".to_string(),
        "原项目已启用的定时计划（不随副本自动启用）".to_string(),
    ];
    if copy_scope != "with_materials" {
        excluded_items.push("本地文献 PDF、原始数据与已产出稿件资料".to_string());
    }

    Ok(ProjectCopyReceiptDto {
        project,
        copied_files,
        copied_bytes,
        excluded_items,
    })
}

#[derive(PartialEq, Eq)]
enum MoveEntry {
    Directory,
    File(u64, String),
}

fn scan_move_tree(
    root: &Path,
    relative: &Path,
    copy_to: Option<&Path>,
    records: &mut BTreeMap<PathBuf, MoveEntry>,
) -> Result<(), String> {
    let entries =
        fs::read_dir(root.join(relative)).map_err(|e| format!("读取待搬迁目录失败：{e}"))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("遍历待搬迁目录失败：{e}"))?;
        let kind = entry.file_type().map_err(|e| e.to_string())?;
        let path = entry.path();
        let rel = relative.join(entry.file_name());
        let record = if kind.is_symlink() {
            return Err(format!(
                "项目目录内含符号链接（{}），请在系统中手动迁移后使用「重新定位」",
                path.display()
            ));
        } else if kind.is_dir() {
            if let Some(dest) = copy_to {
                fs::create_dir(dest.join(&rel)).map_err(|e| format!("创建目标子目录失败：{e}"))?;
            }
            scan_move_tree(root, &rel, copy_to, records)?;
            MoveEntry::Directory
        } else if kind.is_file() {
            let (size, hash) = sha256_file(&path)?;
            if let Some(dest) = copy_to {
                fs::copy(&path, dest.join(&rel))
                    .map_err(|e| format!("跨盘复制失败（{}）：{e}", rel.display()))?;
            }
            MoveEntry::File(size, hash)
        } else {
            return Err(format!(
                "项目目录内含特殊文件（{}），请在系统中手动迁移后使用「重新定位」",
                path.display()
            ));
        };
        records.insert(rel, record);
    }
    Ok(())
}

pub(crate) fn move_project_dir_in<H>(
    conn: &Connection,
    sched_store: Option<&Path>,
    old_dir: &Path,
    new_dir: &Path,
    now: &str,
    force_copy_verify: bool,
    busy_override: Option<bool>,
    before_verify_hook: H,
) -> Result<ProjectMoveReceiptDto, String>
where
    H: FnOnce(&Path) -> Result<(), String>,
{
    let old_root = crate::paths::canonicalize_plain(old_dir)
        .ok()
        .filter(|path| path.is_dir())
        .ok_or("原项目目录不存在或磁盘离线，请改用「重新定位」")?;
    let old_dir = old_root.as_path();
    let old_key = old_dir.to_string_lossy().into_owned();
    let new_parent = new_dir.parent().ok_or("目标位置缺少上级目录")?;
    let new_parent = crate::paths::canonicalize_plain(new_parent)
        .ok()
        .filter(|path| path.is_dir())
        .ok_or("目标位置的上级目录不存在，无法安全搬迁")?;
    let new_dir = &new_parent.join(new_dir.file_name().ok_or("目标位置缺少文件夹名称")?);
    let new_str = new_dir.to_string_lossy().into_owned();
    if crate::paths::same_path(&old_key, &new_str)
        || crate::paths::path_within(&new_str, &old_key)
        || crate::paths::path_within(&old_key, &new_str)
    {
        return Err("新位置不能与原项目目录相同或互相包含".into());
    }
    let is_busy =
        busy_override.unwrap_or_else(|| crate::fs_tree::detect_active_writer_in_dir(&old_key));
    if is_busy {
        return Err(
            "检测到正在运行的写入任务或长作业，请先停止活动写者或待其完成后再移动项目".into(),
        );
    }
    let nested = find_nested_registered_projects(conn, old_dir);
    if !nested.is_empty() {
        return Err(format!(
            "原项目目录内包含嵌套子项目（{}），为防路径错位无法直接移动；请先分开子项目或使用「重新定位」",
            nested.join("、")
        ));
    }
    if fs::symlink_metadata(new_dir).is_ok() {
        return Err("目标路径已存在，请选择一个尚未占用的新文件夹路径".into());
    }

    let preflight_schedules = |root: &Path| match sched_store {
        Some(st) => crate::scheduler::preflight_relocate_schedules_at(st, root),
        None => crate::scheduler::preflight_relocate_schedules(root),
    };
    preflight_schedules(old_dir)
        .map_err(|e| format!("定时计划存储不可写，已中止项目搬迁（原目录未受影响）：{e}"))?;

    let mut used_copy_verify = force_copy_verify;
    let mut verified_files = 0usize;
    let mut verified_bytes = 0u64;

    super::release_watchers_for_path(old_dir);
    if !force_copy_verify && fs::rename(old_dir, new_dir).is_ok() {
        let (fc, fb, _) = scan_project_tree_summary(new_dir);
        verified_files = fc;
        verified_bytes = fb;
    } else {
        used_copy_verify = true;
        let staging = new_parent.join(format!(".mesa-move-staging-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&staging).map_err(|e| {
            format!(
                "无法在目标盘建立临时校验目录（原项目未受影响；若受系统权限限制请改用「重新定位」）：{e}"
            )
        })?;
        let root_relative = Path::new("");
        let mut expected = BTreeMap::new();
        if let Err(e) = scan_move_tree(old_dir, root_relative, Some(&staging), &mut expected) {
            let _ = fs::remove_dir_all(&staging);
            return Err(e);
        }
        if let Err(e) = before_verify_hook(&staging) {
            let _ = fs::remove_dir_all(&staging);
            return Err(e);
        }
        let mut staged = BTreeMap::new();
        let staged_result = scan_move_tree(&staging, root_relative, None, &mut staged);
        if staged_result.is_err() || staged != expected {
            let _ = fs::remove_dir_all(&staging);
            let detail = staged_result
                .err()
                .unwrap_or_else(|| "大小、SHA-256 或目录清单有差异".into());
            return Err(format!("目标盘文件校验不一致（{detail}），项目仍登记在原处"));
        }
        for entry in expected.values() {
            if let MoveEntry::File(size, _) = entry {
                verified_files += 1;
                verified_bytes = verified_bytes.saturating_add(*size);
            }
        }
        let mut current_source = BTreeMap::new();
        let source_result = scan_move_tree(old_dir, root_relative, None, &mut current_source);
        if source_result.is_err() || current_source != expected {
            return Err(format!(
                "源目录在复制期间发生变化或无法完整读取，项目仍登记在原处。已校验的副本保留在 {}，请核对两份文件后重试",
                staging.display()
            ));
        }
        if fs::symlink_metadata(new_dir).is_ok() {
            return Err(format!(
                "目标位置已被占用，项目仍登记在原处。已校验的副本保留在 {}",
                staging.display()
            ));
        }
        if let Err(e) = preflight_schedules(old_dir) {
            return Err(format!(
                "切换登记前检测到定时计划存储不可写（{e}），项目仍登记在原处。已校验的副本保留在 {}",
                staging.display()
            ));
        }
        if let Err(e) = fs::rename(&staging, new_dir) {
            return Err(format!(
                "临时校验目录切换为正式目录失败（{e}），项目仍登记在原处。已校验的副本保留在 {}",
                staging.display()
            ));
        }
    }

    let project = match relocate_project_in(conn, &old_key, new_dir, now, true) {
        Ok(dto) => dto,
        Err(e) if used_copy_verify => {
            return Err(format!(
                "{e}；原目录与已校验的副本 {} 均已保留",
                new_dir.display()
            ));
        }
        Err(e) => {
            fs::rename(new_dir, old_dir).map_err(|rollback| {
                format!("{e}；恢复原路径失败（{rollback}），文件位于 {}", new_dir.display())
            })?;
            return Err(e);
        }
    };

    let (relocated_schedules, schedule_migration_error) = match match sched_store {
        Some(st) => {
            crate::scheduler::relocate_schedules_for_project_at(st, Path::new(&old_key), new_dir)
        }
        None => crate::scheduler::relocate_schedules_for_project(Path::new(&old_key), new_dir),
    } {
        Ok(n) => (n, None),
        Err(err) => {
            let pending = new_dir.join(".ccode/local/pending-schedule-relocation.json");
            if let Some(parent) = pending.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let payload = serde_json::json!({
                "oldRoot": old_key,
                "newRoot": new_dir.to_string_lossy(),
                "error": err,
                "recordedAt": now,
            });
            if let Ok(bytes) = serde_json::to_vec_pretty(&payload) {
                let _ = crate::storage::atomic_write(&pending, &bytes, true);
            }
            (
                0,
                Some(format!(
                    "项目目录已迁移，但关联定时计划未能改绑到新目录（{err}）；原目录上的定时计划可能仍指向旧路径，请修复定时计划存储权限后核对并重新绑定"
                )),
            )
        }
    };

    Ok(ProjectMoveReceiptDto {
        project,
        verified_files,
        verified_bytes,
        used_copy_verify,
        relocated_schedules,
        source_cleanup_warning: used_copy_verify.then(|| {
            format!("原目录 {} 已保留，请核对最新文件与批注后再手动清理", old_dir.display())
        }),
        schedule_migration_error,
    })
}

#[tauri::command]
pub async fn inspect_project_exit_status(path: String) -> Result<ProjectExitInspectionDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = PathBuf::from(crate::sessions::expand_tilde(path.trim()));
        let conn = db()?;
        inspect_project_exit_status_in(&conn, None, &dir, None)
    })
    .await
    .map_err(|e| format!("检查项目退出状态失败: {e}"))?
}

#[tauri::command]
pub async fn set_project_archived(
    path: String,
    archived: bool,
    pause_schedules: Option<bool>,
) -> Result<ProjectArchiveReceiptDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = PathBuf::from(crate::sessions::expand_tilde(path.trim()));
        let conn = db()?;
        set_project_archived_in(
            &conn,
            None,
            &dir,
            archived,
            pause_schedules.unwrap_or(true),
            &crate::sessions::now_iso(),
        )
    })
    .await
    .map_err(|e| format!("更新项目归档状态失败: {e}"))?
}

#[tauri::command]
pub async fn copy_project_to_dir(
    src_path: String,
    dest_path: String,
    name: Option<String>,
    copy_scope: String,
) -> Result<ProjectCopyReceiptDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let src = PathBuf::from(crate::sessions::expand_tilde(src_path.trim()));
        let dst = PathBuf::from(crate::sessions::expand_tilde(dest_path.trim()));
        let conn = db()?;
        copy_project_to_dir_in(
            &conn,
            &src,
            &dst,
            name.as_deref(),
            copy_scope.trim(),
            &crate::sessions::now_iso(),
        )
    })
    .await
    .map_err(|e| format!("复制项目失败: {e}"))?
}

#[tauri::command]
pub async fn move_project_dir(
    old_path: String,
    new_path: String,
) -> Result<ProjectMoveReceiptDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let old_d = PathBuf::from(crate::sessions::expand_tilde(old_path.trim()));
        let new_d = PathBuf::from(crate::sessions::expand_tilde(new_path.trim()));
        let conn = db()?;
        move_project_dir_in(
            &conn,
            None,
            &old_d,
            &new_d,
            &crate::sessions::now_iso(),
            false,
            None,
            |_| Ok(()),
        )
    })
    .await
    .map_err(|e| format!("移动项目失败: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projects::ensure_projects_table;
    use crate::projects::lifecycle::register_at;
    use crate::projects::transfer_bundle::{
        apply_project_transfer_import_in, export_project_transfer_bundle_in,
        inspect_project_transfer_import_in, preview_project_transfer_export_in,
        ProjectTransferExportOptionsDto,
        TransferManifestFileDto, TransferNonPortableItemDto, TRANSFER_MANIFEST_NAME,
    };
    use std::io::{Read, Write};

    fn mem_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        ensure_projects_table(&conn).unwrap();
        conn
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ccode-r09-{tag}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn seed_schedule_store(store: &Path, project_root: &Path, name: &str, enabled: bool) {
        let mut s = crate::scheduler::Schedule::default();
        s.id = uuid::Uuid::new_v4().to_string();
        s.name = name.to_string();
        s.project_root = project_root.to_string_lossy().into_owned();
        s.skill = "lit-watch".into();
        s.frequency = "weekly".into();
        s.weekday = Some(1);
        s.hour = 9;
        s.minute = 0;
        s.enabled = enabled;
        let json = serde_json::to_string_pretty(&vec![s]).unwrap();
        fs::write(store, json).unwrap();
    }

    #[test]
    fn a01_move_keeps_original_registration_if_source_changes_during_copy() {
        let sandbox = temp_dir("a01-source-change");
        let conn = mem_db();
        let schedules = sandbox.join("schedules.json");
        for change in ["修改和新增", "删除", "改名", "新增空目录"] {
            let case = sandbox.join(change);
            let source = case.join("source");
            let target = case.join("target");
            fs::create_dir_all(&source).unwrap();
            fs::write(source.join("draft.md"), "v1").unwrap();
            let original = register_at(&conn, &source, "合成项目", "2026-12-19").unwrap();

            let err = move_project_dir_in(
                &conn,
                Some(&schedules),
                &source,
                &target,
                "2026-12-19",
                true,
                Some(false),
                |_| {
                    match change {
                        "修改和新增" => {
                            fs::write(source.join("draft.md"), "v2").unwrap();
                            fs::write(source.join("批注.md"), "新的批注").unwrap();
                        }
                        "删除" => fs::remove_file(source.join("draft.md")).unwrap(),
                        "改名" => {
                            fs::rename(source.join("draft.md"), source.join("renamed.md")).unwrap();
                        }
                        _ => fs::create_dir(source.join("empty")).unwrap(),
                    }
                    Ok(())
                },
            )
            .unwrap_err();
            assert!(err.contains("源目录在复制期间发生变化"), "{err}");
            assert!(is_registered_at(&conn, Path::new(&original.path)));
            assert!(!target.exists());
            let backup = fs::read_dir(&case)
                .unwrap()
                .map(|entry| entry.unwrap().path())
                .find(|path| path.file_name().unwrap().to_string_lossy().starts_with(".mesa-move-staging-"))
                .unwrap();
            assert_eq!(fs::read(backup.join("draft.md")).unwrap(), b"v1");
            match change {
                "修改和新增" => {
                    assert_eq!(fs::read(source.join("draft.md")).unwrap(), b"v2");
                    assert_eq!(fs::read_to_string(source.join("批注.md")).unwrap(), "新的批注");
                }
                "删除" => assert!(!source.join("draft.md").exists()),
                "改名" => assert_eq!(fs::read(source.join("renamed.md")).unwrap(), b"v1"),
                _ => assert!(source.join("empty").is_dir()),
            }
        }
        fs::remove_dir_all(&sandbox).unwrap();
    }

    #[test]
    fn a01_move_preserves_backup_and_registration_through_failed_switch_and_restart() {
        let sandbox = temp_dir("a01-restart");
        let db_path = sandbox.join("projects.db");
        let schedules = sandbox.join("schedules.json");
        let conn = Connection::open(&db_path).unwrap();
        ensure_projects_table(&conn).unwrap();
        let source = sandbox.join("source");
        let rejected = sandbox.join("rejected");
        let target = sandbox.join("target");
        fs::create_dir_all(source.join("empty")).unwrap();
        fs::write(source.join("draft.md"), "v1").unwrap();
        let original = register_at(&conn, &source, "合成项目", "2026-12-19").unwrap();
        seed_schedule_store(&schedules, &source, "合成计划", false);

        conn.execute_batch("CREATE TRIGGER fail_move BEFORE UPDATE OF path ON projects
             BEGIN SELECT RAISE(ABORT, '模拟切换登记失败'); END;").unwrap();
        let err = move_project_dir_in(
            &conn, Some(&schedules), &source, &rejected, "2026-12-19", true, Some(false), |_| Ok(()),
        )
        .unwrap_err();
        assert!(err.contains("模拟切换登记失败"), "{err}");
        assert!(is_registered_at(&conn, &source));
        assert_eq!(fs::read(source.join("draft.md")).unwrap(), b"v1");
        assert_eq!(fs::read(rejected.join("draft.md")).unwrap(), b"v1");
        assert!(!is_registered_at(&conn, &rejected));

        conn.execute_batch("DROP TRIGGER fail_move").unwrap();
        let receipt = move_project_dir_in(
            &conn, Some(&schedules), &source, &target, "2026-12-19", true, Some(false), |_| Ok(()),
        ).unwrap();
        assert_eq!(receipt.project.id, original.id);
        assert!(receipt.used_copy_verify);
        assert!(receipt.source_cleanup_warning.unwrap().contains(&original.path));
        assert_eq!(receipt.relocated_schedules, 1);
        assert!(target.join("empty").is_dir());

        fs::write(source.join("draft.md"), "v2").unwrap();
        fs::write(source.join("批注.md"), "切换后写入旧目录").unwrap();
        drop(conn);
        let reopened = Connection::open(&db_path).unwrap();
        assert!(!is_registered_at(&reopened, &source));
        assert!(is_registered_at(&reopened, &target));
        assert_eq!(fs::read(target.join("draft.md")).unwrap(), b"v1");
        assert_eq!(fs::read(source.join("draft.md")).unwrap(), b"v2");
        assert!(source.join("批注.md").is_file());
        let (enabled, paused) = crate::scheduler::list_project_schedule_states_at(&schedules, &target);
        assert!(enabled.is_empty());
        assert_eq!(paused, ["合成计划"]);
        drop(reopened);
        fs::remove_dir_all(&sandbox).unwrap();
    }

    #[test]
    fn a02_transfer_exports_only_previewed_files_and_rejects_changed_plans() {
        let sandbox = temp_dir("a02");
        let conn = mem_db();
        let project = sandbox.join("project");
        fs::create_dir_all(project.join("data/private")).unwrap();
        fs::create_dir_all(project.join("manuscript")).unwrap();
        let registered = register_at(&conn, &project, "合成项目", "2026-12-19").unwrap();
        let private = [".ENV", "keys.json", "data/private/.eNv.local", "data/private/KeYs.JSON"];
        for file in private {
            fs::write(project.join(file), "FICTIONAL_SECRET").unwrap();
        }
        let paths = ["data/原始记录.csv", "manuscript/未采纳.md", "manuscript/终稿.md"];
        for file in paths {
            fs::write(project.join(file), file).unwrap();
        }
        let mut config = fs::OpenOptions::new().append(true).open(config_path(&project)).unwrap();
        writeln!(config, "custom_token = 'FICTIONAL_CONFIG_SECRET'").unwrap();
        drop(config);
        crate::review_contract::commit_fact(&project, &crate::projects::AcceptanceLogEntry {
            paths: [paths[2], private[0], private[1]].into_iter().map(str::to_string).collect(),
            project_id: Some(registered.id.clone()),
            ..Default::default()
        }).unwrap();
        let schedules = sandbox.join("schedules.json");
        let opts = ProjectTransferExportOptionsDto { include_deliverables: true, ..Default::default() };
        let preview = |options: &ProjectTransferExportOptionsDto| preview_project_transfer_export_in(
            &conn, Some(&schedules), &project, options, &[], "2026-12-19T01:00:00Z",
        );
        let out = sandbox.join("transfer.zip");
        let export = |options: &ProjectTransferExportOptionsDto, digest: &str| export_project_transfer_bundle_in(
            &conn, Some(&schedules), &project, &out, options, &[], digest, "2026-12-19T02:00:00Z",
        );
        let initial = preview(&opts).unwrap();
        assert_eq!(initial.included_files.iter().map(|f| f.rel_path.as_str()).collect::<Vec<_>>(),
            [".ccode/project.toml", paths[2]]);
        let mut all_extra = opts.clone();
        all_extra.include_raw_materials = true;
        all_extra.selected_files = vec![paths[1].into()];
        let below_project = preview(&all_extra).unwrap();
        assert_eq!(below_project.total_files, 4);
        assert!(below_project.included_files.iter().any(|f| f.rel_path == paths[1] && f.category == "selected_file"));
        all_extra.selected_files.push(private[3].into());
        assert!(preview(&all_extra).is_err());

        fs::write(project.join(paths[2]), b"v2").unwrap();
        assert!(export(&opts, &initial.plan_digest).unwrap_err().contains("重新预览"));
        assert!(!out.exists());
        let next = preview(&opts).unwrap();
        fs::write(project.join("manuscript/新文件.md"), b"new").unwrap();
        export(&opts, &next.plan_digest).unwrap();
        let mut zip = zip::ZipArchive::new(fs::File::open(&out).unwrap()).unwrap();
        assert_eq!(zip.len(), 3);
        let mut text = String::new();
        zip.by_name(&format!("files/{}", paths[2])).unwrap().read_to_string(&mut text).unwrap();
        assert_eq!(text, "v2");
        text.clear();
        zip.by_name("files/.ccode/project.toml").unwrap().read_to_string(&mut text).unwrap();
        assert_eq!(text, "work_mode = \"research\"\n");
        for path in private.into_iter().chain([paths[0], paths[1], "manuscript/新文件.md"]) {
            assert!(zip.by_name(&format!("files/{path}")).is_err(), "{path}");
        }
        drop(zip);
        let raw_opts = ProjectTransferExportOptionsDto { include_raw_materials: true, ..opts };
        let raw = preview(&raw_opts).unwrap();
        fs::write(project.join("data/新增.csv"), b"new data").unwrap();
        let original_zip = fs::read(&out).unwrap();
        assert!(export(&raw_opts, &raw.plan_digest).unwrap_err().contains("重新预览"));
        assert_eq!(fs::read(&out).unwrap(), original_zip);
        fs::remove_dir_all(&sandbox).unwrap();
    }

    #[test]
    fn r09_v09a_archive_unarchive_and_transfer_bundle_restore_sources_mark_non_resumable_and_keep_schedules_paused() {
        let conn = mem_db();
        let sandbox = temp_dir("v09a");
        let src = sandbox.join("her-project");
        let ext_zotero = sandbox.join("zotero-storage").join("catalyst-2025.pdf");
        fs::create_dir_all(src.join(".ccode")).unwrap();
        fs::create_dir_all(src.join("manuscript")).unwrap();
        fs::create_dir_all(src.join("papers")).unwrap();
        fs::create_dir_all(ext_zotero.parent().unwrap()).unwrap();
        fs::write(&ext_zotero, b"%PDF-1.4 zotero external").unwrap();
        fs::write(src.join("manuscript").join("outline.md"), "# 综述大纲\n\n正式采纳版本\n").unwrap();
        fs::write(src.join("papers").join("local-only.pdf"), b"%PDF-1.4 local raw").unwrap();
        fs::write(src.join(".ccode").join("memory.md"), "- 只纳入报告测试时长的论文\n").unwrap();
        fs::write(
            src.join(".ccode").join("project.toml"),
            format!(
                "work_mode = \"research\"\n\n[[resources]]\nname = \"Catalyst 2025\"\npath = '{}'\ntype = \"paper\"\nreadonly = true\nnote = \"Zotero: Catalyst 2025\"\n",
                ext_zotero.to_string_lossy().replace('\\', "/")
            ),
        )
        .unwrap();

        let registered = register_at(&conn, &src, "HER 综述", "2026-12-16T10:00:00Z").unwrap();
        conn.execute(
            "UPDATE projects SET default_agent='codex' WHERE path=?1",
            params![registered.path],
        )
        .unwrap();

        let sched_store = sandbox.join("schedules.json");
        seed_schedule_store(&sched_store, &src, "每周文献巡检", true);

        let arch = set_project_archived_in(
            &conn,
            Some(&sched_store),
            &src,
            true,
            true,
            "2026-12-16T11:00:00Z",
        )
        .unwrap();
        assert!(arch.project.archived_at.is_some());
        assert_eq!(arch.paused_schedule_names, vec!["每周文献巡检".to_string()]);
        let (en_after_arch, paused_after_arch) =
            crate::scheduler::list_project_schedule_states_at(&sched_store, &src);
        assert!(en_after_arch.is_empty());
        assert_eq!(paused_after_arch, vec!["每周文献巡检".to_string()]);

        let reopened = set_project_archived_in(
            &conn,
            Some(&sched_store),
            &src,
            false,
            false,
            "2026-12-16T12:00:00Z",
        )
        .unwrap();
        assert!(reopened.project.archived_at.is_none());
        assert_eq!(reopened.kept_paused_schedule_names, vec!["每周文献巡检".to_string()]);
        assert!(reopened.schedule_resume_note.is_some());
        let (en_after_reopen, _) =
            crate::scheduler::list_project_schedule_states_at(&sched_store, &src);
        assert!(en_after_reopen.is_empty(), "恢复归档项目绝不能自行重启付费定时计划");

        // 复制项目副本：铸造新项目 id、不带 .ccode/local 私密缓存
        fs::create_dir_all(src.join(".ccode").join("local")).unwrap();
        fs::write(src.join(".ccode").join("local").join("secret-state.json"), "{}").unwrap();
        let copy_dest = sandbox.join("her-copied");
        let copy_receipt = copy_project_to_dir_in(
            &conn,
            &src,
            &copy_dest,
            Some("HER 模板副本"),
            "with_materials",
            "2026-12-16T12:15:00Z",
        )
        .unwrap();
        assert_ne!(copy_receipt.project.id, registered.id);
        assert!(!copy_dest.join(".ccode").join("local").exists());
        assert!(copy_dest.join("manuscript").join("outline.md").is_file());

        // 导出移交包 -> 在新目录先只读试读 -> 确认恢复
        let opts = ProjectTransferExportOptionsDto {
            include_deliverables: true,
            include_raw_materials: false,
            include_research_memory: true,
            include_chat_excerpts: false,
            ..Default::default()
        };
        crate::review_contract::commit_fact(&src, &crate::projects::AcceptanceLogEntry {
            paths: vec!["manuscript/outline.md".into()],
            project_id: Some(registered.id.clone()),
            ..Default::default()
        }).unwrap();
        let non_portable = vec![TransferNonPortableItemDto {
            kind: "cli_session".into(),
            label: "检索条件讨论（Cursor）".into(),
            agent: Some("cursor".into()),
            resumable: false,
            reason: "Cursor 原生续聊库不在包内，仅作不可续聊历史标注".into(),
        }];
        let zip_path = sandbox.join("her-transfer.ccode-project.zip");
        let preview = preview_project_transfer_export_in(
            &conn, Some(&sched_store), &src, &opts, &non_portable, "2026-12-16T12:29:00Z",
        ).unwrap();
        let exp = export_project_transfer_bundle_in(
            &conn,
            Some(&sched_store),
            &src,
            &zip_path,
            &opts,
            &non_portable,
            &preview.plan_digest,
            "2026-12-16T12:30:00Z",
        )
        .unwrap();
        assert!(exp.exported_files >= 3);
        assert_eq!(exp.external_reference_count, 1);

        let target_sched_store = sandbox.join("target-schedules.json");
        let restored_dir = sandbox.join("restored-her-copy");
        let (dry_run, _) = inspect_project_transfer_import_in(&zip_path, Some(&[])).unwrap();
        assert!(dry_run.integrity_ok && dry_run.can_import);
        assert!(!restored_dir.exists(), "试读阶段必须零写盘");
        assert_eq!(dry_run.non_resumable_sessions.len(), 1);
        assert!(!dry_run.non_resumable_sessions[0].resumable);
        assert_eq!(dry_run.paused_schedule_names, vec!["每周文献巡检".to_string()]);
        assert_eq!(dry_run.missing_credentials.len(), 1);

        let imp = apply_project_transfer_import_in(
            &conn,
            Some(&target_sched_store),
            &zip_path,
            &restored_dir,
            Some("HER 移交副本"),
            Some(&[]),
            &dry_run.bundle_digest,
            "2026-12-16T13:00:00Z",
        )
        .unwrap();
        assert_ne!(imp.project.id, registered.id);
        assert!(restored_dir.join("manuscript").join("outline.md").is_file());
        assert!(!restored_dir.join("papers").join("local-only.pdf").exists());
        assert_eq!(imp.restored_external_sources, 1);
        assert_eq!(imp.non_resumable_count, 1);
        let (target_en, target_paused) =
            crate::scheduler::list_project_schedule_states_at(&target_sched_store, &restored_dir);
        assert!(target_en.is_empty(), "导入后的计划绝不能自动启用");
        assert_eq!(target_paused, vec!["每周文献巡检".to_string()]);

        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn r09_v09b_cross_drive_abort_checksum_mismatch_missing_ext_nested_project_and_trash_failure_never_lose_source() {
        let conn = mem_db();
        let sandbox = temp_dir("v09b");
        let src = sandbox.join("parent-project");
        fs::create_dir_all(src.join(".ccode")).unwrap();
        fs::create_dir_all(src.join("data")).unwrap();
        fs::write(src.join("data").join("dataset.csv"), "id,val\n1,42\n").unwrap();
        let missing_ext = sandbox.join("missing-drive").join("gone.pdf");
        fs::write(
            src.join(".ccode").join("project.toml"),
            format!(
                "work_mode = \"research\"\n\n[[resources]]\nname = \"离线盘文献\"\npath = '{}'\ntype = \"paper\"\nreadonly = true\nnote = \"离线盘文献\"\n",
                missing_ext.to_string_lossy().replace('\\', "/")
            ),
        )
        .unwrap();
        let orig = register_at(&conn, &src, "主课题", "2026-12-16T10:00:00Z").unwrap();

        let bad_move_dest = sandbox.join("other-volume").join("moved-project");
        fs::create_dir_all(bad_move_dest.parent().unwrap()).unwrap();
        let err = move_project_dir_in(
            &conn,
            None,
            &src,
            &bad_move_dest,
            "2026-12-16T11:00:00Z",
            true,
            Some(false),
            |staging| {
                fs::write(staging.join("data").join("dataset.csv"), "id,val\n1,CORRUPTED\n")
                    .map_err(|e| e.to_string())
            },
        )
        .unwrap_err();
        assert!(err.contains("校验不一致"));
        assert!(!bad_move_dest.exists());
        assert_eq!(
            fs::read_to_string(src.join("data").join("dataset.csv")).unwrap(),
            "id,val\n1,42\n"
        );

        let interrupted_err = move_project_dir_in(
            &conn,
            None,
            &src,
            &bad_move_dest,
            "2026-12-16T11:05:00Z",
            true,
            Some(false),
            |_| Err("模拟移动硬盘中途断开".into()),
        )
        .unwrap_err();
        assert!(interrupted_err.contains("中途断开"));
        assert!(src.join("data").join("dataset.csv").is_file());

        let nested_sub = src.join("sub-study");
        fs::create_dir_all(&nested_sub).unwrap();
        fs::write(nested_sub.join("sub.md"), "# 子课题\n").unwrap();
        register_at(&conn, &nested_sub, "嵌套子课题", "2026-12-16T11:10:00Z").unwrap();

        let status = inspect_project_exit_status_in(&conn, None, &src, None).unwrap();
        assert_eq!(status.nested_projects.len(), 1);
        assert_eq!(status.external_links.len(), 1);

        let nested_move_err = move_project_dir_in(
            &conn,
            None,
            &src,
            &bad_move_dest,
            "2026-12-16T11:15:00Z",
            true,
            Some(false),
            |_| Ok(()),
        )
        .unwrap_err();
        assert!(nested_move_err.contains("嵌套子项目"));

        let nested_del_err =
            delete_project_dir_with_trash_fn(&conn, &src, |_| Ok(())).unwrap_err();
        assert!(nested_del_err.contains("嵌套子项目"));
        assert!(nested_sub.join("sub.md").is_file());

        remove_project_at(&conn, &nested_sub).unwrap();
        let trash_err = delete_project_dir_with_trash_fn(&conn, &src, |_| {
            Err("模拟系统回收站不可用".into())
        })
        .unwrap_err();
        assert!(trash_err.contains("回收站不可用"));
        assert!(src.join("data").join("dataset.csv").is_file());
        assert!(is_registered_at(&conn, Path::new(&orig.path)));

        let zip_path = sandbox.join("ext-missing.ccode-project.zip");
        let options = ProjectTransferExportOptionsDto {
            include_deliverables: true,
            ..Default::default()
        };
        let preview = preview_project_transfer_export_in(
            &conn, None, &src, &options, &[], "2026-12-16T11:19:00Z",
        ).unwrap();
        export_project_transfer_bundle_in(
            &conn,
            None,
            &src,
            &zip_path,
            &options,
            &[],
            &preview.plan_digest,
            "2026-12-16T11:20:00Z",
        )
        .unwrap();
        let (preview_missing_ext, mut manifest_for_tamper) =
            inspect_project_transfer_import_in(&zip_path, Some(&[])).unwrap();
        assert_eq!(preview_missing_ext.missing_external_count, 1);
        assert!(preview_missing_ext.integrity_ok);

        let tampered_zip = sandbox.join("tampered.ccode-project.zip");
        {
            let f = fs::File::create(&tampered_zip).unwrap();
            let mut zw = zip::ZipWriter::new(f);
            let zopts = zip::write::SimpleFileOptions::default();
            manifest_for_tamper.files = vec![TransferManifestFileDto {
                rel_path: "data/dataset.csv".into(),
                category: "deliverable".into(),
                size_bytes: 12,
                sha256: "0000000000000000000000000000000000000000000000000000000000000000".into(),
            }];
            zw.start_file("files/data/dataset.csv", zopts).unwrap();
            zw.write_all(b"tampered!").unwrap();
            zw.start_file(TRANSFER_MANIFEST_NAME, zopts).unwrap();
            zw.write_all(
                serde_json::to_string(&manifest_for_tamper)
                    .unwrap()
                    .as_bytes(),
            )
            .unwrap();
            zw.finish().unwrap();
        }
        let import_target = sandbox.join("should-stay-empty");
        let (tamper_preview, _) = inspect_project_transfer_import_in(&tampered_zip, Some(&[])).unwrap();
        let tamper_err = apply_project_transfer_import_in(
            &conn,
            None,
            &tampered_zip,
            &import_target,
            None,
            Some(&[]),
            &tamper_preview.bundle_digest,
            "2026-12-16T11:30:00Z",
        )
        .unwrap_err();
        assert!(tamper_err.contains("完整性校验未通过"));
        assert!(!import_target.exists(), "校验失败必须零写盘");

        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn delete_trash_failure_preserves_workspaces_and_copy_excludes_secrets_and_transfer_restores_resources() {
        let sandbox =
            std::env::temp_dir().join(format!("mesa-batch1-sec-{}", uuid::Uuid::new_v4()));
        let src = sandbox.join("src-proj");
        let wt = sandbox.join("ext-worktree");
        let ext_pdf = sandbox.join("zotero-ref.pdf");
        fs::create_dir_all(src.join(".ccode")).unwrap();
        fs::create_dir_all(&wt).unwrap();
        fs::write(src.join("notes.md"), "研究正文\n").unwrap();
        fs::write(src.join(".env"), "API_KEY=sk-ant-api03-SECRET1234567890ABCDEFGH").unwrap();
        fs::write(src.join("keys.json"), r#"{"secret":"abc"}"#).unwrap();
        fs::write(src.join(".ccode").join("memory.md"), "私密研究记忆\n").unwrap();
        fs::write(&ext_pdf, b"%PDF-1.4\n%%EOF").unwrap();
        fs::write(wt.join("candidate.md"), "未合入候选稿件").unwrap();
        fs::write(
            src.join(".ccode").join("project.toml"),
            format!(
                "work_mode = \"research\"\napi_token = \"sk-ant-api03-LEAK1234567890ABCDEFGH\"\n\n[[resources]]\nname = \"外链文献\"\npath = {:?}\ntype = \"pdf\"\nreadonly = true\n",
                ext_pdf.to_string_lossy()
            ),
        )
        .unwrap();

        let conn = Connection::open_in_memory().unwrap();
        ensure_projects_table(&conn).unwrap();
        let _ = crate::workspaces::workspaces_of_repo(&conn, &src);
        register_at(&conn, &src, "含工作区项目", "2026-12-20T00:00:00Z").unwrap();
        conn.execute(
            "INSERT INTO workspaces(id, name, repo_path, branch, worktree_path, base_branch, port_base, status, created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            rusqlite::params![
                "ws-keep-1",
                "lit-draft",
                canonical_key(&src),
                "mesa/lit-draft",
                wt.to_string_lossy().as_ref(),
                "main",
                18100i64,
                "active",
                "2026-12-20T00:00:00Z"
            ],
        )
        .unwrap();

        // P0-1：回收站失败时，外置工作区目录与 SQLite workspaces 行均必须原样保留
        let err = delete_project_dir_with_trash_fn(&conn, &src, |_| Err("回收站不可用".into()))
            .unwrap_err();
        assert!(err.contains("回收站不可用"));
        assert!(wt.join("candidate.md").is_file(), "回收站失败不得删工作区文件");
        assert_eq!(crate::workspaces::workspaces_of_repo(&conn, &src).unwrap().len(), 1);

        // P1-4：项目副本（含 with_materials）严禁拷贝 .env / keys.json / .ccode/memory.md 或敏感 TOML 字段
        let copy_dst = sandbox.join("copied-proj");
        copy_project_to_dir_in(&conn, &src, &copy_dst, Some("安全副本"), "with_materials", "2026-12-20T00:01:00Z")
            .unwrap();
        assert!(copy_dst.join("notes.md").is_file());
        assert!(!copy_dst.join(".env").exists(), "副本不得带 .env");
        assert!(!copy_dst.join("keys.json").exists(), "副本不得带 keys.json");
        assert!(!copy_dst.join(".ccode").join("memory.md").exists(), "副本不得带私密记忆");
        let copied_toml = fs::read_to_string(copy_dst.join(".ccode").join("project.toml")).unwrap();
        assert!(!copied_toml.contains("api_token") && !copied_toml.contains("sk-ant-api03-"));

        // P1-3：移交包导入必须把外部来源恢复进新项目的 project.toml [[resources]]
        let zip_path = sandbox.join("restore-ext.ccode-project.zip");
        let opts = ProjectTransferExportOptionsDto {
            include_deliverables: true,
            ..Default::default()
        };
        let preview = preview_project_transfer_export_in(&conn, None, &src, &opts, &[], "2026-12-20T00:02:00Z")
            .unwrap();
        export_project_transfer_bundle_in(
            &conn, None, &src, &zip_path, &opts, &[], &preview.plan_digest, "2026-12-20T00:02:00Z",
        )
        .unwrap();
        let import_dst = sandbox.join("restored-proj");
        let (imp_preview, _) = inspect_project_transfer_import_in(&zip_path, Some(&[])).unwrap();
        apply_project_transfer_import_in(
            &conn, None, &zip_path, &import_dst, Some("恢复项目"), Some(&[]), &imp_preview.bundle_digest, "2026-12-20T00:03:00Z",
        )
        .unwrap();
        let restored_cfg = crate::projects::read_config_at(&import_dst).config;
        assert_eq!(restored_cfg.resources.len(), 1, "导入后应恢复外部引用资源记录");
        assert!(crate::paths::same_path(&restored_cfg.resources[0].path, &ext_pdf.to_string_lossy()));

        // B03：预演移交包 A 后同路径替换为 B，后端因 expected_bundle_digest 不匹配必须拒收且零写盘
        let zip_b = sandbox.join("bundle-b.ccode-project.zip");
        fs::create_dir_all(src.join("manuscript")).unwrap();
        fs::write(src.join("manuscript").join("outline.md"), "# 论文 B 内容\n").unwrap();
        let preview_b = preview_project_transfer_export_in(&conn, None, &src, &opts, &[], "2026-12-20T00:04:00Z").unwrap();
        export_project_transfer_bundle_in(
            &conn, None, &src, &zip_b, &opts, &[], &preview_b.plan_digest, "2026-12-20T00:04:00Z",
        ).unwrap();
        fs::copy(&zip_b, &zip_path).unwrap();
        let swapped_dst = sandbox.join("swapped-should-not-exist");
        let swap_err = apply_project_transfer_import_in(
            &conn, None, &zip_path, &swapped_dst, Some("论文 A"), Some(&[]), &imp_preview.bundle_digest, "2026-12-20T00:05:00Z",
        ).unwrap_err();
        assert!(swap_err.contains("已变更") || swap_err.contains("已替换"), "{swap_err}");
        assert!(!swapped_dst.exists(), "移交包被替换时必须零写盘");

        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn b04_move_aborts_when_schedule_store_unwritable_instead_of_swallowing_zero() {
        let sandbox = temp_dir("b04-move-sched");
        let old_dir = sandbox.join("proj-old");
        let new_dir = sandbox.join("proj-new");
        fs::create_dir_all(old_dir.join(".ccode")).unwrap();
        fs::write(old_dir.join(".ccode/project.toml"), "work_mode = \"research\"\n").unwrap();
        fs::write(old_dir.join("note.md"), "hello").unwrap();

        let conn = mem_db();
        register_at(&conn, &old_dir, "B04 搬迁", "2026-12-20T01:00:00Z").unwrap();
        let sched_file = sandbox.join("schedules.json");
        seed_schedule_store(&sched_file, &old_dir, "每日巡检", true);

        // 把定时计划文件设为只读，验证搬迁前预检直接阻断而不吞错返回 0 条
        let mut perms = fs::metadata(&sched_file).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&sched_file, perms).unwrap();

        let err = move_project_dir_in(
            &conn,
            Some(&sched_file),
            &old_dir,
            &new_dir,
            "2026-12-20T01:05:00Z",
            true,
            Some(false),
            |_| Ok(()),
        )
        .unwrap_err();
        assert!(err.contains("定时计划") && err.contains("不可写"), "{err}");
        assert!(!new_dir.exists(), "预检阻断后目标目录不得生成");
        assert!(old_dir.is_dir(), "原项目目录应保持完好");

        // 恢复权限后可顺利搬迁并改绑 1 条计划
        let mut perms = fs::metadata(&sched_file).unwrap().permissions();
        perms.set_readonly(false);
        fs::set_permissions(&sched_file, perms).unwrap();
        let ok = move_project_dir_in(
            &conn,
            Some(&sched_file),
            &old_dir,
            &new_dir,
            "2026-12-20T01:06:00Z",
            true,
            Some(false),
            |_| Ok(()),
        )
        .unwrap();
        assert_eq!(ok.relocated_schedules, 1);
        assert!(ok.schedule_migration_error.is_none());

        let _ = fs::remove_dir_all(&sandbox);
    }
}
