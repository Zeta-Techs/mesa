//! 顶栏「待处理」与工作台收件箱的单次聚合快照（替代原先 App.tsx 开机强制隐藏挂载 17,000+ 行 WorkspacesPage）。
//!
//! 职责：
//! - 一次 `async fn + spawn_blocking` 返回全部已注册项目、活跃工作区与精简健康态、待核验产物、
//!   定时任务清单与 Agent 人工请求，消除前端冷启动时的隐藏大页挂载与 N+1 IPC 扇出；
//! - 全部只读探测沿用既有 `workspaces::health_impl`（`GIT_OPTIONAL_LOCKS=0`）、`pending_artifact_checks_impl`、
//!   `scheduler::list_schedules_sync` 与 `help_requests::list_help_requests_sync`，单源复用不另造逻辑。

use crate::help_requests::HelpRequestDto;
use crate::scheduler::ScheduleDto;
use crate::workspaces::{PendingArtifactDto, WorkspaceDto};
use serde::Serialize;
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxProjectLiteDto {
    pub path: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxWsHealthLiteDto {
    pub conflict: Option<bool>,
    pub stale_base: bool,
    pub ready_to_merge: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInboxSnapshotDto {
    pub projects: Vec<InboxProjectLiteDto>,
    pub workspaces: Vec<WorkspaceDto>,
    pub health: HashMap<String, InboxWsHealthLiteDto>,
    pub artifact_ready: Vec<PendingArtifactDto>,
    pub schedules: Vec<ScheduleDto>,
    pub help_requests: Vec<HelpRequestDto>,
}

const MAX_INBOX_HEALTH_PROBES: usize = 16;

fn build_snapshot() -> Result<AppInboxSnapshotDto, String> {
    let conn = crate::workspaces::db()?;
    let projects: Vec<InboxProjectLiteDto> = crate::projects::list_projects_in(&conn)
        .unwrap_or_default()
        .into_iter()
        .map(|p| InboxProjectLiteDto {
            path: p.path,
            name: p.name,
        })
        .collect();
    let workspaces: Vec<WorkspaceDto> = crate::workspaces::list_workspaces_sync()
        .unwrap_or_default()
        .into_iter()
        .filter(|w| w.status != "archived")
        .collect();
    let mut health = HashMap::new();
    for w in workspaces.iter().take(MAX_INBOX_HEALTH_PROBES) {
        if let Ok(h) = crate::workspaces::health_impl(&conn, &w.id) {
            health.insert(
                w.id.clone(),
                InboxWsHealthLiteDto {
                    conflict: h.conflict,
                    stale_base: h.stale_base,
                    ready_to_merge: h.ready_to_merge,
                },
            );
        }
    }
    let artifact_ready = crate::workspaces::pending_artifact_checks_impl(&conn);
    drop(conn);
    let schedules = crate::scheduler::list_schedules_sync().unwrap_or_default();
    let help_requests = crate::help_requests::list_help_requests_sync();
    Ok(AppInboxSnapshotDto {
        projects,
        workspaces,
        health,
        artifact_ready,
        schedules,
        help_requests,
    })
}

#[tauri::command]
pub async fn app_inbox_snapshot() -> Result<AppInboxSnapshotDto, String> {
    tauri::async_runtime::spawn_blocking(build_snapshot)
        .await
        .map_err(|e| format!("拉取待处理快照失败: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_returns_cleanly_on_isolated_test_config_root() {
        let snap = build_snapshot().expect("isolated config root should build snapshot cleanly");
        assert!(snap.health.len() <= MAX_INBOX_HEALTH_PROBES);
    }
}
