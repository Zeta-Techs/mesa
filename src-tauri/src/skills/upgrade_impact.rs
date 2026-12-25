//! 工具升级/删除前依赖影响预览、选择性按项目版本升级、活动任务待重载保留及删除前解绑（R19 · V19A / V19B）。

use super::project_binding::*;
use super::*;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ToolDiffFileInputDto {
    pub path: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewToolImpactInputDto {
    /// skill | mcp
    pub tool_kind: String,
    pub tool_name: String,
    /// upgrade | delete
    pub action: String,
    pub proposed_files: Option<Vec<ToolDiffFileInputDto>>,
    pub proposed_digest: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ToolUpgradeFileDiffDto {
    pub path: String,
    pub before: String,
    pub after: String,
    /// added | modified | removed | unchanged
    pub change_kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AffectedActiveRunDto {
    pub run_id: String,
    pub agent: String,
    pub task_label: String,
    pub current_frozen_digest: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AffectedProjectToolImpactDto {
    pub project_path: String,
    pub project_name: String,
    pub current_pinned_digest: Option<String>,
    pub in_project_pool: bool,
    pub affected_steps: Vec<String>,
    pub affected_schedules: Vec<String>,
    pub affected_task_packs: Vec<String>,
    pub active_runs: Vec<AffectedActiveRunDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ToolImpactPreviewDto {
    pub tool_kind: String,
    pub tool_name: String,
    pub action: String,
    pub old_digest: Option<String>,
    pub new_digest: Option<String>,
    pub file_diffs: Vec<ToolUpgradeFileDiffDto>,
    pub affected_projects: Vec<AffectedProjectToolImpactDto>,
    pub global_task_packs: Vec<String>,
    pub distributed_agents: Vec<String>,
    pub global_multi_version_supported: bool,
    pub multi_version_impact_notice: Option<String>,
    pub scan_complete: bool,
    pub unknown_impact_reasons: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplySelectiveToolActionInputDto {
    /// skill | mcp
    pub tool_kind: String,
    pub tool_name: String,
    /// upgrade | unbind
    pub mode: String,
    pub selected_project_paths: Vec<String>,
    pub target_new_digest: Option<String>,
    pub proposed_files: Option<Vec<ToolDiffFileInputDto>>,
    pub sync_global_cli_targets: Option<bool>,
    pub confirm_global_single_version_impact: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectToolActionReceiptDto {
    pub project_path: String,
    pub project_name: String,
    /// upgraded | unbound | untouched_preserved | conflict | failed
    pub outcome: String,
    pub selected_digest_after: Option<String>,
    pub pending_reload_run_ids: Vec<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ApplySelectiveToolActionResultDto {
    pub mode: String,
    pub tool_kind: String,
    pub tool_name: String,
    pub partial_failure: bool,
    pub receipts: Vec<ProjectToolActionReceiptDto>,
}

fn read_skill_dir_text_files(dir: &Path) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    fn walk(base: &Path, cur: &Path, depth: usize, out: &mut BTreeMap<String, String>) {
        if depth > MAX_WALK_DEPTH {
            return;
        }
        let Ok(entries) = fs::read_dir(cur) else {
            return;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if p.file_name().and_then(|s| s.to_str()) == Some(MARKER_FILE) {
                continue;
            }
            let Ok(meta) = fs::symlink_metadata(&p) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                walk(base, &p, depth + 1, out);
            } else if meta.is_file() && meta.len() <= 256 * 1024 {
                if let Ok(rel) = p.strip_prefix(base) {
                    if let Ok(txt) = fs::read_to_string(&p) {
                        out.insert(rel.to_string_lossy().replace('\\', "/"), txt);
                    }
                }
            }
        }
    }
    if dir.is_dir() {
        walk(dir, dir, 0, &mut map);
    }
    map
}

fn compute_proposed_digest(files: &BTreeMap<String, String>) -> String {
    let mut h = Sha256::new();
    for (k, v) in files {
        h.update(k.as_bytes());
        h.update(b"\0");
        h.update(v.as_bytes());
        h.update(b"\n");
    }
    format!("{:x}", h.finalize())
}

fn read_complete_skill_text_files(root: &Path) -> Option<BTreeMap<String, String>> {
    fn covered(root: &Path, dir: &Path, files: &BTreeMap<String, String>, depth: usize) -> bool {
        if depth > MAX_WALK_DEPTH {
            return false;
        }
        let Ok(mut entries) = fs::read_dir(dir) else {
            return false;
        };
        entries.all(|entry| {
            let Ok(entry) = entry else { return false };
            let Ok(kind) = entry.file_type() else {
                return false;
            };
            let path = entry.path();
            if kind.is_dir() {
                return covered(root, &path, files, depth + 1);
            }
            kind.is_file()
                && (entry.file_name() == MARKER_FILE
                    || path.strip_prefix(root).ok().is_some_and(|path| {
                        files.contains_key(&path.to_string_lossy().replace('\\', "/"))
                    }))
        })
    }
    let files = read_skill_dir_text_files(root);
    covered(root, root, &files, 0).then_some(files)
}

pub(super) fn matches_legacy_upgrade_digest(dir: &Path, expected: &str) -> bool {
    expected.len() == 64
        && read_complete_skill_text_files(dir)
            .is_some_and(|files| compute_proposed_digest(&files) == expected)
}

fn skill_upgrade_files(store: Option<&SkillStore>, name: &str, proposed: Option<&[ToolDiffFileInputDto]>) -> BTreeMap<String, String> {
    if let Some(files) = proposed {
        return files.iter().map(|file| (file.path.clone(), file.content.clone())).collect();
    }
    let embedded = builtin_files(name);
    if !embedded.is_empty() {
        return embedded.into_iter().map(|(path, text)| (path.to_string(), text.to_string())).collect();
    }
    store
        .and_then(|store| read_complete_skill_text_files(&store.skill_dir(name)))
        .unwrap_or_default()
}

fn build_file_diffs(
    before_map: &BTreeMap<String, String>,
    after_map: &BTreeMap<String, String>,
) -> Vec<ToolUpgradeFileDiffDto> {
    let mut keys: Vec<String> = before_map
        .keys()
        .chain(after_map.keys())
        .cloned()
        .collect();
    keys.sort();
    keys.dedup();

    let mut out = Vec::new();
    for k in keys {
        match (before_map.get(&k), after_map.get(&k)) {
            (None, Some(after)) => out.push(ToolUpgradeFileDiffDto {
                path: k,
                before: String::new(),
                after: after.clone(),
                change_kind: "added".into(),
            }),
            (Some(before), None) => out.push(ToolUpgradeFileDiffDto {
                path: k,
                before: before.clone(),
                after: String::new(),
                change_kind: "removed".into(),
            }),
            (Some(before), Some(after)) => {
                let change_kind = if before == after { "unchanged" } else { "modified" };
                out.push(ToolUpgradeFileDiffDto {
                    path: k,
                    before: before.clone(),
                    after: after.clone(),
                    change_kind: change_kind.into(),
                });
            }
            (None, None) => {}
        }
    }
    out
}

fn preview_tool_impact_at(
    store: Option<&SkillStore>,
    mcp_servers: &[crate::mcp::McpServerDto],
    projects: &[crate::projects::ProjectDto],
    schedules_res: Result<Vec<crate::scheduler::ScheduleDto>, String>,
    global_packs: &[crate::task_packs::TaskPackDto],
    active_runs_res: Result<Vec<crate::runs::RunDto>, String>,
    input: &PreviewToolImpactInputDto,
) -> ToolImpactPreviewDto {
    let tool_kind = input.tool_kind.trim();
    let tool_name = input.tool_name.trim();
    let mut unknown_reasons = Vec::new();

    let (old_digest, new_digest, file_diffs, distributed_agents) = if tool_kind == "mcp" {
        let srv = mcp_servers.iter().find(|s| s.name == tool_name);
        let before_json = srv
            .and_then(|s| serde_json::to_string_pretty(s).ok())
            .map(|s| crate::sessions::redact_sensitive_text(&s))
            .unwrap_or_default();
        let old_d = (!before_json.is_empty()).then(|| sha256_text(&before_json));
        let dist: Vec<String> = srv
            .map(|s| {
                s.apps
                    .iter()
                    .filter(|(_, on)| **on && s.enabled)
                    .map(|(a, _)| a.clone())
                    .collect()
            })
            .unwrap_or_default();

        let (new_d, diffs) = if input.action == "delete" {
            let mut bm = BTreeMap::new();
            if !before_json.is_empty() {
                bm.insert(format!("mcp/{tool_name}.json"), before_json);
            }
            (None, build_file_diffs(&bm, &BTreeMap::new()))
        } else if let Some(prop) = &input.proposed_files {
            let mut bm = BTreeMap::new();
            if !before_json.is_empty() {
                bm.insert(format!("mcp/{tool_name}.json"), before_json);
            }
            let mut am = BTreeMap::new();
            for f in prop {
                am.insert(
                    f.path.clone(),
                    crate::sessions::redact_sensitive_text(&f.content),
                );
            }
            let nd = input
                .proposed_digest
                .clone()
                .unwrap_or_else(|| compute_proposed_digest(&am));
            (Some(nd), build_file_diffs(&bm, &am))
        } else {
            (input.proposed_digest.clone().or_else(|| old_d.clone()), Vec::new())
        };
        (old_d, new_d, diffs, dist)
    } else {
        let skill_meta = store.and_then(|st| st.read().into_iter().find(|s| s.name == tool_name));
        let skill_dir = store.map(|st| st.skill_dir(tool_name));
        let before_map = skill_dir
            .as_deref()
            .map(read_skill_dir_text_files)
            .unwrap_or_default();
        let old_d = skill_dir
            .as_deref()
            .and_then(dir_manifest_hash)
            .or_else(|| (!before_map.is_empty()).then(|| compute_proposed_digest(&before_map)));
        let dist: Vec<String> = skill_meta
            .map(|s| {
                s.apps
                    .into_iter()
                    .filter(|(_, on)| *on)
                    .map(|(a, _)| a)
                    .collect()
            })
            .unwrap_or_default();

        let (new_d, diffs) = if input.action == "delete" {
            (None, build_file_diffs(&before_map, &BTreeMap::new()))
        } else {
            let after_map = skill_upgrade_files(store, tool_name, input.proposed_files.as_deref());
            if after_map.is_empty() {
                (None, Vec::new())
            } else {
                let nd = compute_proposed_digest(&after_map);
                (Some(nd), build_file_diffs(&before_map, &after_map))
            }
        };
        (old_d, new_d, diffs, dist)
    };

    let all_schedules = match schedules_res {
        Ok(list) => list,
        Err(e) => {
            unknown_reasons.push(format!("定时计划台账读取失败：{e}"));
            Vec::new()
        }
    };
    let all_runs = match active_runs_res {
        Ok(list) => list,
        Err(e) => {
            unknown_reasons.push(format!("运行中任务列表读取失败：{e}"));
            Vec::new()
        }
    };

    let matched_global_packs: Vec<String> = global_packs
        .iter()
        .filter(|pk| {
            if tool_kind == "mcp" {
                pk.mcp.iter().any(|m| {
                    m.split(['：', ':'])
                        .next()
                        .unwrap_or(m)
                        .trim()
                        .eq_ignore_ascii_case(tool_name)
                })
            } else {
                pk.skills.iter().any(|s| s == tool_name)
                    || pk.steps.iter().any(|st| st.skills.iter().any(|s| s == tool_name))
            }
        })
        .map(|pk| pk.name.clone())
        .collect();

    let mut affected_projects = Vec::new();
    for proj in projects {
        let p_root = PathBuf::from(&proj.path);
        if !p_root.exists() {
            unknown_reasons.push(format!(
                "项目「{}」目录不存在或当前不可访问（{}）",
                proj.name, proj.path
            ));
            continue;
        }
        let proj_toml = p_root.join(".ccode/project.toml");
        if proj_toml.exists() && fs::read_to_string(&proj_toml).is_err() {
            unknown_reasons.push(format!(
                "项目「{}」的 .ccode/project.toml 无法读取",
                proj.name
            ));
            continue;
        }

        let proj_read = crate::projects::read_config_at(&p_root);
        let bind_file = match read_binding_file_at(&p_root) {
            Ok((bf, _)) => bf,
            Err(e) => {
                unknown_reasons.push(format!("项目「{}」版本绑定文件异常：{e}", proj.name));
                continue;
            }
        };

        let in_pool = tool_kind == "skill" && proj_read.config.skills.iter().any(|s| s == tool_name);
        let affected_steps: Vec<String> = if tool_kind == "skill" {
            proj_read
                .config
                .steps
                .iter()
                .filter(|st| {
                    st.skills.iter().any(|s| s == tool_name)
                        || st.required_skills.iter().any(|s| s == tool_name)
                })
                .map(|st| st.name.clone())
                .collect()
        } else {
            Vec::new()
        };

        let pinned_digest = if tool_kind == "mcp" {
            bind_file
                .mcp_pins
                .iter()
                .find(|p| p.name == tool_name)
                .map(|p| p.selected_digest.clone())
        } else {
            bind_file
                .skill_pins
                .iter()
                .find(|p| p.name == tool_name)
                .map(|p| p.selected_digest.clone())
        };

        let proj_schedules: Vec<String> = all_schedules
            .iter()
            .filter(|sch| crate::paths::same_path_canonical(&sch.project_root, &proj.path))
            .filter(|sch| {
                (tool_kind == "skill" && sch.skill == tool_name)
                    || sch
                        .linked_step
                        .as_deref()
                        .is_some_and(|ls| affected_steps.iter().any(|st| st == ls))
            })
            .map(|sch| sch.name.clone())
            .collect();

        let proj_draft_packs: Vec<String> = crate::task_packs::list_drafts_at(&p_root)
            .into_iter()
            .filter(|d| {
                fs::read_to_string(p_root.join(&d.pack_rel))
                    .map(|txt| txt.contains(tool_name))
                    .unwrap_or(false)
            })
            .map(|d| d.name)
            .collect();

        let proj_active_runs: Vec<AffectedActiveRunDto> = all_runs
            .iter()
            .filter(|r| {
                r.closed_at.is_none()
                    && r.project_root
                        .as_deref()
                        .is_some_and(|rp| crate::paths::same_path_canonical(rp, &proj.path))
            })
            .filter(|_| in_pool || !affected_steps.is_empty() || pinned_digest.is_some())
            .map(|r| {
                let recorded = bind_file
                    .active_task_decisions
                    .iter()
                    .find(|d| {
                        d.run_id == r.id && d.tool_kind == tool_kind && d.tool_name == tool_name
                    })
                    .map(|d| d.frozen_digest.clone())
                    .or_else(|| pinned_digest.clone())
                    .or_else(|| old_digest.clone());
                AffectedActiveRunDto {
                    run_id: r.id.clone(),
                    agent: r.agent.clone(),
                    task_label: r
                        .task_ref
                        .clone()
                        .unwrap_or_else(|| format!("运行 {}", &r.id[..r.id.len().min(8)])),
                    current_frozen_digest: recorded,
                }
            })
            .collect();

        if in_pool
            || !affected_steps.is_empty()
            || pinned_digest.is_some()
            || !proj_schedules.is_empty()
            || !proj_draft_packs.is_empty()
        {
            affected_projects.push(AffectedProjectToolImpactDto {
                project_path: proj.path.clone(),
                project_name: proj.name.clone(),
                current_pinned_digest: pinned_digest,
                in_project_pool: in_pool,
                affected_steps,
                affected_schedules: proj_schedules,
                affected_task_packs: proj_draft_packs,
                active_runs: proj_active_runs,
            });
        }
    }

    let mut dist_sorted = distributed_agents;
    dist_sorted.sort();
    let global_multi_version_supported = dist_sorted.is_empty();
    let multi_version_impact_notice = (!dist_sorted.is_empty()).then(|| {
        format!(
            "已向用户级全局目录分发的目标 CLI（{}）不支持同名工具多版本同时并存。若只勾选部分项目升级，请使用「仅升级所选项目」（其他项目将保留各自原版本决定与项目内冻结快照）；若同步改写全局 CLI 目录，所有直接读取全局目录的对话都会看到新版本，你也可以随时取消本次更新。",
            dist_sorted.join("、")
        )
    });

    ToolImpactPreviewDto {
        tool_kind: tool_kind.to_string(),
        tool_name: tool_name.to_string(),
        action: input.action.clone(),
        old_digest,
        new_digest,
        file_diffs,
        affected_projects,
        global_task_packs: matched_global_packs,
        distributed_agents: dist_sorted,
        global_multi_version_supported,
        multi_version_impact_notice,
        scan_complete: unknown_reasons.is_empty(),
        unknown_impact_reasons: unknown_reasons,
    }
}

#[tauri::command]
pub async fn preview_tool_upgrade_or_delete_impact(
    input: PreviewToolImpactInputDto,
) -> Result<ToolImpactPreviewDto, String> {
    let projects = crate::projects::list_projects().await.unwrap_or_default();
    let mcp_servers = crate::mcp::list_mcp_servers().await.unwrap_or_default();
    let global_packs = crate::task_packs::list_task_packs().await.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        let store = SkillStore::default_paths().ok();
        let schedules_res = crate::scheduler::list_schedules_sync();
        let active_runs_res = crate::runs::run_list_sync(None);
        Ok(preview_tool_impact_at(
            store.as_ref(),
            &mcp_servers,
            &projects,
            schedules_res,
            &global_packs,
            active_runs_res,
            &input,
        ))
    })
    .await
    .map_err(|e| format!("预览工具变更依赖影响失败: {e}"))?
}

fn replace_skill_files<T>(
    target_dir: &Path,
    files: &BTreeMap<String, String>,
    commit: impl FnOnce(Option<uuid::Uuid>) -> Result<T, String>,
) -> Result<T, String> {
    if !files.contains_key("SKILL.md") {
        return Err("预览包缺少 SKILL.md，无法切换技能版本".into());
    }
    let parent = target_dir.parent().ok_or("缺少技能快照上级目录")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let id = uuid::Uuid::new_v4();
    let staging = parent.join(format!(".mesa-skill-staging-{id}"));
    fs::create_dir(&staging).map_err(|e| e.to_string())?;
    let prepared = (|| {
        for (rel, content) in files {
            for component in rel.split('/') {
                crate::paths::validate_fs_name(component)?;
            }
            let dest = staging.join(rel);
            fs::create_dir_all(dest.parent().ok_or("无效技能路径")?).map_err(|e| e.to_string())?;
            fs::OpenOptions::new().write(true).create_new(true).open(&dest)
                .and_then(|mut file| std::io::Write::write_all(&mut file, content.as_bytes()))
                .map_err(|e| format!("写入技能文件 {rel} 失败：{e}"))?;
        }
        if read_skill_dir_text_files(&staging) != *files {
            return Err("技能快照与预览内容不一致".into());
        }
        Ok(())
    })();
    if let Err(error) = prepared {
        let _ = fs::remove_dir_all(&staging);
        return Err(error);
    }
    let result = activate_skill_snapshot(target_dir, &staging, commit);
    if result.is_err() {
        let _ = fs::remove_dir_all(&staging);
    }
    result
}

fn apply_selective_tool_action_at(
    store: Option<&SkillStore>,
    mcp_servers: &[crate::mcp::McpServerDto],
    projects: &[crate::projects::ProjectDto],
    active_runs: &[crate::runs::RunDto],
    input: &ApplySelectiveToolActionInputDto,
) -> Result<ApplySelectiveToolActionResultDto, String> {
    let tool_kind = input.tool_kind.trim();
    let tool_name = input.tool_name.trim();
    if tool_name.is_empty() {
        return Err("工具名称不能为空".into());
    }
    if tool_kind == "skill" {
        validate_skill_name(tool_name)?;
    }

    let preview = preview_tool_impact_at(
        store,
        mcp_servers,
        projects,
        Ok(Vec::new()),
        &[],
        Ok(active_runs.to_vec()),
        &PreviewToolImpactInputDto {
            tool_kind: tool_kind.to_string(),
            tool_name: tool_name.to_string(),
            action: if input.mode == "unbind" {
                "delete".into()
            } else {
                "upgrade".into()
            },
            proposed_files: input.proposed_files.clone(),
            proposed_digest: input.target_new_digest.clone(),
        },
    );

    let is_selected = |proj_path: &str| -> bool {
        input
            .selected_project_paths
            .iter()
            .any(|sel| crate::paths::same_path_canonical(sel, proj_path))
    };

    if input.mode == "upgrade" {
        let unselected_affected: Vec<&AffectedProjectToolImpactDto> = preview
            .affected_projects
            .iter()
            .filter(|ap| !is_selected(&ap.project_path))
            .collect();
        if input.sync_global_cli_targets.unwrap_or(false)
            && !preview.global_multi_version_supported
            && !unselected_affected.is_empty()
            && !input.confirm_global_single_version_impact.unwrap_or(false)
        {
            let names: Vec<&str> = unselected_affected
                .iter()
                .map(|p| p.project_name.as_str())
                .collect();
            return Err(format!(
                "MULTI_VERSION_UNSUPPORTED: 目标 CLI（{}）不支持用户级多版本并存；改写全局目录会影响未勾选升级的项目（{}），请取消或关闭全局同步仅更新所选项目绑定",
                preview.distributed_agents.join("、"),
                names.join("、")
            ));
        }
    }

    let mut receipts = Vec::new();
    let mut partial_failure = false;
    let now = now_iso();

    if input.mode == "unbind" {
        for sel_path in &input.selected_project_paths {
            let expanded = crate::sessions::expand_tilde(sel_path);
            let p_root = PathBuf::from(&expanded);
            let proj_name = projects
                .iter()
                .find(|p| crate::paths::same_path_canonical(&p.path, &expanded))
                .map(|p| p.name.clone())
                .unwrap_or_else(|| sel_path.clone());
            if !p_root.is_dir() {
                partial_failure = true;
                receipts.push(ProjectToolActionReceiptDto {
                    project_path: sel_path.clone(),
                    project_name: proj_name,
                    outcome: "failed".into(),
                    selected_digest_after: None,
                    pending_reload_run_ids: Vec::new(),
                    message: "项目目录不存在或不可访问，已保留原选择供重试".into(),
                });
                continue;
            }
            let op = ProjectBindingDeltaOpDto {
                kind: "unbind_tool".into(),
                step_name: None,
                tool_kind: Some(tool_kind.to_string()),
                target_name: tool_name.to_string(),
                role_name: None,
                enabled: None,
                version_digest: None,
                expected_prior_present: None,
                expected_prior_digest: None,
                declared_steps: None,
            };
            match mutate_project_tool_bindings_at(
                &p_root,
                store,
                &MutateProjectBindingsInputDto {
                    project_root: sel_path.clone(),
                    base_project_version: None,
                    base_binding_version: None,
                    ops: vec![op],
                },
            ) {
                Ok(_) => receipts.push(ProjectToolActionReceiptDto {
                    project_path: sel_path.clone(),
                    project_name: proj_name,
                    outcome: "unbound".into(),
                    selected_digest_after: None,
                    pending_reload_run_ids: Vec::new(),
                    message: format!("已从项目解除「{tool_name}」的步骤与版本绑定"),
                }),
                Err(e) => {
                    partial_failure = true;
                    receipts.push(ProjectToolActionReceiptDto {
                        project_path: sel_path.clone(),
                        project_name: proj_name,
                        outcome: "failed".into(),
                        selected_digest_after: None,
                        pending_reload_run_ids: Vec::new(),
                        message: e,
                    });
                }
            }
        }
        return Ok(ApplySelectiveToolActionResultDto {
            mode: "unbind".into(),
            tool_kind: tool_kind.to_string(),
            tool_name: tool_name.to_string(),
            partial_failure,
            receipts,
        });
    }

    let skill_files = (tool_kind == "skill").then(|| skill_upgrade_files(store, tool_name, input.proposed_files.as_deref()));
    let effective_new_digest = if let Some(files) = &skill_files {
        let digest = compute_proposed_digest(files);
        if !files.contains_key("SKILL.md") || input.target_new_digest.as_deref() != Some(digest.as_str()) {
            return Err("技能内容缺失或已变化，请重新预览完整文件后再升级".into());
        }
        digest
    } else {
        preview.new_digest.clone().or_else(|| input.target_new_digest.clone())
            .unwrap_or_else(|| sha256_text(&format!("{tool_name}:{now}")))
    };
    let old_fallback_digest = preview
        .old_digest
        .clone()
        .unwrap_or_else(|| "legacy-v1".into());

    let mut preservation_failed = false;
    for ap in &preview.affected_projects {
        if is_selected(&ap.project_path) {
            continue;
        }
        let p_root = PathBuf::from(&ap.project_path);
        let preserved_digest = ap
            .current_pinned_digest
            .clone()
            .unwrap_or_else(|| old_fallback_digest.clone());
        let preserve = (|| {
            let _guard = crate::projects::project_config_lock(&p_root)?;
            let (mut bf, _) = read_binding_file_at(&p_root)?;
            if tool_kind == "mcp" {
                if !bf.mcp_pins.iter().any(|p| p.name == tool_name) {
                    bf.mcp_pins.push(ProjectMcpPinDto {
                        name: tool_name.to_string(),
                        selected_digest: preserved_digest.clone(),
                        pinned_at: now.clone(),
                    });
                    write_binding_file_at(&p_root, &bf)?;
                }
            } else if let Some(pin) = bf.skill_pins.iter().find(|pin| pin.name == tool_name) {
                verified_skill_pin(&p_root, pin)?;
                return Ok(pin.selected_digest.clone());
            } else {
                publish_skill_pin(
                    &p_root,
                    store,
                    &mut bf,
                    tool_name,
                    &preserved_digest,
                    &now,
                    |bf| write_binding_file_at(&p_root, bf),
                )?;
            }
            Ok::<String, String>(preserved_digest)
        })();
        let (outcome, digest, message) = match preserve {
            Ok(digest) => (
                "untouched_preserved",
                Some(digest),
                "未勾选升级：已保留原选用版本".to_string(),
            ),
            Err(error) => {
                partial_failure = true;
                preservation_failed = true;
                (
                    "failed",
                    None,
                    format!("未勾选升级，核对原版本失败：{error}"),
                )
            }
        };
        receipts.push(ProjectToolActionReceiptDto {
            project_path: ap.project_path.clone(),
            project_name: ap.project_name.clone(),
            outcome: outcome.into(),
            selected_digest_after: digest,
            pending_reload_run_ids: Vec::new(),
            message,
        });
    }

    for sel_path in &input.selected_project_paths {
        let expanded = crate::sessions::expand_tilde(sel_path);
        let p_root = PathBuf::from(&expanded);
        let proj_name = projects
            .iter()
            .find(|p| crate::paths::same_path_canonical(&p.path, &expanded))
            .map(|p| p.name.clone())
            .unwrap_or_else(|| sel_path.clone());
        if !p_root.is_dir() || !p_root.join(".ccode/project.toml").is_file() {
            partial_failure = true;
            receipts.push(ProjectToolActionReceiptDto {
                project_path: sel_path.clone(),
                project_name: proj_name,
                outcome: "failed".into(),
                selected_digest_after: None,
                pending_reload_run_ids: Vec::new(),
                message: "项目配置缺失或不可写，未覆盖原选择，可修复后重试".into(),
            });
            continue;
        }

        let step_res = (|| -> Result<Vec<String>, String> {
            let _guard = crate::projects::project_config_lock(&p_root)?;
            let (mut bf, _) = read_binding_file_at(&p_root)?;
            let prior_skill_sha256 = if skill_files.is_some() {
                if !bf.skill_pins.iter().any(|pin| pin.name == tool_name) {
                    if let Some(digest) = preview.old_digest.as_deref() {
                        publish_skill_pin(
                            &p_root,
                            store,
                            &mut bf,
                            tool_name,
                            digest,
                            &now,
                            |bf| write_binding_file_at(&p_root, bf),
                        )?;
                    }
                }
                let current = bf.skill_pins.iter().find(|pin| pin.name == tool_name);
                if let Some(pin) = current {
                    let (_, sha256) = verified_skill_pin(&p_root, pin)?;
                    if pin.selected_digest == effective_new_digest {
                        return Ok(bf
                            .active_task_decisions
                            .iter()
                            .filter(|decision| {
                                decision.tool_kind == tool_kind
                                    && decision.tool_name == tool_name
                                    && decision.pending_reload
                                    && active_runs.iter().any(|run| {
                                        run.id == decision.run_id && run.closed_at.is_none()
                                    })
                            })
                            .map(|decision| decision.run_id.clone())
                            .collect());
                    }
                    Some(sha256)
                } else {
                    None
                }
            } else {
                None
            };
            let prior_digest = if tool_kind == "mcp" {
                bf.mcp_pins
                    .iter()
                    .find(|p| p.name == tool_name)
                    .map(|p| p.selected_digest.clone())
                    .unwrap_or_else(|| old_fallback_digest.clone())
            } else {
                bf.skill_pins
                    .iter()
                    .find(|p| p.name == tool_name)
                    .map(|p| p.selected_digest.clone())
                    .unwrap_or_else(|| old_fallback_digest.clone())
            };

            if tool_kind == "mcp" {
                if let Some(pin) = bf.mcp_pins.iter_mut().find(|p| p.name == tool_name) {
                    pin.selected_digest = effective_new_digest.clone();
                    pin.pinned_at = now.clone();
                } else {
                    bf.mcp_pins.push(ProjectMcpPinDto {
                        name: tool_name.to_string(),
                        selected_digest: effective_new_digest.clone(),
                        pinned_at: now.clone(),
                    });
                }
            } else {
                if let Some(pin) = bf.skill_pins.iter_mut().find(|p| p.name == tool_name) {
                    pin.selected_digest = effective_new_digest.clone();
                    pin.pinned_at = now.clone();
                    pin.has_frozen_snapshot = true;
                } else {
                    bf.skill_pins.push(ProjectSkillPinDto {
                        name: tool_name.to_string(),
                        selected_digest: effective_new_digest.clone(),
                        pinned_at: now.clone(),
                        has_frozen_snapshot: true,
                        step_names: Vec::new(),
                        in_project_pool: false,
                        ..Default::default()
                    });
                }
            }

            let mut pending_run_ids = Vec::new();
            for r in active_runs {
                if r.closed_at.is_some() {
                    continue;
                }
                let belongs = r
                    .project_root
                    .as_deref()
                    .is_some_and(|rp| crate::paths::same_path_canonical(rp, &expanded));
                if !belongs {
                    continue;
                }
                if let Some(dec) = bf.active_task_decisions.iter_mut().find(|d| {
                    d.run_id == r.id && d.tool_kind == tool_kind && d.tool_name == tool_name
                }) {
                    dec.pending_reload = dec.frozen_digest != effective_new_digest;
                    dec.updated_at = now.clone();
                    if dec.pending_reload {
                        pending_run_ids.push(r.id.clone());
                    }
                } else {
                    if prior_digest != effective_new_digest {
                        pending_run_ids.push(r.id.clone());
                    }
                    bf.active_task_decisions.push(ActiveTaskToolDecisionDto {
                        run_id: r.id.clone(),
                        task_label: r
                            .task_ref
                            .clone()
                            .unwrap_or_else(|| format!("运行 {}", &r.id[..r.id.len().min(8)])),
                        tool_kind: tool_kind.to_string(),
                        tool_name: tool_name.to_string(),
                        frozen_digest: prior_digest.clone(),
                        pending_reload: prior_digest != effective_new_digest,
                        updated_at: now.clone(),
                    });
                }
            }

            if let Some(files) = &skill_files {
                let dst = pinned_skill_dir(&p_root, tool_name)?;
                replace_skill_files(&dst, files, |backup_id| {
                    let pin = bf
                        .skill_pins
                        .iter_mut()
                        .find(|p| p.name == tool_name)
                        .ok_or("找不到待写入的技能版本")?;
                    let content_sha256 = skill_snapshot_sha256(&p_root, &dst)?;
                    if prior_skill_sha256.is_some() && backup_id.is_none() {
                        return Err("切换期间原技能快照已消失，已取消升级".into());
                    }
                    if let Some((previous_sha256, snapshot_id)) = prior_skill_sha256.zip(backup_id)
                    {
                        let backup = previous_skill_dir(
                            dst.parent().ok_or("缺少技能快照上级目录")?,
                            snapshot_id,
                        );
                        if skill_snapshot_sha256(&p_root, &backup)? != previous_sha256 {
                            return Err("切换期间原技能快照发生变化，已取消升级".into());
                        }
                        if previous_sha256 != content_sha256 {
                            pin.previous_version = Some(PreviousSkillVersionDto {
                                digest: prior_digest,
                                content_sha256: previous_sha256,
                                snapshot_id,
                            });
                        }
                    }
                    pin.content_sha256 = Some(content_sha256);
                    write_binding_file_at(&p_root, &bf)
                })?;
            } else {
                write_binding_file_at(&p_root, &bf)?;
            }
            Ok(pending_run_ids)
        })();

        match step_res {
            Ok(pending_run_ids) => receipts.push(ProjectToolActionReceiptDto {
                project_path: sel_path.clone(),
                project_name: proj_name,
                outcome: "upgraded".into(),
                selected_digest_after: Some(effective_new_digest.clone()),
                pending_reload_run_ids: pending_run_ids.clone(),
                message: if pending_run_ids.is_empty() {
                    format!(
                        "项目已升级到版本 {}",
                        &effective_new_digest[..effective_new_digest.len().min(12)]
                    )
                } else {
                    format!(
                        "项目已升级，{} 个活动运行已标为待重新加载",
                        pending_run_ids.len()
                    )
                },
            }),
            Err(e) => {
                partial_failure = true;
                receipts.push(ProjectToolActionReceiptDto {
                    project_path: sel_path.clone(),
                    project_name: proj_name,
                    outcome: "failed".into(),
                    selected_digest_after: None,
                    pending_reload_run_ids: Vec::new(),
                    message: e,
                });
            }
        }
    }

    if input.sync_global_cli_targets.unwrap_or(false) && !preservation_failed {
        if let (Some(st), Some(files)) = (store, skill_files.as_ref()) {
            let lib_dir = st.skill_dir(tool_name);
            let skill_id = {
                let _guard = st.lock()?;
                if !matches_legacy_upgrade_digest(&lib_dir, &effective_new_digest) {
                    backup_library_dir(st, tool_name)?;
                    replace_skill_files(&lib_dir, files, |_| Ok(()))?;
                }
                st.read()
                    .into_iter()
                    .find(|skill| skill.name == tool_name)
                    .map(|skill| skill.id)
            };
            if let Some(id) = skill_id {
                resync_impl(st, &agent_dirs(), &id)?;
            }
        }
    }

    Ok(ApplySelectiveToolActionResultDto {
        mode: "upgrade".into(),
        tool_kind: tool_kind.to_string(),
        tool_name: tool_name.to_string(),
        partial_failure,
        receipts,
    })
}

#[tauri::command]
pub async fn apply_selective_tool_upgrade_or_unbind(
    input: ApplySelectiveToolActionInputDto,
) -> Result<ApplySelectiveToolActionResultDto, String> {
    let projects = crate::projects::list_projects().await.unwrap_or_default();
    let mcp_servers = crate::mcp::list_mcp_servers().await.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        let store = SkillStore::default_paths().ok();
        let active_runs = crate::runs::run_list_sync(None).unwrap_or_default();
        apply_selective_tool_action_at(
            store.as_ref(),
            &mcp_servers,
            &projects,
            &active_runs,
            &input,
        )
    })
    .await
    .map_err(|e| format!("执行项目工具升级或解绑失败: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a15_failed_switch_restores_previous_skill_bytes() {
        let root = std::env::temp_dir().join(format!("mesa-a15-{}", uuid::Uuid::new_v4()));
        let target = root.join("skill");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("SKILL.md"), "合成旧版").unwrap();
        let files = BTreeMap::from([("SKILL.md".to_string(), "合成新版".to_string())]);
        let error = replace_skill_files(&target, &files, |_| {
            Err::<(), _>("模拟版本登记写入失败".to_string())
        })
        .unwrap_err();
        assert_eq!(error, "模拟版本登记写入失败");
        assert_eq!(fs::read_to_string(target.join("SKILL.md")).unwrap(), "合成旧版");
        replace_skill_files(&target, &files, |_| Ok(())).unwrap();
        assert_eq!(read_skill_dir_text_files(&target), files);
        let backup = fs::read_dir(&root).unwrap().map(|entry| entry.unwrap().path()).find(|path| {
            path.file_name().unwrap().to_string_lossy().starts_with(".mesa-skill-previous-")
        }).unwrap();
        assert_eq!(fs::read_to_string(backup.join("SKILL.md")).unwrap(), "合成旧版");
        fs::remove_dir_all(root).unwrap();
    }

    fn create_temp_project(base: &Path, name: &str, step_name: &str, skills: &[&str]) -> PathBuf {
        let root = base.join(name);
        fs::create_dir_all(root.join(".ccode")).unwrap();
        let mut cfg = crate::projects::ProjectConfigDto::default();
        let mut st = crate::projects::StepDto::default();
        st.name = step_name.to_string();
        st.workspace_name = "step-1".into();
        st.skills = skills.iter().map(|s| s.to_string()).collect();
        st.required_skills = st.skills.clone();
        cfg.steps.push(st);
        crate::projects::write_config_at(&root, &cfg).unwrap();
        root
    }

    fn create_temp_skill_store(
        base: &Path,
        skill_name: &str,
        md_body: &str,
    ) -> (SkillStore, String) {
        let lib = base.join("skill-lib");
        fs::create_dir_all(lib.join(skill_name)).unwrap();
        fs::write(lib.join(skill_name).join("SKILL.md"), md_body).unwrap();
        let store = SkillStore {
            lib: lib.clone(),
            json_path: base.join("skills.json"),
        };
        let mut apps = HashMap::new();
        apps.insert("claude-code".to_string(), true);
        store
            .write(&[SkillDto {
                id: format!("id-{skill_name}"),
                name: skill_name.to_string(),
                description: "测试技能".into(),
                source: "ccode".into(),
                repo: None,
                repo_ref: None,
                repo_subdir: None,
                source_revision: None,
                installed_at: "2026-12-17T00:00:00Z".into(),
                apps,
                category: None,
                tags: Vec::new(),
                stale_copies: Vec::new(),
                app_modes: HashMap::new(),
                mentions_mcp: false,
                outputs: Vec::new(),
                inputs: Vec::new(),
                provides: Vec::new(),
                picked_slots: Vec::new(),
                derived_from: None,
                interface_inferred: false,
                content_digest: None,
                optimize_review: None,
            }])
            .unwrap();
        let d = dir_manifest_hash(&lib.join(skill_name)).unwrap();
        (store, d)
    }

    fn fake_active_run(run_id: &str, project_root: &Path, task_ref: &str) -> crate::runs::RunDto {
        crate::runs::RunDto {
            id: run_id.to_string(),
            project_root: Some(project_root.to_string_lossy().into_owned()),
            task_kind: "step".into(),
            task_ref: Some(task_ref.to_string()),
            isolation_path: project_root.to_string_lossy().into_owned(),
            runtime: "pty".into(),
            agent: "claude-code".into(),
            profile_id: None,
            permission: "default".into(),
            reuse_key: None,
            session_id: None,
            internal: false,
            sentinel: false,
            created_at: "2026-12-17T00:00:00Z".into(),
            closed_at: None,
            status: "running".into(),
            exit_code: None,
            close_reason: None,
            task_id: format!("task-{run_id}"),
            custom_runtime_id: None,
            project_id: None,
            capabilities: crate::runtime::capabilities(crate::runtime::RuntimeKind::LocalCli),
        }
    }

    fn fake_project_dto(path: &Path, name: &str) -> crate::projects::ProjectDto {
        crate::projects::ProjectDto {
            id: String::new(),
            path: path.to_string_lossy().into_owned(),
            name: name.to_string(),
            created_at: None,
            last_opened_at: None,
            work_mode: "research".into(),
            default_agent: None,
            default_profiles: BTreeMap::new(),
            default_models: BTreeMap::new(),
            default_presets: BTreeMap::new(),
            task_bindings: BTreeMap::new(),
            archived_at: None,
        }
    }

    #[test]
    fn v19a_upgrade_preview_lists_diffs_and_selective_upgrade_isolates_projects_and_active_runs() {
        let tmp = std::env::temp_dir().join(format!("mesa-r19-v19a-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let (store, _) = create_temp_skill_store(
            &tmp,
            "table-audit",
            "---\nname: table-audit\n---\n# v1 核查规则\n检查样本量 n\n",
        );
        let skill_dir = store.skill_dir("table-audit");
        fs::create_dir(skill_dir.join("scripts")).unwrap();
        fs::write(skill_dir.join("scripts/check.txt"), "配套材料 V1").unwrap();
        let v1_digest = dir_manifest_hash(&skill_dir).unwrap();

        let proj_a = create_temp_project(&tmp, "proj-a", "数据核查", &["table-audit"]);
        let proj_b = create_temp_project(&tmp, "proj-b", "统计复核", &["table-audit"]);
        let proj_c = create_temp_project(&tmp, "proj-c", "初次固定", &["table-audit"]);

        for p in [&proj_a, &proj_b] {
            let res = mutate_project_tool_bindings_at(
                p,
                Some(&store),
                &MutateProjectBindingsInputDto {
                    project_root: p.to_string_lossy().into_owned(),
                    base_project_version: None,
                    base_binding_version: None,
                    ops: vec![
                        ProjectBindingDeltaOpDto {
                            kind: "pin_tool_version".into(),
                            step_name: None,
                            tool_kind: Some("skill".into()),
                            target_name: "table-audit".into(),
                            role_name: None,
                            enabled: None,
                            version_digest: Some(v1_digest.clone()),
                            expected_prior_present: None,
                            expected_prior_digest: None,
                            declared_steps: None,
                        },
                        ProjectBindingDeltaOpDto {
                            kind: "pin_role_version".into(),
                            step_name: None,
                            tool_kind: None,
                            target_name: "role-methodologist".into(),
                            role_name: Some("方法学审查员".into()),
                            enabled: None,
                            version_digest: Some("role-v1".into()),
                            expected_prior_present: None,
                            expected_prior_digest: None,
                            declared_steps: Some(vec!["数据核查".into()]),
                        },
                    ],
                },
            )
            .unwrap();
            assert_eq!(res.status, "applied");
        }

        let old_workspace = tmp.join("active");
        let new_workspace = tmp.join("new");
        fs::create_dir_all(&old_workspace).unwrap();
        fs::create_dir_all(&new_workspace).unwrap();
        let kickoff = |workspace: &Path, project: &Path, step: &str| {
            write_step_task_md_at(workspace, "# 合成任务\n".into(), Some((project, step)))
        };
        let referenced_copy = |workspace: &Path| {
            let task = fs::read_to_string(workspace.join("TASK.md")).unwrap();
            let (_, path) = task
                .lines()
                .find_map(|line| line.split_once("，路径 "))
                .unwrap();
            workspace.join(serde_json::from_str::<String>(path).unwrap())
        };
        kickoff(&old_workspace, &proj_a, "数据核查").unwrap();
        let old_copy = referenced_copy(&old_workspace);
        assert!(fs::read_to_string(&old_copy)
            .unwrap()
            .contains("v1 核查规则"));
        assert_eq!(
            fs::read_to_string(old_copy.with_file_name("scripts").join("check.txt")).unwrap(),
            "配套材料 V1"
        );

        let projects = vec![
            fake_project_dto(&proj_a, "课题 A"),
            fake_project_dto(&proj_b, "课题 B"),
            fake_project_dto(&proj_c, "课题 C"),
        ];

        let active_runs = vec![fake_active_run("run-active-a1", &proj_a, "数据核查")];
        let proposed = vec![
            ToolDiffFileInputDto {
                path: "SKILL.md".into(),
                content: "---\nname: table-audit\n---\n# v2 核查规则\n检查样本量 n 与测试时长\n"
                    .into(),
            },
            ToolDiffFileInputDto {
                path: "scripts/check.txt".into(),
                content: "配套材料 V2".into(),
            },
        ];

        let preview = preview_tool_impact_at(
            Some(&store),
            &[],
            &projects,
            Ok(Vec::new()),
            &[],
            Ok(active_runs.clone()),
            &PreviewToolImpactInputDto {
                tool_kind: "skill".into(),
                tool_name: "table-audit".into(),
                action: "upgrade".into(),
                proposed_files: Some(proposed.clone()),
                proposed_digest: Some("digest-v2".into()),
            },
        );
        assert!(preview.scan_complete);
        assert_eq!(preview.old_digest.as_deref(), Some(v1_digest.as_str()));
        let expected = compute_proposed_digest(&skill_upgrade_files(Some(&store), "table-audit", Some(&proposed)));
        assert_eq!(preview.new_digest.as_deref(), Some(expected.as_str()));
        assert_eq!(preview.file_diffs.len(), 2);
        assert_eq!(preview.file_diffs[0].change_kind, "modified");
        assert!(preview.file_diffs[0].before.contains("v1 核查规则"));
        assert!(preview.file_diffs[0].after.contains("v2 核查规则"));
        assert_eq!(preview.affected_projects.len(), 3);
        assert!(!preview.global_multi_version_supported);
        assert!(preview.multi_version_impact_notice.is_some());

        let upgrade = || {
            apply_selective_tool_action_at(
                Some(&store),
                &[],
                &projects,
                &active_runs,
                &ApplySelectiveToolActionInputDto {
                    tool_kind: "skill".into(),
                    tool_name: "table-audit".into(),
                    mode: "upgrade".into(),
                    selected_project_paths: vec![
                        proj_a.to_string_lossy().into_owned(),
                        proj_c.to_string_lossy().into_owned(),
                    ],
                    target_new_digest: Some(expected.clone()),
                    proposed_files: Some(proposed.clone()),
                    sync_global_cli_targets: Some(false),
                    confirm_global_single_version_impact: Some(false),
                },
            )
            .unwrap()
        };
        let apply_res = upgrade();
        assert!(!apply_res.partial_failure);

        let snap_a = inspect_project_tool_bindings_at(&proj_a).unwrap();
        let snap_b = inspect_project_tool_bindings_at(&proj_b).unwrap();

        assert_eq!(snap_a.skill_pins[0].selected_digest, expected);
        assert_eq!(snap_a.active_task_decisions.len(), 1);
        assert_eq!(snap_a.active_task_decisions[0].run_id, "run-active-a1");
        assert_eq!(snap_a.active_task_decisions[0].frozen_digest, v1_digest);
        assert!(snap_a.active_task_decisions[0].pending_reload);

        let snap_c = inspect_project_tool_bindings_at(&proj_c).unwrap();
        assert_eq!(snap_c.skill_pins[0].selected_digest, expected);
        assert_eq!(
            snap_c.skill_pins[0]
                .previous_version
                .as_ref()
                .unwrap()
                .digest,
            v1_digest
        );

        assert!(!upgrade().partial_failure);
        assert_eq!(
            inspect_project_tool_bindings_at(&proj_a)
                .unwrap()
                .binding_version,
            snap_a.binding_version
        );
        kickoff(&new_workspace, &proj_a, "数据核查").unwrap();
        let new_copy = referenced_copy(&new_workspace);
        assert_ne!(new_copy, old_copy);
        assert_eq!(fs::read_to_string(&new_copy).unwrap(), proposed[0].content);
        assert_eq!(
            fs::read_to_string(new_copy.with_file_name("scripts").join("check.txt")).unwrap(),
            proposed[1].content
        );
        assert!(fs::read_to_string(&old_copy)
            .unwrap()
            .contains("v1 核查规则"));

        let restore = |from: &ProjectToolBindingsSnapshotDto, binding_version: &str| {
            let pin = &from.skill_pins[0];
            mutate_project_tool_bindings_at(
                &proj_a,
                Some(&store),
                &MutateProjectBindingsInputDto {
                    project_root: from.project_root.clone(),
                    base_project_version: None,
                    base_binding_version: Some(binding_version.into()),
                    ops: vec![ProjectBindingDeltaOpDto {
                        kind: "restore_previous_skill".into(),
                        target_name: pin.name.clone(),
                        tool_kind: Some("skill".into()),
                        version_digest: Some(pin.previous_version.as_ref().unwrap().digest.clone()),
                        expected_prior_digest: Some(pin.selected_digest.clone()),
                        role_name: None,
                        step_name: None,
                        enabled: None,
                        expected_prior_present: None,
                        declared_steps: None,
                    }],
                },
            )
        };
        assert!(restore(&snap_a, "stale").is_err());
        let previous = snap_a.skill_pins[0].previous_version.as_ref().unwrap();
        let pin_dir = pinned_skill_dir(&proj_a, "table-audit").unwrap();
        let backup_file = previous_skill_dir(pin_dir.parent().unwrap(), previous.snapshot_id)
            .join("scripts/check.txt");
        fs::write(&backup_file, "已改材料").unwrap();
        assert!(restore(&snap_a, &snap_a.binding_version).is_err());
        fs::write(&backup_file, "配套材料 V1").unwrap();
        let restored = restore(&snap_a, &snap_a.binding_version).unwrap().snapshot;
        assert_eq!(restored.skill_pins[0].selected_digest, v1_digest);
        assert!(!restored.active_task_decisions[0].pending_reload);
        kickoff(&new_workspace, &proj_a, "数据核查").unwrap();
        assert!(fs::read_to_string(referenced_copy(&new_workspace))
            .unwrap()
            .contains("v1 核查规则"));
        assert_eq!(fs::read_to_string(&new_copy).unwrap(), proposed[0].content);
        let rolled_forward = restore(&restored, &restored.binding_version)
            .unwrap()
            .snapshot;
        assert_eq!(rolled_forward.skill_pins[0].selected_digest, expected);
        assert!(rolled_forward.active_task_decisions[0].pending_reload);
        let task_before = fs::read(new_workspace.join("TASK.md")).unwrap();
        fs::write(pin_dir.join("scripts/check.txt"), "项目快照损坏").unwrap();
        assert!(
            inspect_step_skill_pins(&proj_a, &["table-audit".into()]).unwrap()["table-audit"]
                .is_err()
        );
        assert!(kickoff(&new_workspace, &proj_a, "数据核查").is_err());
        assert_eq!(
            fs::read(new_workspace.join("TASK.md")).unwrap(),
            task_before
        );

        assert_eq!(snap_b.skill_pins[0].selected_digest, v1_digest);
        assert!(snap_b.skill_pins[0].has_frozen_snapshot);
        let b_frozen_md =
            fs::read_to_string(pinned_skill_dir(&proj_b, "table-audit").unwrap().join("SKILL.md"))
                .unwrap();
        assert!(b_frozen_md.contains("v1 核查规则"));

        let unbind_res = apply_selective_tool_action_at(
            Some(&store),
            &[],
            &projects,
            &active_runs,
            &ApplySelectiveToolActionInputDto {
                tool_kind: "skill".into(),
                tool_name: "table-audit".into(),
                mode: "unbind".into(),
                selected_project_paths: vec![proj_b.to_string_lossy().into_owned()],
                target_new_digest: None,
                proposed_files: None,
                sync_global_cli_targets: None,
                confirm_global_single_version_impact: None,
            },
        )
        .unwrap();
        assert!(!unbind_res.partial_failure);
        let snap_b_after = inspect_project_tool_bindings_at(&proj_b).unwrap();
        assert!(snap_b_after.skill_pins.is_empty());
        assert!(snap_b_after.step_skills[0].skills.is_empty());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn v19b_concurrent_per_item_merge_conflict_rejection_partial_failure_and_multi_version_guard() {
        let tmp = std::env::temp_dir().join(format!("mesa-r19-v19b-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let (store, v1_digest) = create_temp_skill_store(
            &tmp,
            "lit-dedup",
            "---\nname: lit-dedup\n---\n# 去重规则 v1\n",
        );

        let proj_a = create_temp_project(&tmp, "proj-concurrent-a", "检索去重", &[]);
        let proj_b =
            create_temp_project(&tmp, "proj-concurrent-b", "检索去重", &["lit-dedup"]);

        let base_snap = inspect_project_tool_bindings_at(&proj_a).unwrap();

        let r1 = mutate_project_tool_bindings_at(
            &proj_a,
            Some(&store),
            &MutateProjectBindingsInputDto {
                project_root: proj_a.to_string_lossy().into_owned(),
                base_project_version: Some(base_snap.project_config_version.clone()),
                base_binding_version: Some(base_snap.binding_version.clone()),
                ops: vec![ProjectBindingDeltaOpDto {
                    kind: "add_step_skill".into(),
                    step_name: Some("检索去重".into()),
                    tool_kind: Some("skill".into()),
                    target_name: "skill-alpha".into(),
                    role_name: None,
                    enabled: None,
                    version_digest: None,
                    expected_prior_present: Some(false),
                    expected_prior_digest: None,
                    declared_steps: None,
                }],
            },
        )
        .unwrap();
        assert_eq!(r1.status, "applied");

        let r2 = mutate_project_tool_bindings_at(
            &proj_a,
            Some(&store),
            &MutateProjectBindingsInputDto {
                project_root: proj_a.to_string_lossy().into_owned(),
                base_project_version: Some(base_snap.project_config_version.clone()),
                base_binding_version: Some(base_snap.binding_version.clone()),
                ops: vec![ProjectBindingDeltaOpDto {
                    kind: "add_step_skill".into(),
                    step_name: Some("检索去重".into()),
                    tool_kind: Some("skill".into()),
                    target_name: "lit-dedup".into(),
                    role_name: None,
                    enabled: None,
                    version_digest: Some(v1_digest.clone()),
                    expected_prior_present: Some(false),
                    expected_prior_digest: None,
                    declared_steps: None,
                }],
            },
        )
        .unwrap();
        assert_eq!(r2.status, "applied");
        assert!(r2.merged_concurrently);
        assert_eq!(
            r2.snapshot.step_skills[0].skills,
            vec!["skill-alpha".to_string(), "lit-dedup".to_string()]
        );

        let conflict_res = mutate_project_tool_bindings_at(
            &proj_a,
            Some(&store),
            &MutateProjectBindingsInputDto {
                project_root: proj_a.to_string_lossy().into_owned(),
                base_project_version: Some(base_snap.project_config_version.clone()),
                base_binding_version: Some(base_snap.binding_version.clone()),
                ops: vec![ProjectBindingDeltaOpDto {
                    kind: "pin_tool_version".into(),
                    step_name: None,
                    tool_kind: Some("skill".into()),
                    target_name: "lit-dedup".into(),
                    role_name: None,
                    enabled: None,
                    version_digest: Some("stale-overwrite".into()),
                    expected_prior_present: None,
                    expected_prior_digest: Some("unpinned".into()),
                    declared_steps: None,
                }],
            },
        )
        .unwrap();
        assert_eq!(conflict_res.status, "conflict");
        assert_eq!(conflict_res.conflicts.len(), 1);
        assert_eq!(conflict_res.snapshot.skill_pins[0].selected_digest, v1_digest);

        let projects = vec![
            fake_project_dto(&proj_a, "项目 A"),
            fake_project_dto(&proj_b, "项目 B"),
        ];

        let blocked_err = apply_selective_tool_action_at(
            Some(&store),
            &[],
            &projects,
            &[],
            &ApplySelectiveToolActionInputDto {
                tool_kind: "skill".into(),
                tool_name: "lit-dedup".into(),
                mode: "upgrade".into(),
                selected_project_paths: vec![proj_a.to_string_lossy().into_owned()],
                target_new_digest: Some("digest-v2".into()),
                proposed_files: None,
                sync_global_cli_targets: Some(true),
                confirm_global_single_version_impact: Some(false),
            },
        )
        .unwrap_err();
        assert!(blocked_err.starts_with("MULTI_VERSION_UNSUPPORTED:"));
        assert_eq!(
            inspect_project_tool_bindings_at(&proj_a).unwrap().skill_pins[0].selected_digest,
            v1_digest
        );

        let missing_proj = tmp.join("missing-proj");
        let expected_files = skill_upgrade_files(Some(&store), "lit-dedup", None);
        let partial = apply_selective_tool_action_at(
            Some(&store),
            &[],
            &projects,
            &[],
            &ApplySelectiveToolActionInputDto {
                tool_kind: "skill".into(),
                tool_name: "lit-dedup".into(),
                mode: "upgrade".into(),
                selected_project_paths: vec![
                    proj_a.to_string_lossy().into_owned(),
                    missing_proj.to_string_lossy().into_owned(),
                ],
                target_new_digest: Some(compute_proposed_digest(&expected_files)),
                proposed_files: None,
                sync_global_cli_targets: Some(false),
                confirm_global_single_version_impact: Some(false),
            },
        )
        .unwrap();
        assert!(partial.partial_failure);
        assert!(partial
            .receipts
            .iter()
            .any(|r| r.outcome == "upgraded" && r.project_name == "项目 A"));
        assert!(partial.receipts.iter().any(|r| r.outcome == "failed"));
        assert_eq!(read_skill_dir_text_files(&pinned_skill_dir(&proj_a, "lit-dedup").unwrap()), expected_files);
        let _ = fs::remove_dir_all(&tmp);
    }
}
