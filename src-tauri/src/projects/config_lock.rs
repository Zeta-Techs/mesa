//! 项目档案卡（`.ccode/project.toml`）的写锁：进程内互斥 + OS 文件锁，以及持锁读-改-写辅助。

use std::fs;
use std::path::Path;

use super::{read_config_at, write_config_at, ProjectConfigDto};

static PROJECT_CONFIG_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(crate) struct ProjectConfigGuard {
    _process: std::sync::MutexGuard<'static, ()>,
    _file: fs::File,
}

pub(crate) fn project_config_lock(root: &Path) -> Result<ProjectConfigGuard, String> {
    let process = PROJECT_CONFIG_MUTEX.lock().map_err(|_| "项目配置锁失效")?;
    let canonical = crate::paths::canonicalize_plain(root).map_err(|e| e.to_string())?;
    let key = format!(
        "project-{:x}",
        md5::compute(crate::paths::path_key(&canonical.to_string_lossy()))
    );
    let file = crate::storage::config_lock(&key)?;
    Ok(ProjectConfigGuard {
        _process: process,
        _file: file,
    })
}

/// 持 project_config_lock 读-改-写档案卡：闭包返回 `(是否写回, 结果)`。
/// 目录不存在（纯拼装调用）时无锁直通。调用方不得已持 project_config_lock（进程内锁不可重入）。
pub(crate) fn update_config_at<T>(
    project: &Path,
    edit: impl FnOnce(&mut ProjectConfigDto) -> Result<(bool, T), String>,
) -> Result<T, String> {
    let _guard = if project.is_dir() {
        Some(project_config_lock(project)?)
    } else {
        None
    };
    let mut cfg = read_config_at(project).config;
    let (changed, out) = edit(&mut cfg)?;
    if changed {
        write_config_at(project, &cfg)?;
    }
    Ok(out)
}
