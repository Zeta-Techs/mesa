//! 网关移除前的全量实际消费者枚举、迁移改绑与依赖扫描失败保护（R15 · V15A / V15B，关闭 M11）：
//! - 统一枚举一个网关的全部实际消费者：
//!   1. 绑定到该网关的各 Agent 连接（`bindings.json`）；
//!   2. 内置 AI 功能默认连接与分项连接（`settings.ai_profile_id` / `settings.ai_profiles` 中的 `gw:<id>` 及绑定连接 ID）；
//!   3. 出图模型默认网关（`settings.image_gen_gateway_id`）；
//!   4. 项目默认连接与专属岗位/步骤绑定（`projects.default_profiles` / `projects.task_bindings`）；
//!   5. 显式绑定连接的目标任务（`tasks.profile_id`）；
//!   6. 定时计划（`schedules.json`）；
//! - **依赖扫描失败绝不当作零引用（V15B）**：任一数据源读取或解析失败均记入 `failed_scopes` 并置 `scan_status = "unknown"`、
//!   `can_delete = false`；在执行删除前后端再次复查，只要 `scan_status != "complete"` 立即拒绝删除并完整保留原网关与密钥；
//! - 支持在删除前将消费者一键迁移至另一存活网关（重绑 Agent 连接 + 改写 `gw:<old> → gw:<target>` 及 `image_gen_gateway_id`）。

use super::{store_lock, Binding, Gateway, ProfileStore};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GatewayConsumerItemDto {
    /// agent_binding | builtin_ai | image_gen | project_binding | task_goal | schedule
    pub category: String,
    pub label: String,
    pub ref_id: String,
    pub migratable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GatewayMigrationCandidateDto {
    pub gateway_id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GatewayConsumerReportDto {
    pub gateway_id: String,
    pub gateway_name: String,
    /// complete | unknown
    pub scan_status: String,
    pub failed_scopes: Vec<String>,
    pub can_delete: bool,
    pub consumers: Vec<GatewayConsumerItemDto>,
    pub bound_profile_ids: Vec<String>,
    pub migration_candidates: Vec<GatewayMigrationCandidateDto>,
}

#[derive(Debug, Deserialize)]
struct MinimalScheduleRow {
    #[serde(default)]
    name: String,
    #[serde(default)]
    profile_id: Option<String>,
    #[serde(default = "default_true")]
    enabled: bool,
}

fn default_true() -> bool {
    true
}

fn ai_feature_label(key: &str) -> &str {
    match key {
        "translate" => "翻译",
        "summarize" => "摘要",
        "commit" => "提交说明",
        "pr" => "PR 描述",
        "retitle" => "会话标题",
        other => other,
    }
}

/// 纯数据扫描内核（支持单测注入网关/绑定结果、临时 settings.json、schedules.json 与内存 SQLite，模拟任一源损坏失败）。
pub(crate) fn inspect_gateway_consumers_from_sources(
    gateway_id: &str,
    gateways_res: Result<Vec<Gateway>, String>,
    bindings_res: Result<Vec<Binding>, String>,
    settings_path: Option<&Path>,
    schedules_path: Option<&Path>,
    db_res: Result<Connection, String>,
) -> GatewayConsumerReportDto {
    let gid = gateway_id.trim();
    let gw_direct_ref = crate::direct_llm::make_direct_gateway_id(gid);
    let mut failed_scopes: Vec<String> = Vec::new();
    let mut consumers: Vec<GatewayConsumerItemDto> = Vec::new();
    let mut bound_profile_ids: Vec<String> = Vec::new();
    let mut gateway_name = gid.to_string();
    let mut migration_candidates: Vec<GatewayMigrationCandidateDto> = Vec::new();

    match gateways_res {
        Ok(gws) => {
            if let Some(found) = gws.iter().find(|g| g.id == gid) {
                gateway_name = found.name.clone();
            }
            for g in gws {
                if g.id != gid {
                    migration_candidates.push(GatewayMigrationCandidateDto {
                        gateway_id: g.id,
                        name: g.name,
                    });
                }
            }
        }
        Err(e) => failed_scopes.push(format!("网关目录（gateways.json）：{e}")),
    }

    match bindings_res {
        Ok(bindings) => {
            for b in bindings {
                if b.gateway_id.as_deref() == Some(gid) {
                    bound_profile_ids.push(b.id.clone());
                    consumers.push(GatewayConsumerItemDto {
                        category: "agent_binding".into(),
                        label: format!("Agent 连接 · {}「{}」", b.agent, b.name),
                        ref_id: b.id,
                        migratable: true,
                    });
                }
            }
        }
        Err(e) => failed_scopes.push(format!("Agent 连接绑定（bindings.json）：{e}")),
    }

    let mut target_refs: HashSet<String> = bound_profile_ids.iter().cloned().collect();
    target_refs.insert(gw_direct_ref.clone());

    // 1. settings.json：出图默认网关、内置 AI 总连接与分项连接、Agent 默认连接
    if let Some(spath) = settings_path {
        match crate::settings::read_checked(spath) {
            Ok(s) => {
                if s.image_gen_gateway_id.as_deref() == Some(gid) {
                    let model_note = s
                        .image_gen_model
                        .as_deref()
                        .filter(|m| !m.trim().is_empty())
                        .unwrap_or("默认出图模型");
                    consumers.push(GatewayConsumerItemDto {
                        category: "image_gen".into(),
                        label: format!("出图模型默认网关（{model_note}）"),
                        ref_id: gid.to_string(),
                        migratable: true,
                    });
                }
                if let Some(ref pid) = s.ai_profile_id {
                    if target_refs.contains(pid) {
                        consumers.push(GatewayConsumerItemDto {
                            category: "builtin_ai".into(),
                            label: "内置 AI 功能全局默认连接".into(),
                            ref_id: pid.clone(),
                            migratable: true,
                        });
                    }
                }
                if let Some(ref map) = s.ai_profiles {
                    for (fn_key, pid) in map {
                        if target_refs.contains(pid) {
                            consumers.push(GatewayConsumerItemDto {
                                category: "builtin_ai".into(),
                                label: format!("内置 AI 分项 · {}", ai_feature_label(fn_key)),
                                ref_id: pid.clone(),
                                migratable: true,
                            });
                        }
                    }
                }
                if let Some(ref map) = s.default_profiles {
                    for (agent_id, pid) in map {
                        if target_refs.contains(pid) {
                            consumers.push(GatewayConsumerItemDto {
                                category: "agent_default".into(),
                                label: format!("Agent 默认连接 · {agent_id}"),
                                ref_id: pid.clone(),
                                migratable: true,
                            });
                        }
                    }
                }
                if let Some(ref map) = s.active_global_profiles {
                    for (agent_id, pid) in map {
                        if target_refs.contains(pid) {
                            consumers.push(GatewayConsumerItemDto {
                                category: "global_active".into(),
                                label: format!("已设为全局配置 · {agent_id}"),
                                ref_id: pid.clone(),
                                migratable: true,
                            });
                        }
                    }
                }
            }
            Err(e) => failed_scopes.push(format!("应用设置（settings.json）：{e}")),
        }
    }

    // 2. app.db：projects 表（default_profiles / task_bindings）与 tasks 表（显式绑定目标）
    match db_res {
        Ok(conn) => {
            match conn.prepare("SELECT name, path, default_profiles, task_bindings FROM projects") {
                Ok(mut stmt) => {
                    match stmt.query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0).unwrap_or_default(),
                            r.get::<_, String>(1).unwrap_or_default(),
                            r.get::<_, String>(2).unwrap_or_default(),
                            r.get::<_, String>(3).unwrap_or_default(),
                        ))
                    }) {
                        Ok(rows) => {
                            for row_res in rows {
                                match row_res {
                                    Ok((name, path, defaults_raw, bindings_raw)) => {
                                        let disp = if name.trim().is_empty() { &path } else { &name };
                                        if !defaults_raw.trim().is_empty() {
                                            match serde_json::from_str::<serde_json::Value>(&defaults_raw) {
                                                Ok(v) => {
                                                    if let Some(obj) = v.as_object() {
                                                        for (agent_k, val) in obj {
                                                            if let Some(pid) = val.as_str() {
                                                                if target_refs.contains(pid) {
                                                                    consumers.push(GatewayConsumerItemDto {
                                                                        category: "project_binding".into(),
                                                                        label: format!("项目「{disp}」默认连接（{agent_k}）"),
                                                                        ref_id: pid.to_string(),
                                                                        migratable: true,
                                                                    });
                                                                }
                                                            }
                                                        }
                                                    }
                                                }
                                                Err(e) => failed_scopes.push(format!("项目「{disp}」默认绑定解析失败：{e}")),
                                            }
                                        }
                                        if !bindings_raw.trim().is_empty() {
                                            match serde_json::from_str::<serde_json::Value>(&bindings_raw) {
                                                Ok(v) => {
                                                    if let Some(obj) = v.as_object() {
                                                        for (slot_k, slot_v) in obj {
                                                            let slot_pid = slot_v
                                                                .get("profile")
                                                                .and_then(|x| x.as_str())
                                                                .or_else(|| slot_v.as_str());
                                                            if let Some(pid) = slot_pid {
                                                                if target_refs.contains(pid) {
                                                                    consumers.push(GatewayConsumerItemDto {
                                                                        category: "project_binding".into(),
                                                                        label: format!("项目「{disp}」岗位/步骤槽（{slot_k}）"),
                                                                        ref_id: pid.to_string(),
                                                                        migratable: true,
                                                                    });
                                                                }
                                                            }
                                                        }
                                                    }
                                                }
                                                Err(e) => failed_scopes.push(format!("项目「{disp}」岗位绑定解析失败：{e}")),
                                            }
                                        }
                                    }
                                    Err(e) => failed_scopes.push(format!("读取项目行失败：{e}")),
                                }
                            }
                        }
                        Err(e) => failed_scopes.push(format!("查询项目绑定失败：{e}")),
                    }
                }
                Err(e) => {
                    if !e.to_string().contains("no such table") {
                        failed_scopes.push(format!("读取项目表（projects）失败：{e}"));
                    }
                }
            }

            match conn.prepare("SELECT name, profile_id FROM tasks WHERE profile_id IS NOT NULL") {
                Ok(mut stmt) => match stmt.query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0).unwrap_or_default(),
                        r.get::<_, String>(1).unwrap_or_default(),
                    ))
                }) {
                    Ok(rows) => {
                        for row_res in rows {
                            match row_res {
                                Ok((tname, pid)) => {
                                    if target_refs.contains(&pid) {
                                        consumers.push(GatewayConsumerItemDto {
                                            category: "task_goal".into(),
                                            label: format!("目标任务「{tname}」"),
                                            ref_id: pid,
                                            migratable: true,
                                        });
                                    }
                                }
                                Err(e) => failed_scopes.push(format!("读取目标任务行失败：{e}")),
                            }
                        }
                    }
                    Err(e) => failed_scopes.push(format!("查询目标任务表失败：{e}")),
                },
                Err(e) => {
                    if !e.to_string().contains("no such table") {
                        failed_scopes.push(format!("读取目标任务表（tasks）失败：{e}"));
                    }
                }
            }
        }
        Err(e) => failed_scopes.push(format!("应用数据库（app.db）：{e}")),
    }

    // 3. schedules.json：定时巡检与计划任务
    if let Some(sch_path) = schedules_path {
        match std::fs::read_to_string(sch_path) {
            Ok(raw) => match serde_json::from_str::<Vec<MinimalScheduleRow>>(&raw) {
                Ok(rows) => {
                    for s in rows {
                        if let Some(pid) = s.profile_id {
                            if target_refs.contains(&pid) {
                                let state_tag = if s.enabled { "启用中" } else { "已暂停" };
                                consumers.push(GatewayConsumerItemDto {
                                    category: "schedule".into(),
                                    label: format!("定时任务「{}」（{state_tag}）", s.name),
                                    ref_id: pid,
                                    migratable: true,
                                });
                            }
                        }
                    }
                }
                Err(e) => failed_scopes.push(format!("定时计划（schedules.json）解析失败：{e}")),
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => failed_scopes.push(format!("定时计划（schedules.json）读取失败：{e}")),
        }
    }

    let is_complete = failed_scopes.is_empty();
    GatewayConsumerReportDto {
        gateway_id: gid.to_string(),
        gateway_name,
        scan_status: if is_complete { "complete" } else { "unknown" }.into(),
        failed_scopes,
        can_delete: is_complete,
        consumers,
        bound_profile_ids,
        migration_candidates,
    }
}

pub(crate) fn inspect_gateway_consumers_live(gateway_id: &str) -> GatewayConsumerReportDto {
    let gws = crate::gateway_store::load_gateways();
    let bindings = crate::gateway_store::load_bindings();
    let spath = crate::settings::settings_path().ok();
    let sch_path = crate::scheduler::schedules_path().ok();
    let db = crate::sessions::open_db();
    inspect_gateway_consumers_from_sources(
        gateway_id,
        gws,
        bindings,
        spath.as_deref(),
        sch_path.as_deref(),
        db,
    )
}

fn rewrite_direct_gateway_in_db(conn: &Connection, from_ref: &str, to_ref: &str) -> Result<(), String> {
    if let Ok(mut stmt) = conn.prepare("SELECT path, default_profiles, task_bindings FROM projects") {
        let rows: Vec<(String, String, String)> = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0).unwrap_or_default(),
                    r.get::<_, String>(1).unwrap_or_default(),
                    r.get::<_, String>(2).unwrap_or_default(),
                ))
            })
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .collect();
        for (path, def_raw, bind_raw) in rows {
            let needle = format!("\"{from_ref}\"");
            let repl = format!("\"{to_ref}\"");
            if def_raw.contains(&needle) || bind_raw.contains(&needle) {
                let next_def = def_raw.replace(&needle, &repl);
                let next_bind = bind_raw.replace(&needle, &repl);
                conn.execute(
                    "UPDATE projects SET default_profiles=?1, task_bindings=?2 WHERE path=?3",
                    params![next_def, next_bind, path],
                )
                .map_err(|e| e.to_string())?;
            }
        }
    }
    let _ = conn.execute(
        "UPDATE tasks SET profile_id=?1 WHERE profile_id=?2",
        params![to_ref, from_ref],
    );
    Ok(())
}

#[tauri::command]
pub async fn inspect_gateway_consumers(
    gateway_id: String,
) -> Result<GatewayConsumerReportDto, String> {
    tauri::async_runtime::spawn_blocking(move || Ok(inspect_gateway_consumers_live(&gateway_id)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn remove_gateway_with_options(
    gateway_id: String,
    migrate_to_gateway_id: Option<String>,
    unbind_profiles: bool,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = ProfileStore::new()?;
        let gid = gateway_id.trim().to_string();
        if gid.is_empty() {
            return Err("网关 ID 不能为空".into());
        }

        // 执行端重查全部依赖范围：若存在任何未知/读取失败的依赖源，必须拒绝删除并保留原连接（V15B）
        let report = inspect_gateway_consumers_live(&gid);
        if report.scan_status != "complete" || !report.failed_scopes.is_empty() {
            return Err(format!(
                "依赖影响范围未知（{}），已保留原网关连接与密钥，未执行删除",
                report.failed_scopes.join("；")
            ));
        }

        if let Some(target_gid) = migrate_to_gateway_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if target_gid == gid {
                return Err("迁移目标网关不能与待删除网关相同".into());
            }
            {
                let _g = store_lock()?;
                let gateways = crate::gateway_store::load_gateways()?;
                let target_gw = gateways
                    .iter()
                    .find(|g| g.id == target_gid)
                    .ok_or_else(|| "所选迁移目标网关不存在，已保留原网关".to_string())?;
                let mut bindings = crate::gateway_store::load_bindings()?;
                // 迁移前核验所有待换绑的 Agent 槽位在目标网关均已配置，防止迁移后变成缺槽死连接（R15）
                for b in &bindings {
                    if b.gateway_id.as_deref() == Some(gid.as_str()) {
                        let slot = crate::gateway_store::slot_for_agent(&b.agent, b.protocol.as_deref());
                        if crate::gateway_store::slot_url(&target_gw.slots, slot).is_none() {
                            return Err(format!(
                                "目标网关「{}」未配置「{}」所需协议槽位，已保留原网关未迁移",
                                target_gw.name, b.name
                            ));
                        }
                    }
                }
                let mut changed = false;
                for b in &mut bindings {
                    if b.gateway_id.as_deref() == Some(gid.as_str()) {
                        b.gateway_id = Some(target_gid.to_string());
                        changed = true;
                    }
                }
                if changed {
                    crate::gateway_store::save_bindings(&bindings)?;
                }
                let old_ref = crate::direct_llm::make_direct_gateway_id(&gid);
                let new_ref = crate::direct_llm::make_direct_gateway_id(target_gid);
                let rewrites = vec![(old_ref.clone(), new_ref.clone())];
                crate::gateway_store::apply_rewrites_to_settings_and_schedules(&rewrites)?;
                let spath = crate::settings::settings_path()?;
                if spath.exists() {
                    let mut cur = crate::settings::read_checked(&spath)?;
                    if cur.image_gen_gateway_id.as_deref() == Some(gid.as_str()) {
                        cur.image_gen_gateway_id = Some(target_gid.to_string());
                        crate::settings::write_to(&spath, &cur)?;
                    }
                }
                let conn = crate::sessions::open_db()?;
                rewrite_direct_gateway_in_db(&conn, &old_ref, &new_ref)?;
            }
            return store.delete_gateway(&gid);
        }

        if !report.bound_profile_ids.is_empty() {
            if !unbind_profiles {
                return Err("该网关仍有绑定的 Agent 连接，请先选择迁移目标或确认一并解绑".into());
            }
            for pid in &report.bound_profile_ids {
                store.delete(pid)?;
            }
        }
        store.delete_gateway(&gid)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn sample_gateway(id: &str, name: &str) -> Gateway {
        serde_json::from_value(serde_json::json!({
            "id": id,
            "name": name,
        }))
        .unwrap()
    }

    fn sample_binding(id: &str, agent: &str, name: &str, gateway_id: &str) -> Binding {
        serde_json::from_value(serde_json::json!({
            "id": id,
            "agent": agent,
            "name": name,
            "kind": "api",
            "gatewayId": gateway_id,
            "models": ["gpt-5"],
        }))
        .unwrap()
    }

    #[test]
    fn r15_v15a_enumerates_all_direct_and_bound_gateway_consumers_even_without_agent_bindings() {
        let tmp = std::env::temp_dir().join(format!("mesa-r15-gw-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();

        let settings_file = tmp.join("settings.json");
        let mut s = crate::settings::AppSettingsDto::default();
        s.image_gen_gateway_id = Some("gw-main".into());
        s.image_gen_model = Some("gpt-image-1".into());
        s.ai_profile_id = Some("gw:gw-main".into());
        s.ai_profiles = Some(BTreeMap::from([
            ("translate".into(), "gw:gw-main".into()),
            ("commit".into(), "p-claude-1".into()),
        ]));
        crate::settings::write_to(&settings_file, &s).unwrap();

        let schedules_file = tmp.join("schedules.json");
        std::fs::write(
            &schedules_file,
            r#"[{"name":"每周一 HER 巡检","profile_id":"gw:gw-main","enabled":true}]"#,
        )
        .unwrap();

        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE projects (name TEXT, path TEXT PRIMARY KEY, default_profiles TEXT, task_bindings TEXT);
             CREATE TABLE tasks (id TEXT PRIMARY KEY, name TEXT, profile_id TEXT);",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO projects(name, path, default_profiles, task_bindings) VALUES (?1, ?2, ?3, ?4)",
            params![
                "HER 综述",
                "/tmp/her",
                r#"{"codex":"p-claude-1"}"#,
                r#"{"assistant":{"profile":"gw:gw-main","model":"gpt-4o-mini"}}"#
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO tasks(id, name, profile_id) VALUES ('t1', '整理筛选表', 'gw:gw-main')",
            [],
        )
        .unwrap();

        let report = inspect_gateway_consumers_from_sources(
            "gw-main",
            Ok(vec![
                sample_gateway("gw-main", "主力网关"),
                sample_gateway("gw-backup", "备用网关"),
            ]),
            Ok(vec![sample_binding(
                "p-claude-1",
                "claude-code",
                "主力 Claude",
                "gw-main",
            )]),
            Some(&settings_file),
            Some(&schedules_file),
            Ok(conn),
        );

        assert_eq!(report.scan_status, "complete");
        assert!(report.can_delete);
        assert_eq!(report.migration_candidates.len(), 1);
        assert_eq!(report.migration_candidates[0].gateway_id, "gw-backup");

        let cats: HashSet<&str> = report.consumers.iter().map(|c| c.category.as_str()).collect();
        assert!(cats.contains("agent_binding"));
        assert!(cats.contains("image_gen"));
        assert!(cats.contains("builtin_ai"));
        assert!(cats.contains("project_binding"));
        assert!(cats.contains("task_goal"));
        assert!(cats.contains("schedule"));
        assert!(report.consumers.len() >= 7);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn r15_v15b_scan_failure_marks_unknown_and_blocks_gateway_deletion() {
        let tmp = std::env::temp_dir().join(format!("mesa-r15-gw-err-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();

        // 注入损坏的 schedules.json 模拟依赖扫描失败（不能静默当作 0 引用放行！）
        let bad_schedules = tmp.join("schedules.json");
        std::fs::write(&bad_schedules, "{ broken json ").unwrap();

        let report = inspect_gateway_consumers_from_sources(
            "gw-main",
            Ok(vec![sample_gateway("gw-main", "主力网关")]),
            Ok(vec![]),
            None,
            Some(&bad_schedules),
            Err("SQLite busy / locked".into()),
        );

        assert_eq!(report.scan_status, "unknown");
        assert!(!report.can_delete, "扫描失败时必须禁止删除并保留原连接");
        assert_eq!(report.failed_scopes.len(), 2);
        assert!(report.failed_scopes.iter().any(|s| s.contains("app.db")));
        assert!(report
            .failed_scopes
            .iter()
            .any(|s| s.contains("schedules.json")));

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
