//! 项目按版本选用工具与职责、重读并按修改项增量合并提交绑定（R19 · V19A / V19B）：
//! - 在 `<project>/.ccode/local/tool-bindings.json` 与 `.ccode/local/pinned-skills/<name>/` 独立持久化项目选用的工具/职责版本摘要及冻结快照；
//! - `mutate_project_tool_bindings` 持项目配置锁重读最新 `.ccode/project.toml` 与 `tool-bindings.json`，不重叠修改项自动并发合并保留双方选择，同项真冲突绝不覆盖并返回最新快照待用户核对。

use super::*;
use sha2::{Digest, Sha256};

const TOOL_BINDINGS_REL: &str = ".ccode/local/tool-bindings.json";
const PINNED_SKILLS_REL_DIR: &str = ".ccode/local/pinned-skills";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectSkillPinDto {
    pub name: String,
    pub selected_digest: String,
    pub pinned_at: String,
    pub has_frozen_snapshot: bool,
    pub step_names: Vec<String>,
    pub in_project_pool: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectMcpPinDto {
    pub name: String,
    pub selected_digest: String,
    pub pinned_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectRolePinDto {
    pub role_id: String,
    pub role_name: String,
    pub selected_digest: String,
    pub declared_steps: Vec<String>,
    pub pinned_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ActiveTaskToolDecisionDto {
    pub run_id: String,
    pub task_label: String,
    pub tool_kind: String,
    pub tool_name: String,
    pub frozen_digest: String,
    pub pending_reload: bool,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub(super) struct ProjectToolBindingFile {
    pub skill_pins: Vec<ProjectSkillPinDto>,
    pub mcp_pins: Vec<ProjectMcpPinDto>,
    pub role_pins: Vec<ProjectRolePinDto>,
    pub active_task_decisions: Vec<ActiveTaskToolDecisionDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectStepSkillsDto {
    pub step_name: String,
    pub skills: Vec<String>,
    pub required_skills: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectToolBindingsSnapshotDto {
    pub project_root: String,
    pub project_config_version: String,
    pub binding_version: String,
    pub pool_skills: Vec<String>,
    pub step_skills: Vec<ProjectStepSkillsDto>,
    pub skill_pins: Vec<ProjectSkillPinDto>,
    pub mcp_pins: Vec<ProjectMcpPinDto>,
    pub role_pins: Vec<ProjectRolePinDto>,
    pub active_task_decisions: Vec<ActiveTaskToolDecisionDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectBindingDeltaOpDto {
    /// add_step_skill | remove_step_skill | set_pool_skill | pin_tool_version | pin_role_version | unbind_tool
    pub kind: String,
    pub step_name: Option<String>,
    /// skill | mcp
    pub tool_kind: Option<String>,
    pub target_name: String,
    pub role_name: Option<String>,
    pub enabled: Option<bool>,
    pub version_digest: Option<String>,
    pub expected_prior_present: Option<bool>,
    pub expected_prior_digest: Option<String>,
    pub declared_steps: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MutateProjectBindingsInputDto {
    pub project_root: String,
    pub base_project_version: Option<String>,
    pub base_binding_version: Option<String>,
    pub ops: Vec<ProjectBindingDeltaOpDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BindingConflictItemDto {
    pub scope: String,
    pub target_name: String,
    pub expected: String,
    pub actual: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MutateProjectBindingsResultDto {
    /// applied | conflict
    pub status: String,
    pub merged_concurrently: bool,
    pub conflicts: Vec<BindingConflictItemDto>,
    pub snapshot: ProjectToolBindingsSnapshotDto,
}

pub(super) fn sha256_text(text: &str) -> String {
    let mut h = Sha256::new();
    h.update(text.as_bytes());
    format!("{:x}", h.finalize())
}

pub(super) fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339()
}

fn bindings_file_path(project_root: &Path) -> PathBuf {
    project_root.join(TOOL_BINDINGS_REL)
}

pub(super) fn pinned_skill_dir(project_root: &Path, skill_name: &str) -> Result<PathBuf, String> {
    validate_skill_name(skill_name)?;
    Ok(project_root.join(PINNED_SKILLS_REL_DIR).join(skill_name))
}

pub(super) fn read_binding_file_at(
    project_root: &Path,
) -> Result<(ProjectToolBindingFile, String), String> {
    let path = bindings_file_path(project_root);
    if !path.exists() {
        return Ok((ProjectToolBindingFile::default(), "missing".into()));
    }
    let raw = fs::read_to_string(&path)
        .map_err(|e| format!("读取项目工具版本绑定失败（{}）: {e}", path.display()))?;
    let ver = sha256_text(&raw);
    let parsed: ProjectToolBindingFile = serde_json::from_str(&raw)
        .map_err(|e| format!("解析项目工具版本绑定失败（{}）: {e}", path.display()))?;
    Ok((parsed, ver))
}

pub(super) fn write_binding_file_at(
    project_root: &Path,
    data: &ProjectToolBindingFile,
) -> Result<String, String> {
    let path = bindings_file_path(project_root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建项目工具绑定目录失败: {e}"))?;
    }
    let raw =
        serde_json::to_string_pretty(data).map_err(|e| format!("序列化项目工具绑定失败: {e}"))?;
    crate::profiles::atomic_write(&path, &raw)?;
    Ok(sha256_text(&raw))
}

fn build_snapshot_from(
    project_root: &Path,
    proj_read: &crate::projects::ProjectConfigReadDto,
    bind_file: &ProjectToolBindingFile,
    bind_ver: &str,
) -> ProjectToolBindingsSnapshotDto {
    let mut skill_pins = bind_file.skill_pins.clone();
    for pin in &mut skill_pins {
        pin.in_project_pool = proj_read.config.skills.iter().any(|s| s == &pin.name);
        pin.step_names = proj_read
            .config
            .steps
            .iter()
            .filter(|st| st.skills.iter().any(|s| s == &pin.name))
            .map(|st| st.name.clone())
            .collect();
        pin.has_frozen_snapshot = pinned_skill_dir(project_root, &pin.name)
            .map(|p| p.join("SKILL.md").is_file())
            .unwrap_or(false);
    }
    ProjectToolBindingsSnapshotDto {
        project_root: project_root.to_string_lossy().into_owned(),
        project_config_version: proj_read.version.clone(),
        binding_version: bind_ver.to_string(),
        pool_skills: proj_read.config.skills.clone(),
        step_skills: proj_read
            .config
            .steps
            .iter()
            .map(|st| ProjectStepSkillsDto {
                step_name: st.name.clone(),
                skills: st.skills.clone(),
                required_skills: st.required_skills.clone(),
            })
            .collect(),
        skill_pins,
        mcp_pins: bind_file.mcp_pins.clone(),
        role_pins: bind_file.role_pins.clone(),
        active_task_decisions: bind_file.active_task_decisions.clone(),
    }
}

pub(super) fn inspect_project_tool_bindings_at(
    project_root: &Path,
) -> Result<ProjectToolBindingsSnapshotDto, String> {
    let proj_read = crate::projects::read_config_at(project_root);
    let (bind_file, bind_ver) = read_binding_file_at(project_root)?;
    Ok(build_snapshot_from(
        project_root,
        &proj_read,
        &bind_file,
        &bind_ver,
    ))
}

#[tauri::command]
pub async fn inspect_project_tool_bindings(
    project_root: String,
) -> Result<ProjectToolBindingsSnapshotDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = crate::projects::ensure_task_project_root(Path::new(
            &crate::sessions::expand_tilde(&project_root),
        ))?;
        inspect_project_tool_bindings_at(&root)
    })
    .await
    .map_err(|e| format!("读取项目工具绑定失败: {e}"))?
}

pub(super) fn freeze_skill_snapshot_to_project(
    store: &SkillStore,
    project_root: &Path,
    skill_name: &str,
) -> Result<bool, String> {
    let src = store.skill_dir(skill_name);
    if !src.is_dir() {
        return Ok(false);
    }
    let dst = pinned_skill_dir(project_root, skill_name)?;
    if dst.exists() {
        fs::remove_dir_all(&dst).map_err(|e| format!("清理旧冻结快照失败: {e}"))?;
    }
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建冻结快照目录失败: {e}"))?;
    }
    copy_dir_recursive(&src, &dst)?;
    Ok(true)
}

pub(super) fn upsert_skill_pin(
    project_root: &Path,
    store: Option<&SkillStore>,
    bind_file: &mut ProjectToolBindingFile,
    skill_name: &str,
    digest: &str,
    now: &str,
) -> Result<(), String> {
    let frozen = if let Some(st) = store {
        freeze_skill_snapshot_to_project(st, project_root, skill_name).unwrap_or(false)
    } else {
        pinned_skill_dir(project_root, skill_name)
            .map(|p| p.join("SKILL.md").is_file())
            .unwrap_or(false)
    };
    if let Some(existing) = bind_file.skill_pins.iter_mut().find(|p| p.name == skill_name) {
        existing.selected_digest = digest.to_string();
        existing.pinned_at = now.to_string();
        existing.has_frozen_snapshot = frozen;
    } else {
        bind_file.skill_pins.push(ProjectSkillPinDto {
            name: skill_name.to_string(),
            selected_digest: digest.to_string(),
            pinned_at: now.to_string(),
            has_frozen_snapshot: frozen,
            step_names: Vec::new(),
            in_project_pool: false,
        });
    }
    Ok(())
}

pub(super) fn mutate_project_tool_bindings_at(
    project_root: &Path,
    store: Option<&SkillStore>,
    input: &MutateProjectBindingsInputDto,
) -> Result<MutateProjectBindingsResultDto, String> {
    let _guard = crate::projects::project_config_lock(project_root)?;
    let proj_read = crate::projects::read_config_at(project_root);
    let (mut bind_file, bind_ver) = read_binding_file_at(project_root)?;

    let proj_changed = input
        .base_project_version
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some_and(|base| base != proj_read.version);
    let bind_changed = input
        .base_binding_version
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some_and(|base| base != bind_ver);
    let concurrent = proj_changed || bind_changed;

    let mut conflicts = Vec::new();
    if concurrent {
        for op in &input.ops {
            let target = op.target_name.trim();
            match op.kind.as_str() {
                "add_step_skill" | "remove_step_skill" => {
                    let step_name = op.step_name.as_deref().unwrap_or("").trim();
                    let present = proj_read
                        .config
                        .steps
                        .iter()
                        .find(|s| s.name == step_name)
                        .is_some_and(|s| s.skills.iter().any(|k| k == target));
                    if let Some(exp) = op.expected_prior_present {
                        if present != exp {
                            conflicts.push(BindingConflictItemDto {
                                scope: format!("step:{step_name}"),
                                target_name: target.to_string(),
                                expected: if exp { "已挂载".into() } else { "未挂载".into() },
                                actual: if present { "已挂载".into() } else { "未挂载".into() },
                                message: format!(
                                    "步骤「{step_name}」对技能「{target}」的绑定已被其他操作并发修改"
                                ),
                            });
                        }
                    }
                }
                "set_pool_skill" => {
                    let present = proj_read.config.skills.iter().any(|k| k == target);
                    if let Some(exp) = op.expected_prior_present {
                        if present != exp {
                            conflicts.push(BindingConflictItemDto {
                                scope: "project:pool".into(),
                                target_name: target.to_string(),
                                expected: if exp { "已选用".into() } else { "未选用".into() },
                                actual: if present { "已选用".into() } else { "未选用".into() },
                                message: format!("项目技能池中的「{target}」已被其他操作并发修改"),
                            });
                        }
                    }
                }
                "pin_tool_version" | "unbind_tool" => {
                    let tool_kind = op.tool_kind.as_deref().unwrap_or("skill");
                    let cur_digest = if tool_kind == "mcp" {
                        bind_file
                            .mcp_pins
                            .iter()
                            .find(|p| p.name == target)
                            .map(|p| p.selected_digest.as_str())
                    } else {
                        bind_file
                            .skill_pins
                            .iter()
                            .find(|p| p.name == target)
                            .map(|p| p.selected_digest.as_str())
                    };
                    if let Some(exp_digest) = op.expected_prior_digest.as_deref() {
                        let actual_str = cur_digest.unwrap_or("unpinned");
                        if actual_str != exp_digest {
                            conflicts.push(BindingConflictItemDto {
                                scope: format!("pin:{tool_kind}"),
                                target_name: target.to_string(),
                                expected: exp_digest.to_string(),
                                actual: actual_str.to_string(),
                                message: format!(
                                    "工具「{target}」的项目版本锁定已被并发变更为 {actual_str}"
                                ),
                            });
                        }
                    }
                }
                "pin_role_version" => {
                    let cur_digest = bind_file
                        .role_pins
                        .iter()
                        .find(|r| r.role_id == target)
                        .map(|r| r.selected_digest.as_str());
                    if let Some(exp_digest) = op.expected_prior_digest.as_deref() {
                        let actual_str = cur_digest.unwrap_or("unpinned");
                        if actual_str != exp_digest {
                            conflicts.push(BindingConflictItemDto {
                                scope: "pin:role".into(),
                                target_name: target.to_string(),
                                expected: exp_digest.to_string(),
                                actual: actual_str.to_string(),
                                message: format!(
                                    "职责「{target}」的项目版本锁定已被并发变更为 {actual_str}"
                                ),
                            });
                        }
                    }
                }
                _ => {}
            }
        }
    }

    if !conflicts.is_empty() {
        let snap = build_snapshot_from(project_root, &proj_read, &bind_file, &bind_ver);
        return Ok(MutateProjectBindingsResultDto {
            status: "conflict".into(),
            merged_concurrently: false,
            conflicts,
            snapshot: snap,
        });
    }

    let mut cfg = proj_read.config.clone();
    let mut cfg_dirty = false;
    let mut bind_dirty = false;
    let now = now_iso();

    for op in &input.ops {
        let target = op.target_name.trim();
        if target.is_empty() {
            continue;
        }
        match op.kind.as_str() {
            "add_step_skill" => {
                let step_name = op
                    .step_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or("缺少步骤名")?;
                let step = cfg
                    .steps
                    .iter_mut()
                    .find(|s| s.name == step_name)
                    .ok_or_else(|| format!("步骤不存在: {step_name}"))?;
                if !step.skills.iter().any(|s| s == target) {
                    step.skills.push(target.to_string());
                    cfg_dirty = true;
                }
                if !step.required_skills.iter().any(|s| s == target) {
                    step.required_skills.push(target.to_string());
                    cfg_dirty = true;
                }
                if let Some(digest) = op
                    .version_digest
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    upsert_skill_pin(project_root, store, &mut bind_file, target, digest, &now)?;
                    bind_dirty = true;
                }
            }
            "remove_step_skill" => {
                let step_name = op
                    .step_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or("缺少步骤名")?;
                let step = cfg
                    .steps
                    .iter_mut()
                    .find(|s| s.name == step_name)
                    .ok_or_else(|| format!("步骤不存在: {step_name}"))?;
                let before_len = step.skills.len() + step.required_skills.len();
                step.skills.retain(|s| s != target);
                step.required_skills.retain(|s| s != target);
                if step.skills.len() + step.required_skills.len() != before_len {
                    cfg_dirty = true;
                }
            }
            "set_pool_skill" => {
                if op.enabled.unwrap_or(true) {
                    if !cfg.skills.iter().any(|s| s == target) {
                        cfg.skills.push(target.to_string());
                        cfg_dirty = true;
                    }
                    if let Some(digest) = op
                        .version_digest
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        upsert_skill_pin(project_root, store, &mut bind_file, target, digest, &now)?;
                        bind_dirty = true;
                    }
                } else {
                    let prev = cfg.skills.len();
                    cfg.skills.retain(|s| s != target);
                    if cfg.skills.len() != prev {
                        cfg_dirty = true;
                    }
                }
            }
            "pin_tool_version" => {
                let tool_kind = op.tool_kind.as_deref().unwrap_or("skill");
                let digest = op
                    .version_digest
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or("缺少要锁定的工具版本摘要")?;
                if tool_kind == "mcp" {
                    if let Some(existing) = bind_file.mcp_pins.iter_mut().find(|p| p.name == target) {
                        existing.selected_digest = digest.to_string();
                        existing.pinned_at = now.clone();
                    } else {
                        bind_file.mcp_pins.push(ProjectMcpPinDto {
                            name: target.to_string(),
                            selected_digest: digest.to_string(),
                            pinned_at: now.clone(),
                        });
                    }
                } else {
                    upsert_skill_pin(project_root, store, &mut bind_file, target, digest, &now)?;
                }
                bind_dirty = true;
            }
            "pin_role_version" => {
                let digest = op
                    .version_digest
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or("缺少要锁定的职责版本摘要")?;
                let role_name = op
                    .role_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(target);
                let steps = op.declared_steps.clone().unwrap_or_default();
                if let Some(existing) = bind_file.role_pins.iter_mut().find(|r| r.role_id == target) {
                    existing.role_name = role_name.to_string();
                    existing.selected_digest = digest.to_string();
                    existing.declared_steps = steps;
                    existing.pinned_at = now.clone();
                } else {
                    bind_file.role_pins.push(ProjectRolePinDto {
                        role_id: target.to_string(),
                        role_name: role_name.to_string(),
                        selected_digest: digest.to_string(),
                        declared_steps: steps,
                        pinned_at: now.clone(),
                    });
                }
                bind_dirty = true;
            }
            "unbind_tool" => {
                let tool_kind = op.tool_kind.as_deref().unwrap_or("skill");
                if tool_kind == "mcp" {
                    let prev = bind_file.mcp_pins.len();
                    bind_file.mcp_pins.retain(|p| p.name != target);
                    if bind_file.mcp_pins.len() != prev {
                        bind_dirty = true;
                    }
                } else {
                    let prev_pool = cfg.skills.len();
                    cfg.skills.retain(|s| s != target);
                    if cfg.skills.len() != prev_pool {
                        cfg_dirty = true;
                    }
                    for st in &mut cfg.steps {
                        let prev_st = st.skills.len() + st.required_skills.len();
                        st.skills.retain(|s| s != target);
                        st.required_skills.retain(|s| s != target);
                        if st.skills.len() + st.required_skills.len() != prev_st {
                            cfg_dirty = true;
                        }
                    }
                    let prev_pins = bind_file.skill_pins.len();
                    bind_file.skill_pins.retain(|p| p.name != target);
                    if bind_file.skill_pins.len() != prev_pins {
                        bind_dirty = true;
                    }
                    if let Ok(pdir) = pinned_skill_dir(project_root, target) {
                        if pdir.exists() {
                            let _ = fs::remove_dir_all(&pdir);
                        }
                    }
                }
            }
            other => return Err(format!("不支持的项目绑定操作类型: {other}")),
        }
    }

    if cfg_dirty {
        crate::projects::write_config_at(project_root, &cfg)?;
    }
    let next_bind_ver = if bind_dirty {
        write_binding_file_at(project_root, &bind_file)?
    } else {
        bind_ver
    };
    let fresh_proj = crate::projects::read_config_at(project_root);
    let snapshot = build_snapshot_from(project_root, &fresh_proj, &bind_file, &next_bind_ver);

    Ok(MutateProjectBindingsResultDto {
        status: "applied".into(),
        merged_concurrently: concurrent && (cfg_dirty || bind_dirty),
        conflicts: Vec::new(),
        snapshot,
    })
}

#[tauri::command]
pub async fn mutate_project_tool_bindings(
    input: MutateProjectBindingsInputDto,
) -> Result<MutateProjectBindingsResultDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = crate::projects::ensure_task_project_root(Path::new(
            &crate::sessions::expand_tilde(&input.project_root),
        ))?;
        let store = SkillStore::default_paths().ok();
        mutate_project_tool_bindings_at(&root, store.as_ref(), &input)
    })
    .await
    .map_err(|e| format!("提交项目工具绑定失败: {e}"))?
}
