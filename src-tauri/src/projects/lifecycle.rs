//! 项目创建、只读目录预检、登记、复制身份分流、重新定位与空幽灵目录清理（R06 / V06A / V06B）。
//!
//! 严格分离四种生命周期动作：
//! 1. **只读预检 / 仅打开（`inspect_project_dir`）**：识别已有 `.ccode/project.toml`、Git、子工作区、文献数据资源、
//!    路径别名（大小写 / 尾斜杠 / 软链 / 目录联接）与复制项目 `id` 冲突，全程**磁盘零写入**；
//! 2. **登记为项目（`register_project`）**：规范化路径别名复用既有项目身份；遇到复制自另一仍存活项目的 `id` 时，
//!    默认拦截提示，支持显式 `duplicate_policy = "fork_new_id"` 分配新身份独立登记而不覆盖原项目；
//! 3. **重新定位（`relocate_project`）**：原目录已移走或离线时，核验新目录可达性与项目身份（阻止误绑另一项目的历史与计划），
//!    原子迁移 `projects / tasks / runs / workspaces / coding` 路径并保留原项目身份与主对话；
//! 4. **清理新建半途取消的空目录（`cleanup_empty_new_project_dir`）**：仅在未注册、非软链且系统级 `fs::remove_dir` 确认为空目录时移除，
//!    数学上绝不误删任何非空已有目录。

use super::{
    attach_work_mode, canonical_key, config_path, db, discover_at, ensure_project_id_at,
    list_projects_in, normalize_work_mode, project_config_lock, project_default_presets,
    project_id_at, project_string_map, project_task_bindings, read_config_at,
    with_project_toml_header, ProjectDto,
};
use rusqlite::{params, Connection};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDirInspectionDto {
    pub input_path: String,
    pub canonical_path: String,
    pub exists: bool,
    pub is_dir: bool,
    pub accessible: bool,
    pub writable: bool,
    pub is_empty: bool,
    pub access_error: Option<String>,
    pub has_mesa_config: bool,
    pub toml_project_id: Option<String>,
    pub detected_work_mode: Option<String>,
    pub step_count: usize,
    pub is_git_repo: bool,
    pub child_workspace_count: usize,
    pub discovered_resource_count: usize,
    /// 该路径（或其规范化路径 / 大小写 / 软链别名）已是当前已登记项目
    pub matched_registered: Option<ProjectDto>,
    /// 该目录内的 `.ccode/project.toml` 携带与另一仍存活的已登记项目相同的 `id`（复制出来的项目副本）
    pub copied_from_project: Option<ProjectDto>,
}

/// 纯元数据只读检查目录是否允许写入 `.ccode/project.toml`（不创建任何探测文件，确保「仅打开」零写盘）。
fn probe_writable_without_side_effects(dir: &Path) -> bool {
    let Ok(dir_meta) = fs::metadata(dir) else {
        return false;
    };
    if dir_meta.permissions().readonly() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if dir_meta.permissions().mode() & 0o222 == 0 {
            return false;
        }
    }
    let ccode_dir = dir.join(".ccode");
    if let Ok(c_meta) = fs::metadata(&ccode_dir) {
        if c_meta.permissions().readonly() {
            return false;
        }
    }
    let cfg_file = config_path(dir);
    if let Ok(f_meta) = fs::metadata(&cfg_file) {
        if f_meta.permissions().readonly() {
            return false;
        }
    }
    true
}

fn ensure_writable_for_registration(dir: &Path) -> Result<(), String> {
    if !probe_writable_without_side_effects(dir) {
        return Err(
            "目标文件夹为只读或无写入权限，无法写入项目配置；你仍可选择「仅打开」先浏览文件与对话"
                .into(),
        );
    }
    Ok(())
}

/// 为复制出来的项目目录生成全新的独立身份 `id`（仅在用户明确选择「作为新副本登记」或复制项目时持配置锁调用）。
pub(super) fn mint_fresh_project_id_at(project: &Path) -> Result<String, String> {
    if !project.is_dir() {
        return Err("项目目录不存在，无法分配新项目身份".into());
    }
    ensure_writable_for_registration(project)?;
    let new_id = uuid::Uuid::new_v4().to_string();
    let path = config_path(project);
    let existing = fs::read_to_string(&path).ok();
    let mut doc = existing
        .as_deref()
        .unwrap_or_default()
        .parse::<toml_edit::DocumentMut>()
        .map_err(|e| format!("project.toml 解析失败，无法更新项目身份: {e}"))?;
    doc["id"] = toml_edit::value(new_id.clone());
    if existing.is_none() {
        crate::project_upgrade::stamp_current(&mut doc);
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建 .ccode 目录失败: {e}"))?;
    }
    crate::profiles::atomic_write(&path, &with_project_toml_header(doc.to_string()))?;
    Ok(new_id)
}

/// 在目标目录无 `project.toml` 或缺 `id` 时写回原项目既有的 `expected_id`（仅在显式确认重定位无标记目录时使用）。
fn bind_expected_project_id_at(project: &Path, expected_id: &str) -> Result<(), String> {
    ensure_writable_for_registration(project)?;
    let _guard = project_config_lock(project)?;
    let path = config_path(project);
    let existing = fs::read_to_string(&path).ok();
    let mut doc = existing
        .as_deref()
        .unwrap_or_default()
        .parse::<toml_edit::DocumentMut>()
        .map_err(|e| format!("project.toml 解析失败，无法绑定项目身份: {e}"))?;
    doc["id"] = toml_edit::value(expected_id.trim());
    if existing.is_none() {
        crate::project_upgrade::stamp_current(&mut doc);
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建 .ccode 目录失败: {e}"))?;
    }
    crate::profiles::atomic_write(&path, &with_project_toml_header(doc.to_string()))
}

fn count_child_workspaces(conn: &Connection, canonical_repo: &str) -> usize {
    let has_table = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspaces'",
            [],
            |_| Ok(()),
        )
        .is_ok();
    if !has_table {
        return 0;
    }
    let Ok(mut stmt) = conn.prepare("SELECT repo_path FROM workspaces WHERE status <> 'archived'")
    else {
        return 0;
    };
    let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) else {
        return 0;
    };
    rows.flatten()
        .filter(|rp| crate::paths::same_path_canonical(rp, canonical_repo))
        .count()
}

pub(crate) fn inspect_project_dir_in(conn: &Connection, path: &Path) -> ProjectDirInspectionDto {
    let input_path = path.to_string_lossy().into_owned();
    let meta = match fs::metadata(path) {
        Ok(m) => m,
        Err(e) => {
            let msg = if e.kind() == std::io::ErrorKind::NotFound {
                "目标文件夹不存在或所在磁盘已离线".to_string()
            } else if e.kind() == std::io::ErrorKind::PermissionDenied {
                "没有访问该目录的权限".to_string()
            } else {
                format!("无法访问目标目录：{e}")
            };
            return ProjectDirInspectionDto {
                input_path: input_path.clone(),
                canonical_path: input_path,
                exists: false,
                is_dir: false,
                accessible: false,
                writable: false,
                is_empty: false,
                access_error: Some(msg),
                has_mesa_config: false,
                toml_project_id: None,
                detected_work_mode: None,
                step_count: 0,
                is_git_repo: false,
                child_workspace_count: 0,
                discovered_resource_count: 0,
                matched_registered: None,
                copied_from_project: None,
            };
        }
    };

    if !meta.is_dir() {
        return ProjectDirInspectionDto {
            input_path: input_path.clone(),
            canonical_path: input_path,
            exists: true,
            is_dir: false,
            accessible: false,
            writable: false,
            is_empty: false,
            access_error: Some("目标路径是文件而非文件夹".into()),
            has_mesa_config: false,
            toml_project_id: None,
            detected_work_mode: None,
            step_count: 0,
            is_git_repo: false,
            child_workspace_count: 0,
            discovered_resource_count: 0,
            matched_registered: None,
            copied_from_project: None,
        };
    }

    let mut rd = match fs::read_dir(path) {
        Ok(it) => it,
        Err(e) => {
            return ProjectDirInspectionDto {
                input_path: input_path.clone(),
                canonical_path: input_path,
                exists: true,
                is_dir: true,
                accessible: false,
                writable: false,
                is_empty: false,
                access_error: Some(format!("无法读取文件夹内容（权限不足或磁盘离线）：{e}")),
                has_mesa_config: false,
                toml_project_id: None,
                detected_work_mode: None,
                step_count: 0,
                is_git_repo: false,
                child_workspace_count: 0,
                discovered_resource_count: 0,
                matched_registered: None,
                copied_from_project: None,
            };
        }
    };
    let is_empty = rd.next().is_none();
    let canonical_path = canonical_key(path);
    let writable = probe_writable_without_side_effects(path);
    let registered = list_projects_in(conn).unwrap_or_default();
    let matched_registered = registered
        .iter()
        .find(|p| crate::paths::same_path_canonical(&p.path, &canonical_path))
        .cloned();

    let cfg_path = config_path(path);
    let has_mesa_config = cfg_path.is_file();
    let toml_project_id = project_id_at(path);
    let (detected_work_mode, step_count) = if has_mesa_config {
        let read = read_config_at(path);
        (
            Some(normalize_work_mode(&read.config.work_mode)),
            read.config.steps.len(),
        )
    } else {
        (None, 0)
    };

    let copied_from_project = if matched_registered.is_none() {
        toml_project_id.as_deref().and_then(|pid| {
            registered
                .into_iter()
                .find(|p| {
                    p.id == pid
                        && !crate::paths::same_path_canonical(&p.path, &canonical_path)
                        && Path::new(&p.path).try_exists().unwrap_or(false)
                })
        })
    } else {
        None
    };

    let is_git_repo = path.join(".git").exists();
    let child_workspace_count = count_child_workspaces(conn, &canonical_path);
    let discovered_resource_count = discover_at(path).map(|v| v.len()).unwrap_or(0);

    ProjectDirInspectionDto {
        input_path,
        canonical_path,
        exists: true,
        is_dir: true,
        accessible: true,
        writable,
        is_empty,
        access_error: None,
        has_mesa_config,
        toml_project_id,
        detected_work_mode,
        step_count,
        is_git_repo,
        child_workspace_count,
        discovered_resource_count,
        matched_registered,
        copied_from_project,
    }
}

pub(super) fn load_registered_dto(conn: &Connection, key: &str) -> Result<ProjectDto, String> {
    let row = conn
        .query_row(
            "SELECT path, name, created_at, last_opened_at, default_agent, id, archived_at FROM projects WHERE path=?1",
            params![key],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, Option<String>>(5)?.unwrap_or_default(),
                    r.get::<_, Option<String>>(6)?,
                ))
            },
        )
        .map_err(|e| format!("读取已注册项目失败: {e}"))?;
    Ok(attach_work_mode(ProjectDto {
        id: row.5,
        path: row.0.clone(),
        name: row.1,
        created_at: row.2,
        last_opened_at: row.3,
        work_mode: "research".into(),
        default_agent: row.4,
        default_profiles: project_string_map(conn, &row.0, "default_profiles"),
        default_models: project_string_map(conn, &row.0, "default_models"),
        default_presets: project_default_presets(conn, &row.0),
        task_bindings: project_task_bindings(conn, &row.0),
        archived_at: row.6,
    }))
}

pub(super) fn update_related_tables_for_relocation(
    tx: &rusqlite::Transaction<'_>,
    pid: &str,
    old_path: &str,
    new_path: &str,
) -> Result<(), String> {
    for table in ["tasks", "runs"] {
        let has_table = tx
            .query_row(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1",
                params![table],
                |_| Ok(()),
            )
            .is_ok();
        if !has_table {
            continue;
        }
        let columns: Vec<String> = tx
            .prepare(&format!("PRAGMA table_info({table})"))
            .map_err(|e| e.to_string())?
            .query_map([], |r| r.get(1))
            .map_err(|e| e.to_string())?
            .collect::<Result<_, _>>()
            .map_err(|e| e.to_string())?;
        let has_pid = columns.iter().any(|c| c == "project_id");
        let has_root = columns.iter().any(|c| c == "project_root");
        if has_pid && has_root && !pid.is_empty() {
            tx.execute(
                &format!(
                    "UPDATE {table} SET project_id=COALESCE(project_id, ?1), project_root=?3 WHERE project_root=?2 OR project_id=?1"
                ),
                params![pid, old_path, new_path],
            )
            .map_err(|e| format!("关联旧任务项目路径失败：{e}"))?;
        } else if has_root {
            tx.execute(
                &format!("UPDATE {table} SET project_root=?2 WHERE project_root=?1"),
                params![old_path, new_path],
            )
            .map_err(|e| format!("更新任务项目路径失败：{e}"))?;
        }
    }
    Ok(())
}

#[cfg(test)]
pub(crate) fn register_at(
    conn: &Connection,
    path: &Path,
    name: &str,
    now: &str,
) -> Result<ProjectDto, String> {
    register_with_policy_at(conn, path, name, now, None)
}

pub(crate) fn register_with_policy_at(
    conn: &Connection,
    path: &Path,
    name: &str,
    now: &str,
    duplicate_policy: Option<&str>,
) -> Result<ProjectDto, String> {
    let meta = fs::metadata(path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            "目标文件夹不存在或所在磁盘已离线".to_string()
        } else if e.kind() == std::io::ErrorKind::PermissionDenied {
            "没有访问目标文件夹的权限".to_string()
        } else {
            format!("无法访问目标文件夹：{e}")
        }
    })?;
    if !meta.is_dir() {
        return Err("目标路径不是文件夹".into());
    }
    fs::read_dir(path)
        .map_err(|e| format!("无法读取目标文件夹（权限不足或磁盘离线）：{e}"))?;

    let key = canonical_key(path);

    // 1. 路径别名（软链 / 目录联接 / Windows 大小写 / 尾斜杠）命中已登记项目：复用原记录与原项目身份，绝不重复登记
    let existing_same_path: Option<(String, String, Option<String>)> = {
        let mut stmt = conn
            .prepare("SELECT path, name, id FROM projects")
            .map_err(|e| format!("查询已注册项目失败: {e}"))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            })
            .map_err(|e| format!("查询已注册项目失败: {e}"))?;
        let found = rows
            .flatten()
            .find(|(p, _, _)| crate::paths::same_path_canonical(p, &key));
        found
    };

    if let Some((stored_path, stored_name, stored_id)) = existing_same_path {
        let effective_name = if name.trim().is_empty() {
            stored_name
        } else {
            name.trim().to_string()
        };
        let resolved_id = match stored_id.filter(|s| !s.trim().is_empty()) {
            Some(pid) => pid,
            None => {
                if let Some(pid) = project_id_at(path) {
                    pid
                } else {
                    ensure_writable_for_registration(path)?;
                    let _guard = project_config_lock(path)?;
                    ensure_project_id_at(path)?
                }
            }
        };
        conn.execute(
            "UPDATE projects SET name=?2, last_opened_at=?3, id=?4 WHERE path=?1",
            params![stored_path, effective_name, now, resolved_id],
        )
        .map_err(|e| format!("更新已注册项目失败: {e}"))?;
        return load_registered_dto(conn, &stored_path);
    }

    // 名称为空时回落目录 basename，避免注册表出现无意义空名
    let name = if name.trim().is_empty() {
        Path::new(&key)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| key.clone())
    } else {
        name.trim().to_string()
    };

    ensure_writable_for_registration(path)?;

    // 2. 稳定身份（§4.6 & R06）：检测复制出来的旧项目 id 或已搬迁目录
    let mut toml_id = project_id_at(path);
    if let Some(pid) = toml_id.clone() {
        let moved: Option<String> = conn
            .query_row(
                "SELECT path FROM projects WHERE id=?1 AND path<>?2",
                params![pid, key],
                |r| r.get(0),
            )
            .ok();
        if let Some(old) = moved.as_deref() {
            let old_still_exists = !crate::paths::same_path_canonical(old, &key)
                && Path::new(old)
                    .try_exists()
                    .map_err(|e| format!("无法确认原项目位置：{e}"))?;
            if old_still_exists {
                if duplicate_policy == Some("fork_new_id") {
                    let _guard = project_config_lock(path)?;
                    let fresh_id = mint_fresh_project_id_at(path)?;
                    toml_id = Some(fresh_id);
                } else {
                    return Err(format!(
                        "同一项目身份的原目录仍存在：{old}。这是副本或另一个检出，不会自动当作搬家；请选择「作为新副本登记」分配独立身份，或使用「仅打开」"
                    ));
                }
            } else {
                let tx = conn
                    .unchecked_transaction()
                    .map_err(|e| format!("开始项目重定位失败：{e}"))?;
                tx.execute(
                    "UPDATE projects SET path=?2, name=?3, last_opened_at=?4 WHERE id=?1",
                    params![pid, key, name, now],
                )
                .map_err(|e| format!("重连已移动项目失败: {e}"))?;
                update_related_tables_for_relocation(&tx, &pid, old, &key)?;
                tx.commit()
                    .map_err(|e| format!("保存项目重定位失败：{e}"))?;
                let _ = crate::workspaces::relocate_repo_paths(&pid, old, &key);
                let _ = crate::coding::relocate_lane_repo_paths(&pid, old, &key);
                return load_registered_dto(conn, &key);
            }
        }
    }

    let id = match toml_id {
        Some(pid) => pid,
        None => {
            let _guard = project_config_lock(path)?;
            ensure_project_id_at(path)?
        }
    };
    conn.execute(
        "INSERT INTO projects(path, name, created_at, last_opened_at, id) VALUES(?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(path) DO UPDATE SET name=?2, last_opened_at=?4, id=?5",
        params![key, name, now, now, id],
    )
    .map_err(|e| format!("注册项目失败: {e}"))?;
    load_registered_dto(conn, &key)
}

pub(crate) fn relocate_project_in(
    conn: &Connection,
    old_path: &str,
    new_path: &Path,
    now: &str,
    allow_untagged_target: bool,
) -> Result<ProjectDto, String> {
    let old_trimmed = old_path.trim();
    if old_trimmed.is_empty() {
        return Err("缺少原项目路径".into());
    }
    let meta = fs::metadata(new_path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            "新位置不存在或所在磁盘已离线，原项目记录保持未变".to_string()
        } else if e.kind() == std::io::ErrorKind::PermissionDenied {
            "没有访问新位置文件夹的权限，原项目记录保持未变".to_string()
        } else {
            format!("无法访问新位置：{e}")
        }
    })?;
    if !meta.is_dir() {
        return Err("新位置不是文件夹".into());
    }
    fs::read_dir(new_path)
        .map_err(|e| format!("无法读取新位置文件夹（权限不足或磁盘离线）：{e}"))?;

    let new_key = canonical_key(new_path);

    let rows: Vec<(String, String, String)> = {
        let mut stmt = conn
            .prepare("SELECT path, name, COALESCE(id, '') FROM projects")
            .map_err(|e| format!("读取项目注册表失败: {e}"))?;
        let mapped = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(|e| format!("读取项目注册表失败: {e}"))?;
        mapped.flatten().collect()
    };

    let (stored_old_path, _stored_name, stored_id) = rows
        .iter()
        .find(|(p, _, _)| p == old_trimmed || crate::paths::same_path_canonical(p, old_trimmed))
        .cloned()
        .ok_or_else(|| "找不到要重新定位的原项目记录".to_string())?;

    if crate::paths::same_path_canonical(&stored_old_path, &new_key) && stored_old_path == new_key {
        return load_registered_dto(conn, &stored_old_path);
    }

    if rows.iter().any(|(p, _, _)| {
        p != &stored_old_path && (p == &new_key || crate::paths::same_path_canonical(p, &new_key))
    }) {
        return Err("所选新位置已经登记为另一个项目，不能合并覆盖原项目记录".into());
    }

    let target_toml_id = project_id_at(new_path);
    if !stored_id.is_empty() {
        match target_toml_id.as_deref() {
            Some(tid) if tid != stored_id => {
                return Err(
                    "所选文件夹带有另一个项目的身份标识（.ccode/project.toml id 不一致），已阻止把原项目的历史对话、连接与定时计划绑定过去".into(),
                );
            }
            None if !allow_untagged_target => {
                return Err(
                    "所选文件夹未检测到原项目的身份标识（.ccode/project.toml），为防止把旧历史与计划误绑到无关目录已中止；若确系原项目配置遗失请显式确认绑定，否则请用「添加已有文件夹」".into(),
                );
            }
            None => {
                bind_expected_project_id_at(new_path, &stored_id)?;
            }
            Some(_) => {}
        }
    }

    let final_id = if !stored_id.is_empty() {
        stored_id
    } else if let Some(tid) = target_toml_id {
        tid
    } else {
        ensure_writable_for_registration(new_path)?;
        let _guard = project_config_lock(new_path)?;
        ensure_project_id_at(new_path)?
    };

    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("开始项目重定位事务失败：{e}"))?;
    let changed = tx.execute(
        "UPDATE projects SET path=?2, last_opened_at=?3, id=?4 WHERE path=?1",
        params![stored_old_path, new_key, now, final_id],
    )
    .map_err(|e| format!("更新项目位置失败: {e}"))?;
    if changed != 1 {
        return Err("项目登记已发生变化，请刷新项目后再定位".into());
    }
    update_related_tables_for_relocation(&tx, &final_id, &stored_old_path, &new_key)?;
    let project = load_registered_dto(&tx, &new_key)?;
    tx.commit()
        .map_err(|e| format!("提交项目重定位失败：{e}"))?;

    let _ = crate::workspaces::relocate_repo_paths(&final_id, &stored_old_path, &new_key);
    let _ = crate::coding::relocate_lane_repo_paths(&final_id, &stored_old_path, &new_key);
    Ok(project)
}

pub(crate) fn cleanup_empty_new_project_dir_in(
    conn: &Connection,
    path: &Path,
) -> Result<bool, String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(format!("读取待清理目录状态失败：{e}")),
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Ok(false);
    }
    let key = canonical_key(path);
    let registered = list_projects_in(conn).unwrap_or_default();
    if registered
        .iter()
        .any(|p| crate::paths::same_path_canonical(&p.path, &key))
    {
        return Ok(false);
    }
    let mut entries = fs::read_dir(path).map_err(|e| format!("检查待清理目录失败：{e}"))?;
    if entries.next().is_some() {
        return Ok(false);
    }
    drop(entries);
    // 严格只调用 fs::remove_dir（非空必失败），绝不调用 remove_dir_all
    match fs::remove_dir(path) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Ok(false),
    }
}

#[tauri::command]
pub async fn inspect_project_dir(path: String) -> Result<ProjectDirInspectionDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = PathBuf::from(crate::sessions::expand_tilde(path.trim()));
        let conn = db()?;
        Ok(inspect_project_dir_in(&conn, &dir))
    })
    .await
    .map_err(|e| format!("检查项目文件夹失败: {e}"))?
}

#[tauri::command]
pub async fn relocate_project(
    old_path: String,
    new_path: String,
    allow_untagged_target: Option<bool>,
) -> Result<ProjectDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let new_dir = PathBuf::from(crate::sessions::expand_tilde(new_path.trim()));
        let conn = db()?;
        relocate_project_in(
            &conn,
            &crate::sessions::expand_tilde(old_path.trim()),
            &new_dir,
            &crate::sessions::now_iso(),
            allow_untagged_target.unwrap_or(false),
        )
    })
    .await
    .map_err(|e| format!("重新定位项目失败: {e}"))?
}

#[tauri::command]
pub async fn cleanup_empty_new_project_dir(path: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return Ok(false);
        }
        let dir = PathBuf::from(crate::sessions::expand_tilde(trimmed));
        let conn = db()?;
        cleanup_empty_new_project_dir_in(&conn, &dir)
    })
    .await
    .map_err(|e| format!("清理未完成的新建空目录失败: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projects::ensure_projects_table;

    fn mem_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        ensure_projects_table(&conn).unwrap();
        conn
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ccode-r06-{tag}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn r06_v06a_inspect_zero_write_and_alias_reuses_same_project_identity() {
        let conn = mem_db();
        let existing = temp_dir("open-only");
        fs::write(existing.join("notes.md"), "# 原始笔记\n").unwrap();

        // 1. 只读预检（对应「仅打开」前检查）：绝不在源目录生成 .ccode 或任何隐藏文件
        let info = inspect_project_dir_in(&conn, &existing);
        assert!(info.exists && info.is_dir && info.accessible && info.writable);
        assert!(!info.has_mesa_config);
        assert!(info.matched_registered.is_none());
        assert!(
            !existing.join(".ccode").exists(),
            "只读预检与仅打开绝不能在用户目录生成 .ccode"
        );

        // 2. 登记为项目：仅按需建 .ccode/project.toml，不强制建空论文目录树（无 papers/manuscript/figures 空目录）
        let reg1 = register_with_policy_at(
            &conn,
            &existing,
            "电解水稳定性",
            "2026-12-16T13:00:00Z",
            None,
        )
        .unwrap();
        assert!(!reg1.id.is_empty());
        assert!(existing.join(".ccode/project.toml").is_file());
        assert!(!existing.join("manuscript").exists(), "新登记项目不得强制生成空论文目录树");
        assert!(!existing.join("figures").exists());

        // 3. 从路径尾斜杠 / 平台大小写别名再次进入或登记：命中同一项目身份，注册表只有 1 条
        let mut alias_str = existing.to_string_lossy().into_owned();
        alias_str.push(std::path::MAIN_SEPARATOR);
        #[cfg(windows)]
        let alias_path = PathBuf::from(alias_str.to_uppercase());
        #[cfg(not(windows))]
        let alias_path = PathBuf::from(alias_str);

        let alias_info = inspect_project_dir_in(&conn, &alias_path);
        assert_eq!(
            alias_info.matched_registered.as_ref().map(|p| p.id.as_str()),
            Some(reg1.id.as_str()),
            "从别名路径预检必须认回原项目身份"
        );

        let reg2 = register_with_policy_at(
            &conn,
            &alias_path,
            "",
            "2026-12-16T13:05:00Z",
            None,
        )
        .unwrap();
        assert_eq!(reg2.id, reg1.id);
        assert_eq!(reg2.name, "电解水稳定性");
        assert_eq!(
            list_projects_in(&conn).unwrap().len(),
            1,
            "路径别名绝不能重复登记出第二条项目记录"
        );

        let _ = fs::remove_dir_all(&existing);
    }

    #[test]
    fn r06_v06b_copied_id_offline_readonly_relocate_mismatch_and_ghost_dir_cleanup() {
        let conn = mem_db();
        let orig = temp_dir("orig");
        let reg_orig = register_with_policy_at(
            &conn,
            &orig,
            "原课题",
            "2026-12-16T13:00:00Z",
            None,
        )
        .unwrap();

        // 1. 复制原项目目录（含相同 .ccode/project.toml id）：默认拒绝覆盖，支持 fork_new_id 生成新身份副本
        let copied = temp_dir("copied");
        fs::create_dir_all(copied.join(".ccode")).unwrap();
        fs::copy(
            orig.join(".ccode/project.toml"),
            copied.join(".ccode/project.toml"),
        )
        .unwrap();

        let inspect_copy = inspect_project_dir_in(&conn, &copied);
        assert_eq!(
            inspect_copy
                .copied_from_project
                .as_ref()
                .map(|p| p.id.as_str()),
            Some(reg_orig.id.as_str()),
            "预检必须识别复制自仍存活原项目的旧 id"
        );
        let strict_err = register_with_policy_at(
            &conn,
            &copied,
            "副本课题",
            "2026-12-16T13:01:00Z",
            None,
        )
        .unwrap_err();
        assert!(strict_err.contains("原目录仍存在"), "{strict_err}");

        let forked = register_with_policy_at(
            &conn,
            &copied,
            "副本课题",
            "2026-12-16T13:02:00Z",
            Some("fork_new_id"),
        )
        .unwrap();
        assert_ne!(forked.id, reg_orig.id, "作为新副本登记必须获得全新项目身份");
        assert_eq!(list_projects_in(&conn).unwrap().len(), 2);

        // 2. 离线/不存在路径：拒绝登记且不产生幽灵目录
        let offline = orig.parent().unwrap().join(format!("nonexistent-offline-{}", uuid::Uuid::new_v4()));
        assert!(register_with_policy_at(&conn, &offline, "离线", "2026-12-16T13:03:00Z", None).is_err());
        assert!(!offline.exists(), "离线/不存在路径失败时严禁建出幽灵目录");

        // 3. 只读配置文件/无写权限：拒绝写入且不脏注册表
        let ro_dir = temp_dir("readonly");
        fs::create_dir_all(ro_dir.join(".ccode")).unwrap();
        let ro_cfg = ro_dir.join(".ccode/project.toml");
        fs::write(&ro_cfg, "work_mode = \"research\"\n").unwrap();
        let mut perms = fs::metadata(&ro_cfg).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&ro_cfg, perms.clone()).unwrap();
        let ro_err =
            register_with_policy_at(&conn, &ro_dir, "只读目录", "2026-12-16T13:04:00Z", None)
                .unwrap_err();
        assert!(ro_err.contains("只读") || ro_err.contains("仅打开"), "{ro_err}");
        assert_eq!(list_projects_in(&conn).unwrap().len(), 2, "只读失败不得写入注册表");
        perms.set_readonly(false);
        let _ = fs::set_permissions(&ro_cfg, perms);

        // 4. 重新定位：拒绝把原项目绑到带另一项目 id 或无身份标识的无关目录；原目录搬迁后携带同 id 可平滑重定位
        let mismatch_err =
            relocate_project_in(&conn, &reg_orig.path, &copied, "2026-12-16T13:05:00Z", false)
                .unwrap_err();
        assert!(mismatch_err.contains("已经登记") || mismatch_err.contains("另一个项目"), "{mismatch_err}");

        let plain_untagged = temp_dir("untagged");
        let untagged_err = relocate_project_in(
            &conn,
            &reg_orig.path,
            &plain_untagged,
            "2026-12-16T13:05:00Z",
            false,
        )
        .unwrap_err();
        assert!(untagged_err.contains("未检测到原项目的身份标识"), "{untagged_err}");

        let moved_dest = orig.parent().unwrap().join(format!("ccode-r06-moved-{}", uuid::Uuid::new_v4()));
        fs::rename(&orig, &moved_dest).unwrap();
        let relocated = relocate_project_in(
            &conn,
            &reg_orig.path,
            &moved_dest,
            "2026-12-16T13:06:00Z",
            false,
        )
        .unwrap();
        assert_eq!(relocated.id, reg_orig.id, "重定位必须保留原项目身份");
        assert!(crate::paths::same_path_canonical(
            &relocated.path,
            &moved_dest.to_string_lossy()
        ));

        // 5. 半途取消的新建空目录自动清理，非空或已注册目录绝不误删
        let ghost_empty = temp_dir("ghost-empty");
        assert!(cleanup_empty_new_project_dir_in(&conn, &ghost_empty).unwrap());
        assert!(!ghost_empty.exists(), "新建取消留下的空目录必须被清理");

        let non_empty = temp_dir("non-empty");
        fs::write(non_empty.join("keep.txt"), "user data").unwrap();
        assert!(!cleanup_empty_new_project_dir_in(&conn, &non_empty).unwrap());
        assert!(non_empty.join("keep.txt").is_file(), "非空目录绝不能被清理");
        assert!(
            !cleanup_empty_new_project_dir_in(&conn, &moved_dest).unwrap(),
            "已注册项目即使为空也绝不误清理"
        );

        let _ = fs::remove_dir_all(&copied);
        let _ = fs::remove_dir_all(&ro_dir);
        let _ = fs::remove_dir_all(&plain_untagged);
        let _ = fs::remove_dir_all(&moved_dest);
        let _ = fs::remove_dir_all(&non_empty);
    }
}
