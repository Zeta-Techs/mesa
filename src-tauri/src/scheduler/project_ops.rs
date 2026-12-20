//! 项目归档、搬迁与跨机移交对应用级 `schedules.json` 的联动操作（R09 / V09A / V09B，自 `scheduler.rs` 外抽）。

use super::{read_schedules_at, sched_lock, schedules_path, write_schedules_at, Schedule};
use std::path::Path;

/// R09：按项目根统计（已启用计划名, 已暂停计划名）。
pub(crate) fn list_project_schedule_states_at(
    store: &Path,
    project_root: &Path,
) -> (Vec<String>, Vec<String>) {
    let Ok(list) = read_schedules_at(store) else {
        return (Vec::new(), Vec::new());
    };
    let root = project_root.to_string_lossy();
    let mut enabled = Vec::new();
    let mut paused = Vec::new();
    for t in list {
        if crate::paths::same_path_canonical(&t.project_root, root.as_ref()) {
            if t.enabled {
                enabled.push(t.name);
            } else {
                paused.push(t.name);
            }
        }
    }
    (enabled, paused)
}

pub(crate) fn list_project_schedule_states(project_root: &Path) -> (Vec<String>, Vec<String>) {
    let Ok(store) = schedules_path() else {
        return (Vec::new(), Vec::new());
    };
    let Ok(_g) = sched_lock() else {
        return (Vec::new(), Vec::new());
    };
    list_project_schedule_states_at(&store, project_root)
}

/// R09：项目归档时显式暂停该项目下全部已启用计划（恢复归档项目时绝不自动重启）。
pub(crate) fn pause_schedules_for_project_at(
    store: &Path,
    project_root: &Path,
    reason: &str,
) -> Result<Vec<String>, String> {
    let mut list = read_schedules_at(store)?;
    let root = project_root.to_string_lossy();
    let mut paused_names = Vec::new();
    for t in &mut list {
        if crate::paths::same_path_canonical(&t.project_root, root.as_ref()) && t.enabled {
            t.enabled = false;
            t.paused_reason = Some(reason.to_string());
            paused_names.push(t.name.clone());
        }
    }
    if !paused_names.is_empty() {
        write_schedules_at(store, &list)?;
    }
    Ok(paused_names)
}

pub(crate) fn pause_schedules_for_project(
    project_root: &Path,
    reason: &str,
) -> Result<Vec<String>, String> {
    let _g = sched_lock()?;
    let store = schedules_path()?;
    pause_schedules_for_project_at(&store, project_root, reason)
}

/// R09 / B04：搬迁前预检项目关联的定时计划存储是否可读可写，避免搬迁完成后才发现无法改绑。
pub(crate) fn preflight_relocate_schedules_at(
    store: &Path,
    old_root: &Path,
) -> Result<usize, String> {
    let list = read_schedules_at(store)?;
    let old_s = old_root.to_string_lossy();
    let count = list
        .iter()
        .filter(|t| crate::paths::same_path_canonical(&t.project_root, old_s.as_ref()))
        .count();
    if count == 0 {
        return Ok(0);
    }
    let parent = store
        .parent()
        .ok_or_else(|| "定时计划配置缺少上级目录".to_string())?;
    std::fs::create_dir_all(parent)
        .map_err(|e| format!("定时计划目录不可访问（{}）：{e}", parent.display()))?;
    let probe = parent.join(format!(".mesa-sched-probe-{}", uuid::Uuid::new_v4().simple()));
    std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&probe)
        .map_err(|e| format!("定时计划目录不可写（{}）：{e}", parent.display()))?;
    let _ = std::fs::remove_file(&probe);
    if store.exists() {
        std::fs::OpenOptions::new()
            .write(true)
            .open(store)
            .map_err(|e| format!("定时计划文件不可写（{}）：{e}", store.display()))?;
    }
    Ok(count)
}

pub(crate) fn preflight_relocate_schedules(old_root: &Path) -> Result<usize, String> {
    let _g = sched_lock()?;
    let store = schedules_path()?;
    preflight_relocate_schedules_at(&store, old_root)
}

/// R09：项目搬迁成功后同步迁移关联定时计划的 `project_root`。
pub(crate) fn relocate_schedules_for_project_at(
    store: &Path,
    old_root: &Path,
    new_root: &Path,
) -> Result<usize, String> {
    let mut list = read_schedules_at(store)?;
    let old_s = old_root.to_string_lossy();
    let new_s = new_root.to_string_lossy().into_owned();
    let mut count = 0usize;
    for t in &mut list {
        if crate::paths::same_path_canonical(&t.project_root, old_s.as_ref()) {
            t.project_root = new_s.clone();
            count += 1;
        }
    }
    if count > 0 {
        write_schedules_at(store, &list)?;
    }
    Ok(count)
}

pub(crate) fn relocate_schedules_for_project(
    old_root: &Path,
    new_root: &Path,
) -> Result<usize, String> {
    let _g = sched_lock()?;
    let store = schedules_path()?;
    relocate_schedules_for_project_at(&store, old_root, new_root)
}

/// R09：跨机移交导出项目计划副本——剥离运行历史与本机连接引用，并强制置为暂停态。
pub(crate) fn export_paused_schedules_for_project_at(
    store: &Path,
    project_root: &Path,
) -> Vec<Schedule> {
    let Ok(list) = read_schedules_at(store) else {
        return Vec::new();
    };
    let root = project_root.to_string_lossy();
    list.into_iter()
        .filter(|t| crate::paths::same_path_canonical(&t.project_root, root.as_ref()))
        .map(|mut t| {
            t.enabled = false;
            t.project_root.clear();
            t.name = crate::sessions::redact_sensitive_text(&t.name);
            t.paused_reason = Some("跨机导入默认保持暂停".to_string());
            t.consecutive_failures = 0;
            t.followup_probe_hash = None;
            t.continuation = None;
            t.profile_id = None;
            t.history.clear();
            t.pending_events.clear();
            t.missed_events.clear();
            t.event_inflight = None;
            t.last_run_at = None;
            t.last_status = None;
            t.last_slot_at = None;
            t.grant_request = None;
            t.grant_once = None;
            t
        })
        .collect()
}

pub(crate) fn export_paused_schedules_for_project(project_root: &Path) -> Vec<Schedule> {
    let Ok(store) = schedules_path() else {
        return Vec::new();
    };
    let Ok(_g) = sched_lock() else {
        return Vec::new();
    };
    export_paused_schedules_for_project_at(&store, project_root)
}

/// R09：跨机移交导入项目计划——重新分配独立计划 ID、绑定新项目目录，且**无条件保持 `enabled = false` 不自动重启**。
pub(crate) fn import_paused_schedules_for_project_at(
    store: &Path,
    new_project_root: &Path,
    incoming: &[Schedule],
) -> Result<Vec<String>, String> {
    if incoming.is_empty() {
        return Ok(Vec::new());
    }
    let mut list = read_schedules_at(store)?;
    let new_root = new_project_root.to_string_lossy().into_owned();
    let mut imported_names = Vec::new();
    for item in incoming {
        let mut cloned = item.clone();
        cloned.id = uuid::Uuid::new_v4().to_string();
        cloned.project_root = new_root.clone();
        cloned.enabled = false;
        cloned.paused_reason = Some("跨机导入默认保持暂停，需核对连接后手动启用".to_string());
        cloned.profile_id = None;
        cloned.history.clear();
        cloned.pending_events.clear();
        cloned.missed_events.clear();
        cloned.event_inflight = None;
        cloned.last_run_at = None;
        cloned.last_status = None;
        cloned.last_slot_at = None;
        cloned.grant_request = None;
        cloned.grant_once = None;
        cloned.consecutive_failures = 0;
        cloned.followup_probe_hash = None;
        cloned.continuation = None;
        imported_names.push(cloned.name.clone());
        list.push(cloned);
    }
    write_schedules_at(store, &list)?;
    Ok(imported_names)
}

pub(crate) fn import_paused_schedules_for_project(
    new_project_root: &Path,
    incoming: &[Schedule],
) -> Result<Vec<String>, String> {
    if incoming.is_empty() {
        return Ok(Vec::new());
    }
    let _g = sched_lock()?;
    let store = schedules_path()?;
    import_paused_schedules_for_project_at(&store, new_project_root, incoming)
}
