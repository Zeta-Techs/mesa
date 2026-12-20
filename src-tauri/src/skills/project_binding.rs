//! 项目按版本选用工具与职责、重读并按修改项增量合并提交绑定（R19 · V19A / V19B）：
//! - 在 `<project>/.ccode/local/tool-bindings.json` 与 `.ccode/local/pinned-skills/<name>/` 独立持久化项目选用的工具/职责版本摘要及冻结快照；
//! - `mutate_project_tool_bindings` 持项目配置锁重读最新 `.ccode/project.toml` 与 `tool-bindings.json`，不重叠修改项自动并发合并保留双方选择，同项真冲突绝不覆盖并返回最新快照待用户核对。

use super::*;
use sha2::{Digest, Sha256};

const TOOL_BINDINGS_REL: &str = ".ccode/local/tool-bindings.json";
const PINNED_SKILLS_REL_DIR: &str = ".ccode/local/pinned-skills";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PreviousSkillVersionDto {
    pub digest: String,
    pub snapshot_id: uuid::Uuid,
    pub content_sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectSkillPinDto {
    pub name: String,
    pub selected_digest: String,
    pub pinned_at: String,
    pub has_frozen_snapshot: bool,
    pub step_names: Vec<String>,
    pub in_project_pool: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_version: Option<PreviousSkillVersionDto>,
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
    /// add_step_skill | remove_step_skill | set_pool_skill | pin_tool_version | pin_role_version | restore_previous_skill | unbind_tool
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
    let root = crate::paths::canonicalize_plain(project_root).map_err(|e| e.to_string())?;
    let dir = root.join(PINNED_SKILLS_REL_DIR).join(skill_name);
    validate_skill_snapshot_location(&root, &dir)?;
    Ok(dir)
}

fn validate_skill_snapshot_location(root: &Path, dir: &Path) -> Result<(), String> {
    let existing = dir.ancestors().find(|p| fs::symlink_metadata(p).is_ok()).ok_or("找不到技能快照上级目录")?;
    let canonical = crate::paths::canonicalize_plain(existing).map_err(|e| format!("读取技能快照失败：{e}"))?;
    let canon_root = crate::paths::canonicalize_plain(root).map_err(|e| e.to_string())?;
    let safe_rel = existing.strip_prefix(&canon_root).or_else(|_| existing.strip_prefix(root)).is_ok_and(|r| {
        let mut cur = canon_root.clone();
        !r.components().any(|c| {
            cur.push(c);
            matches!(c, std::path::Component::ParentDir) || fs::symlink_metadata(&cur).map_or(true, |m| m.file_type().is_symlink())
        }) && crate::paths::same_path(&canonical.to_string_lossy(), &cur.to_string_lossy())
    });
    if !crate::paths::path_within_path(&canonical, &canon_root) || !safe_rel {
        return Err("技能快照路径越出项目或经由链接，无法核对".into());
    }
    Ok(())
}

pub(super) fn skill_snapshot_sha256(root: &Path, dir: &Path) -> Result<String, String> {
    validate_skill_snapshot_location(root, dir)?;
    if !dir.join("SKILL.md").is_file() {
        return Err("技能快照缺少 SKILL.md".into());
    }
    fn collect(
        base: &Path,
        dir: &Path,
        files: &mut std::collections::BTreeMap<String, Option<String>>,
        depth: usize,
    ) -> Result<(), String> {
        if depth > MAX_WALK_DEPTH {
            return Err("技能快照目录嵌套过深".into());
        }
        for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let path = entry.path();
            let kind = entry.file_type().map_err(|e| e.to_string())?;
            let mut parts = Vec::new();
            for part in path
                .strip_prefix(base)
                .map_err(|e| e.to_string())?
                .components()
            {
                let part = part
                    .as_os_str()
                    .to_str()
                    .ok_or("技能快照文件名不是 UTF-8")?;
                crate::paths::validate_fs_name(part)?;
                parts.push(part);
            }
            let rel = parts.join("/");
            if kind.is_symlink() {
                return Err(format!("技能快照含链接：{rel}"));
            }
            let digest = if kind.is_dir() {
                validate_skill_snapshot_location(base, &path)?;
                collect(base, &path, files, depth + 1)?;
                None
            } else if kind.is_file() {
                let mut file = fs::File::open(&path)
                    .map_err(|e| format!("打开技能快照文件 {rel} 失败：{e}"))?;
                let mut digest = Sha256::new();
                std::io::copy(&mut file, &mut digest)
                    .map_err(|e| format!("读取技能快照文件 {rel} 失败：{e}"))?;
                Some(format!("{:x}", digest.finalize()))
            } else {
                return Err(format!("技能快照含特殊文件：{rel}"));
            };
            files.insert(rel, digest);
        }
        Ok(())
    }
    let mut files = std::collections::BTreeMap::new();
    collect(dir, dir, &mut files, 0)?;
    let manifest = serde_json::to_string(&files).map_err(|e| e.to_string())?;
    Ok(sha256_text(&manifest))
}

pub(super) fn verified_skill_pin(
    root: &Path,
    pin: &ProjectSkillPinDto,
) -> Result<(PathBuf, String), String> {
    if !matches!(pin.selected_digest.len(), 32 | 64)
        || !pin
            .selected_digest
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit())
    {
        return Err("项目固定技能没有可核对的版本摘要".into());
    }
    let path = pinned_skill_dir(root, &pin.name)?;
    let sha256 = skill_snapshot_sha256(root, &path)?;
    let matches = match pin.content_sha256.as_deref() {
        Some(expected) => expected == sha256,
        None => {
            dir_manifest_hash_at(&path, false).0.as_deref() == Some(pin.selected_digest.as_str())
                || upgrade_impact::matches_legacy_upgrade_digest(&path, &pin.selected_digest)
        }
    };
    if !matches {
        return Err("项目锁定的技能快照已变化，请到技能页重新核对版本".into());
    }
    Ok((path, sha256))
}

pub(crate) fn inspect_step_skill_pins(
    project_root: &Path,
    step_skills: &[String],
) -> Result<HashMap<String, Result<String, String>>, String> {
    let _guard = crate::projects::project_config_lock(project_root)?;
    let (bindings, _) = read_binding_file_at(project_root)?;
    Ok(bindings
        .skill_pins
        .into_iter()
        .filter(|pin| step_skills.contains(&pin.name))
        .map(|pin| {
            let checked = verified_skill_pin(project_root, &pin).map(|_| pin.selected_digest);
            (pin.name, checked)
        })
        .collect())
}

fn freeze_pinned_skills_locked(
    project_root: &Path,
    target_dir: &Path,
    filter_names: Option<&[String]>,
) -> Result<String, String> {
    let (bindings, _) = read_binding_file_at(project_root)?;
    let same_dir = crate::paths::same_path_canonical(
        &project_root.to_string_lossy(),
        &target_dir.to_string_lossy(),
    );
    let mut lines = Vec::new();
    for pin in bindings.skill_pins.iter().filter(|pin| {
        filter_names.is_none_or(|names| names.iter().any(|name| name == &pin.name))
    }) {
        let (source, sha256) = verified_skill_pin(project_root, pin)
            .map_err(|e| format!("固定技能「{}」：{e}", pin.name))?;
        let relative = if same_dir {
            format!("{PINNED_SKILLS_REL_DIR}/{}", pin.name)
        } else {
            let rel = format!(".ccode/local/step-skill-snapshots/{sha256}/{}", pin.name);
            let destination = target_dir.join(&rel);
            validate_skill_snapshot_location(target_dir, &destination)?;
            if !destination.exists() {
                let parent = destination.parent().ok_or("找不到工作区技能上级目录")?;
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                let staging = parent.join(format!(".staging-{}", uuid::Uuid::new_v4()));
                fs::create_dir(&staging).map_err(|e| e.to_string())?;
                let result = (|| {
                    copy_dir_recursive(&source, &staging)?;
                    if skill_snapshot_sha256(target_dir, &staging)? != sha256 {
                        return Err("复制期间固定技能内容发生变化".into());
                    }
                    fs::rename(&staging, &destination).map_err(|e| e.to_string())
                })();
                if result.is_err() {
                    let _ = fs::remove_dir_all(&staging);
                }
                result?;
            }
            if skill_snapshot_sha256(target_dir, &destination)? != sha256 {
                return Err(format!(
                    "工作区的固定技能「{}」快照已变化，请重新核对",
                    pin.name
                ));
            }
            rel
        };
        let path =
            serde_json::to_string(&format!("{relative}/SKILL.md")).map_err(|e| e.to_string())?;
        lines.push(format!("- 技能 `{}`，版本 `{}`，路径 {path}", pin.name, pin.selected_digest));
    }
    if lines.is_empty() {
        return Ok(String::new());
    }
    Ok(format!(
        "\n\n## 本次执行的项目固定技能\n\n先读取以下路径中的 SKILL.md。这些技能一律使用所列快照。同名全局技能不适用于本次执行。技能随附的文件和脚本以同一快照目录为基准。\n\n{}\n",
        lines.join("\n")
    ))
}

// 调用方持项目配置锁，连同任务书一起发布本次开工的版本引用。
pub(super) fn freeze_step_skill_snapshots(
    project_root: &Path,
    worktree: &Path,
    step_skills: &[String],
) -> Result<String, String> {
    freeze_pinned_skills_locked(project_root, worktree, Some(step_skills))
}

/// 定时任务读取项目固定技能快照：未固定返回 Ok(None)；已固定则核验 SHA-256、
/// 物化到运行目录并返回提示词片段与该固定版 `SKILL.md` 声明的 outputs 契约；快照损坏时阻断运行。
pub(crate) fn freeze_schedule_pinned_skill(
    project_root: &Path,
    work_dir: &Path,
    skill_name: &str,
) -> Result<Option<(String, Vec<String>)>, String> {
    let Ok(project) = crate::paths::canonicalize_plain(project_root) else {
        return Ok(None);
    };
    let _guard = crate::projects::project_config_lock(&project)?;
    let (bindings, _) = read_binding_file_at(&project)?;
    let Some(pin) = bindings.skill_pins.iter().find(|p| p.name == skill_name) else {
        return Ok(None);
    };
    let (pinned_dir, _) = verified_skill_pin(&project, pin)
        .map_err(|e| format!("固定技能「{}」：{e}", pin.name))?;
    let target = crate::paths::canonicalize_plain(work_dir).unwrap_or_else(|_| work_dir.to_path_buf());
    let prompt = freeze_pinned_skills_locked(&project, &target, Some(&[skill_name.to_string()]))?;
    let outputs = parse_skill_md(&pinned_dir.join("SKILL.md")).outputs;
    Ok(Some((prompt, outputs)))
}

/// 采纳定时任务产物时读取项目固定技能声明的 outputs（无固定版或目录无效时返回空）。
pub(crate) fn pinned_skill_declared_outputs(project_root: &Path, skill_name: &str) -> Vec<String> {
    let Ok(project) = crate::paths::canonicalize_plain(project_root) else {
        return Vec::new();
    };
    let Ok((bindings, _)) = read_binding_file_at(&project) else {
        return Vec::new();
    };
    let Some(pin) = bindings.skill_pins.iter().find(|p| p.name == skill_name) else {
        return Vec::new();
    };
    let Ok((pinned_dir, _)) = verified_skill_pin(&project, pin) else {
        return Vec::new();
    };
    parse_skill_md(&pinned_dir.join("SKILL.md")).outputs
}

/// 供目标运行优先查项目固定技能快照（已固定时强校验 SHA-256，不回退全局）。
pub(crate) fn verified_pinned_skill_dir(project_root: &Path, name: &str) -> Result<Option<(PathBuf, String)>, String> {
    let owner = crate::project_memory::lifecycle::resolve_memory_project_root(project_root)
        .or_else(|_| crate::paths::canonicalize_plain(project_root).map_err(|e| e.to_string()))?;
    if !bindings_file_path(&owner).exists() {
        return Ok(None);
    }
    let _guard = crate::projects::project_config_lock(&owner)?;
    let (bindings, _) = read_binding_file_at(&owner)?;
    let Some(pin) = bindings.skill_pins.iter().find(|p| p.name == name) else {
        return Ok(None);
    };
    let (dir, sha) = verified_skill_pin(&owner, pin).map_err(|e| format!("固定技能「{}」：{e}", pin.name))?;
    Ok(Some((dir, sha)))
}

/// 普通项目会话（主对话、子会话、工作树分支会话）加载已核验的项目固定技能指令。
pub(crate) fn project_pinned_skills_context_at(
    project_root: &Path,
    work_dir: Option<&Path>,
) -> Result<String, String> {
    if !project_root.is_dir() {
        return Ok(String::new());
    }
    let owner = crate::project_memory::lifecycle::resolve_memory_project_root(project_root)
        .or_else(|_| crate::paths::canonicalize_plain(project_root).map_err(|e| e.to_string()))?;
    if !bindings_file_path(&owner).exists() {
        return Ok(String::new());
    }
    let _guard = crate::projects::project_config_lock(&owner)?;
    let target = work_dir
        .filter(|d| d.is_dir())
        .and_then(|d| crate::paths::canonicalize_plain(d).ok())
        .unwrap_or_else(|| owner.clone());
    freeze_pinned_skills_locked(&owner, &target, None)
}

pub(crate) fn write_step_task_md(
    worktree_path: &str,
    content: String,
    step_name: Option<&str>,
) -> Result<(), String> {
    let root =
        crate::paths::canonicalize_plain(Path::new(&crate::sessions::expand_tilde(worktree_path)))
            .map_err(|e| format!("工作区目录无效: {e}"))?;
    let project = if step_name.is_some() {
        let conn = crate::workspaces::db()?;
        let workspace = crate::workspaces::query_workspaces(&conn)?
            .into_iter()
            .find(|workspace| {
                workspace.status == "active"
                    && crate::paths::canonical_path_key(&workspace.worktree_path)
                        == crate::paths::path_key(&root.to_string_lossy())
            })
            .ok_or("找不到已登记的活动工作区，无法核对步骤技能")?;
        let repo = crate::workspaces::live_repo_in(Some(&conn), &workspace);
        Some(crate::projects::ensure_task_project_root(&repo)?)
    } else {
        None
    };
    write_step_task_md_at(&root, content, project.as_deref().zip(step_name))
}

pub(super) fn write_step_task_md_at(
    root: &Path,
    mut content: String,
    step: Option<(&Path, &str)>,
) -> Result<(), String> {
    const CAP: usize = 64 * 1024;
    let _guard = step
        .map(|(project_root, _)| crate::projects::project_config_lock(project_root))
        .transpose()?;
    if let Some((project_root, step_name)) = step {
        let read = crate::projects::read_config_at(project_root);
        let step = read
            .config
            .steps
            .iter()
            .find(|step| step.name == step_name)
            .ok_or("项目步骤已变化，请重新核对后开工")?;
        content.push_str(&freeze_step_skill_snapshots(
            project_root,
            root,
            &step.skills,
        )?);
    }
    if content.len() > CAP {
        return Err("TASK.md 内容超过 64 KB".into());
    }
    // 任务书是开工脚手架，不进入工作区交付提交。
    crate::projects::exclude_task_md(root);
    crate::profiles::atomic_write(&root.join("TASK.md"), &content)
}

pub(super) fn previous_skill_dir(parent: &Path, id: uuid::Uuid) -> PathBuf {
    parent.join(format!(".mesa-skill-previous-{id}"))
}

pub(super) fn activate_skill_snapshot<T>(
    target: &Path,
    incoming: &Path,
    commit: impl FnOnce(Option<uuid::Uuid>) -> Result<T, String>,
) -> Result<T, String> {
    let parent = target.parent().ok_or("缺少技能快照上级目录")?;
    let backup_id = uuid::Uuid::new_v4();
    let backup = previous_skill_dir(parent, backup_id);
    let has_previous = fs::symlink_metadata(target).is_ok();
    if has_previous {
        fs::rename(target, &backup).map_err(|e| format!("无法保留当前技能版本：{e}"))?;
    }
    let switched = fs::rename(incoming, target);
    let installed = switched.is_ok();
    let result = switched
        .map_err(|e| format!("无法切换技能版本：{e}"))
        .and_then(|()| commit(has_previous.then_some(backup_id)));
    if result.is_err() {
        if installed {
            fs::rename(target, incoming).map_err(|e| {
                format!("恢复时无法移开新版本：{e}。原版本位于 {}", backup.display())
            })?;
        }
        if has_previous {
            fs::rename(&backup, target)
                .map_err(|e| format!("恢复旧版本失败：{e}。原版本位于 {}", backup.display()))?;
        }
    }
    result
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

fn publish_library_skill<T>(
    store: &SkillStore,
    project_root: &Path,
    skill_name: &str,
    selected_digest: &str,
    commit: impl FnOnce(String, Option<uuid::Uuid>) -> Result<T, String>,
) -> Result<T, String> {
    validate_skill_name(skill_name)?;
    let src = store.skill_dir(skill_name);
    let src =
        crate::paths::canonicalize_plain(&src).map_err(|e| format!("技能库文件不可读：{e}"))?;
    let content_sha256 = skill_snapshot_sha256(&src, &src)?;
    if dir_manifest_hash_at(&src, false).0.as_deref() != Some(selected_digest) {
        return Err("技能库内容已变化，请重新加载后锁定版本".into());
    }
    let dst = pinned_skill_dir(project_root, skill_name)?;
    let parent = dst.parent().ok_or("缺少技能快照上级目录")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let staging = parent.join(format!(".mesa-skill-staging-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&staging).map_err(|e| e.to_string())?;
    let install = (|| {
        copy_dir_recursive(&src, &staging)?;
        if skill_snapshot_sha256(project_root, &staging)? != content_sha256 {
            return Err("复制期间技能库内容已变化，请重试".into());
        }
        activate_skill_snapshot(&dst, &staging, |backup| commit(content_sha256, backup))
    })();
    if install.is_err() {
        let _ = fs::remove_dir_all(&staging);
    }
    install
}

pub(super) fn publish_skill_pin<T>(
    project_root: &Path,
    store: Option<&SkillStore>,
    bind_file: &mut ProjectToolBindingFile,
    skill_name: &str,
    digest: &str,
    now: &str,
    commit: impl FnOnce(&mut ProjectToolBindingFile) -> Result<T, String>,
) -> Result<T, String> {
    let previous = bind_file
        .skill_pins
        .iter()
        .find(|pin| pin.name == skill_name)
        .cloned();
    let previous_verified = previous.as_ref().and_then(|pin| {
        verified_skill_pin(project_root, pin)
            .ok()
            .map(|(_, sha256)| (pin.selected_digest.clone(), sha256))
    });
    if previous_verified
        .as_ref()
        .is_some_and(|(selected, _)| selected == digest)
    {
        return commit(bind_file);
    }
    let store = store.ok_or("技能库不可访问，无法固定技能版本")?;
    let destination = pinned_skill_dir(project_root, skill_name)?;
    publish_library_skill(
        store,
        project_root,
        skill_name,
        digest,
        |content_sha256, backup| {
            let mut pin = ProjectSkillPinDto {
                name: skill_name.to_string(),
                selected_digest: digest.to_string(),
                pinned_at: now.to_string(),
                has_frozen_snapshot: true,
                content_sha256: Some(content_sha256),
                previous_version: previous.and_then(|pin| pin.previous_version),
                ..Default::default()
            };
            if let Some(((digest, sha256), snapshot_id)) = previous_verified.zip(backup) {
                let parent = destination.parent().ok_or("缺少技能快照上级目录")?;
                if skill_snapshot_sha256(project_root, &previous_skill_dir(parent, snapshot_id))?
                    != sha256
                {
                    return Err("切换期间原技能快照发生变化，已取消锁定".into());
                }
                pin.previous_version = Some(PreviousSkillVersionDto {
                    digest,
                    snapshot_id,
                    content_sha256: sha256,
                });
            }
            if let Some(existing) = bind_file
                .skill_pins
                .iter_mut()
                .find(|entry| entry.name == skill_name)
            {
                *existing = pin;
            } else {
                bind_file.skill_pins.push(pin);
            }
            commit(bind_file)
        },
    )
}

fn publish_requested_skill_pins(
    root: &Path,
    store: Option<&SkillStore>,
    bindings: &mut ProjectToolBindingFile,
    pending: &[(String, String)],
    now: &str,
    commit: &mut impl FnMut(&ProjectToolBindingFile) -> Result<String, String>,
) -> Result<String, String> {
    let Some(((name, digest), rest)) = pending.split_first() else {
        return commit(bindings);
    };
    publish_skill_pin(root, store, bindings, name, digest, now, |bindings| {
        publish_requested_skill_pins(root, store, bindings, rest, now, commit)
    })
}

fn restore_previous_skill_at(
    root: &Path,
    bind_file: &mut ProjectToolBindingFile,
    op: &ProjectBindingDeltaOpDto,
) -> Result<String, String> {
    let pin_index = bind_file
        .skill_pins
        .iter()
        .position(|p| p.name == op.target_name)
        .ok_or("此项目没有该技能的固定版本")?;
    let pin = &mut bind_file.skill_pins[pin_index];
    let previous = pin
        .previous_version
        .clone()
        .ok_or("此技能没有可回退的上一版")?;
    if op.expected_prior_digest.as_deref() != Some(pin.selected_digest.as_str())
        || op.version_digest.as_deref() != Some(previous.digest.as_str())
    {
        return Err("技能版本已变化，请重新加载后核对".into());
    }
    let destination = pinned_skill_dir(root, &pin.name)?;
    let parent = destination.parent().ok_or("找不到技能快照上级目录")?;
    let source = previous_skill_dir(parent, previous.snapshot_id);
    if skill_snapshot_sha256(root, &source)? != previous.content_sha256 {
        return Err("上一版技能快照已变化，无法安全回退".into());
    }
    let (_, current_sha256) = verified_skill_pin(root, pin)?;
    let current_digest = std::mem::replace(&mut pin.selected_digest, previous.digest);
    pin.content_sha256 = Some(previous.content_sha256);
    pin.pinned_at = now_iso();
    for decision in &mut bind_file.active_task_decisions {
        if decision.tool_kind == "skill" && decision.tool_name == pin.name {
            decision.pending_reload = decision.frozen_digest != pin.selected_digest;
            decision.updated_at = pin.pinned_at.clone();
        }
    }
    activate_skill_snapshot(&destination, &source, |backup_id| {
        let snapshot_id = backup_id.ok_or("当前技能快照在核对后消失")?;
        if skill_snapshot_sha256(root, &destination)?
            != bind_file.skill_pins[pin_index]
                .content_sha256
                .as_deref()
                .unwrap_or_default()
            || skill_snapshot_sha256(root, &previous_skill_dir(parent, snapshot_id))?
                != current_sha256
        {
            return Err("切换期间技能快照发生变化，已取消回退".into());
        }
        bind_file.skill_pins[pin_index].previous_version = Some(PreviousSkillVersionDto {
            digest: current_digest,
            content_sha256: current_sha256,
            snapshot_id,
        });
        write_binding_file_at(root, bind_file)
    })
}

pub(super) fn mutate_project_tool_bindings_at(
    project_root: &Path,
    store: Option<&SkillStore>,
    input: &MutateProjectBindingsInputDto,
) -> Result<MutateProjectBindingsResultDto, String> {
    let _guard = crate::projects::project_config_lock(project_root)?;
    let proj_read = crate::projects::read_config_at(project_root);
    let (mut bind_file, bind_ver) = read_binding_file_at(project_root)?;
    if input
        .ops
        .iter()
        .any(|op| op.kind == "restore_previous_skill")
    {
        let [op] = input.ops.as_slice() else {
            return Err("请单独确认一个技能的版本回退".into());
        };
        if input.base_binding_version.as_deref() != Some(bind_ver.as_str()) {
            return Err("项目工具版本已变化，请重新加载后核对".into());
        }
        let version = restore_previous_skill_at(project_root, &mut bind_file, op)?;
        return Ok(MutateProjectBindingsResultDto {
            status: "applied".into(),
            merged_concurrently: false,
            conflicts: Vec::new(),
            snapshot: build_snapshot_from(project_root, &proj_read, &bind_file, &version),
        });
    }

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
    let mut pending_skill_pins = std::collections::BTreeMap::new();
    let mut unbound_skills: Vec<(&str, Option<uuid::Uuid>)> = Vec::new();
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
                    pending_skill_pins.insert(target.to_string(), digest.to_string());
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
                        pending_skill_pins.insert(target.to_string(), digest.to_string());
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
                    pending_skill_pins.insert(target.to_string(), digest.to_string());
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
                    let prev_backup = bind_file
                        .skill_pins
                        .iter()
                        .find(|p| p.name == target)
                        .and_then(|p| p.previous_version.as_ref().map(|v| v.snapshot_id));
                    let prev_pins = bind_file.skill_pins.len();
                    bind_file.skill_pins.retain(|p| p.name != target);
                    if bind_file.skill_pins.len() != prev_pins {
                        bind_dirty = true;
                    }
                    pending_skill_pins.remove(target);
                    unbound_skills.push((target, prev_backup));
                }
            }
            other => return Err(format!("不支持的项目绑定操作类型: {other}")),
        }
    }

    let pending: Vec<_> = pending_skill_pins.into_iter().collect();
    let next_bind_ver = publish_requested_skill_pins(
        project_root,
        store,
        &mut bind_file,
        &pending,
        &now,
        &mut |bindings| {
            if cfg_dirty {
                crate::projects::write_config_at(project_root, &cfg)?;
            }
            if !bind_dirty {
                return Ok(bind_ver.clone());
            }
            write_binding_file_at(project_root, bindings).or_else(|error| {
                if cfg_dirty {
                    crate::projects::write_config_at(project_root, &proj_read.config)
                        .map_err(|rollback| format!("{error}。恢复项目步骤失败：{rollback}"))?;
                }
                Err(error)
            })
        },
    )?;
    for (name, prev_backup) in unbound_skills {
        if !bind_file.skill_pins.iter().any(|pin| pin.name == name) {
            if let Ok(path) = pinned_skill_dir(project_root, name) {
                let _ = fs::remove_dir_all(&path);
                if let (Some(parent), Some(snapshot_id)) = (path.parent(), prev_backup) {
                    let _ = fs::remove_dir_all(previous_skill_dir(parent, snapshot_id));
                }
            }
        }
    }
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

#[tauri::command]
pub async fn project_pinned_skills_context(
    project_root: String,
    work_dir: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(crate::sessions::expand_tilde(project_root.trim()));
        let work = work_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| PathBuf::from(crate::sessions::expand_tilde(s)));
        project_pinned_skills_context_at(&root, work.as_deref())
    })
    .await
    .map_err(|e| format!("核对项目固定技能失败: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup_pinned_project(skill_name: &str, v1_md: &str, v2_md: Option<&str>) -> (PathBuf, PathBuf, SkillStore, String, Option<String>) {
        let base = std::env::temp_dir().join(format!("mesa-pin-runtime-{}", uuid::Uuid::new_v4()));
        let proj = base.join("study");
        let store_root = base.join("skills-store");
        fs::create_dir_all(proj.join(".ccode")).unwrap();
        fs::write(proj.join(".ccode/project.toml"), "id = \"proj-pin-1\"\nwork_mode = \"research\"\n").unwrap();
        let store = SkillStore {
            lib: store_root.clone(),
            json_path: base.join("skills.json"),
        };
        let skill_dir = store.skill_dir(skill_name);
        fs::create_dir_all(skill_dir.join("scripts")).unwrap();
        fs::write(skill_dir.join("SKILL.md"), v1_md).unwrap();
        fs::write(skill_dir.join("scripts/helper.txt"), "v1-helper").unwrap();
        let d1 = dir_manifest_hash_at(&skill_dir, false).0.unwrap();
        let pin_res = mutate_project_tool_bindings_at(
            &proj,
            Some(&store),
            &MutateProjectBindingsInputDto {
                project_root: proj.to_string_lossy().into_owned(),
                base_project_version: None,
                base_binding_version: None,
                ops: vec![ProjectBindingDeltaOpDto {
                    kind: "set_pool_skill".into(),
                    step_name: None,
                    tool_kind: Some("skill".into()),
                    target_name: skill_name.into(),
                    role_name: None,
                    enabled: Some(true),
                    version_digest: Some(d1.clone()),
                    expected_prior_present: None,
                    expected_prior_digest: None,
                    declared_steps: None,
                }],
            },
        )
        .unwrap();
        assert_eq!(pin_res.status, "applied");

        let d2 = v2_md.map(|md| {
            fs::write(skill_dir.join("SKILL.md"), md).unwrap();
            fs::write(skill_dir.join("scripts/helper.txt"), "v2-helper").unwrap();
            let digest = dir_manifest_hash_at(&skill_dir, false).0.unwrap();
            let up = mutate_project_tool_bindings_at(
                &proj,
                Some(&store),
                &MutateProjectBindingsInputDto {
                    project_root: proj.to_string_lossy().into_owned(),
                    base_project_version: None,
                    base_binding_version: None,
                    ops: vec![ProjectBindingDeltaOpDto {
                        kind: "pin_tool_version".into(),
                        step_name: None,
                        tool_kind: Some("skill".into()),
                        target_name: skill_name.into(),
                        role_name: None,
                        enabled: None,
                        version_digest: Some(digest.clone()),
                        expected_prior_present: None,
                        expected_prior_digest: None,
                        declared_steps: None,
                    }],
                },
            )
            .unwrap();
            assert_eq!(up.status, "applied");
            digest
        });
        (base, proj, store, d1, d2)
    }

    #[test]
    fn regular_session_and_schedule_consume_verified_pinned_skill_and_block_tampering() {
        let v1 = "---\nname: weekly-audit\noutputs:\n  - reports/v1.md\n---\n# V1 规则\n";
        let v2 = "---\nname: weekly-audit\noutputs:\n  - reports/v2.md\n---\n# V2 规则\n";
        let (base, proj, store, d1, d2) = setup_pinned_project("weekly-audit", v1, Some(v2));
        let d2 = d2.unwrap();
        let wt = base.join("sched-worktree");
        fs::create_dir_all(&wt).unwrap();

        // 1. 普通会话在项目根直接指向已核验的 .ccode/local/pinned-skills/weekly-audit/SKILL.md
        let root_ctx = project_pinned_skills_context_at(&proj, None).unwrap();
        assert!(root_ctx.contains("weekly-audit") && root_ctx.contains(&d2));
        assert!(root_ctx.contains(".ccode/local/pinned-skills/weekly-audit/SKILL.md"));

        // 2. 定时任务在隔离工作树物化 V2 副本并带出 V2 声明的 outputs 契约
        let (sched_prompt, sched_outputs) =
            freeze_schedule_pinned_skill(&proj, &wt, "weekly-audit").unwrap().unwrap();
        assert!(sched_prompt.contains(&d2));
        assert_eq!(sched_outputs, vec!["reports/v2.md".to_string()]);
        let (_, path_json) = sched_prompt.lines().find_map(|l| l.split_once("，路径 ")).unwrap();
        let rel: String = serde_json::from_str(path_json).unwrap();
        assert!(fs::read_to_string(wt.join(&rel)).unwrap().contains("# V2 规则"));
        assert_eq!(
            fs::read_to_string(wt.join(&rel).with_file_name("scripts").join("helper.txt")).unwrap(),
            "v2-helper"
        );
        // 未固定的其他技能返回 None（不拦截存量任务）
        assert!(freeze_schedule_pinned_skill(&proj, &wt, "unpinned-skill").unwrap().is_none());

        // 3. 回退到 V1 后，普通会话与定时任务立即切回 V1 字节与 V1 outputs
        let (_, bind_ver) = read_binding_file_at(&proj).unwrap();
        let rb = mutate_project_tool_bindings_at(
            &proj,
            Some(&store),
            &MutateProjectBindingsInputDto {
                project_root: proj.to_string_lossy().into_owned(),
                base_project_version: None,
                base_binding_version: Some(bind_ver),
                ops: vec![ProjectBindingDeltaOpDto {
                    kind: "restore_previous_skill".into(),
                    step_name: None,
                    tool_kind: Some("skill".into()),
                    target_name: "weekly-audit".into(),
                    role_name: None,
                    enabled: None,
                    version_digest: Some(d1.clone()),
                    expected_prior_present: None,
                    expected_prior_digest: Some(d2.clone()),
                    declared_steps: None,
                }],
            },
        )
        .unwrap();
        assert_eq!(rb.status, "applied");
        let (rb_prompt, rb_outputs) =
            freeze_schedule_pinned_skill(&proj, &wt, "weekly-audit").unwrap().unwrap();
        assert!(rb_prompt.contains(&d1));
        assert_eq!(rb_outputs, vec!["reports/v1.md".to_string()]);

        // 4. 篡改固定快照后，普通会话与定时任务一律拦截，绝不静默回退全局技能
        let pinned_md = pinned_skill_dir(&proj, "weekly-audit").unwrap().join("SKILL.md");
        fs::write(&pinned_md, "tampered").unwrap();
        assert!(project_pinned_skills_context_at(&proj, None).is_err());
        assert!(freeze_schedule_pinned_skill(&proj, &wt, "weekly-audit").is_err());

        // 5. 解绑技能时连同 .mesa-skill-previous-* 备份目录一并清理
        let prev_id = read_binding_file_at(&proj).unwrap().0.skill_pins[0]
            .previous_version
            .as_ref()
            .unwrap()
            .snapshot_id;
        let prev_dir = previous_skill_dir(pinned_md.parent().unwrap().parent().unwrap(), prev_id);
        assert!(prev_dir.is_dir());
        mutate_project_tool_bindings_at(
            &proj,
            Some(&store),
            &MutateProjectBindingsInputDto {
                project_root: proj.to_string_lossy().into_owned(),
                base_project_version: None,
                base_binding_version: None,
                ops: vec![ProjectBindingDeltaOpDto {
                    kind: "unbind_tool".into(),
                    step_name: None,
                    tool_kind: Some("skill".into()),
                    target_name: "weekly-audit".into(),
                    role_name: None,
                    enabled: None,
                    version_digest: None,
                    expected_prior_present: None,
                    expected_prior_digest: None,
                    declared_steps: None,
                }],
            },
        )
        .unwrap();
        assert!(!pinned_md.parent().unwrap().exists());
        assert!(!prev_dir.exists(), "解绑技能应同步清理上一版快照备份目录");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn b11_validate_skill_snapshot_accepts_non_canonical_project_root_and_rejects_escape() {
        let base = std::env::temp_dir().join(format!("mesa-b11-skill-{}", uuid::Uuid::new_v4()));
        let proj = base.join("proj");
        let pin = proj.join(PINNED_SKILLS_REL_DIR).join("audit-skill");
        fs::create_dir_all(&pin).unwrap();
        fs::write(pin.join("SKILL.md"), "---\nname: audit-skill\n---\nbody").unwrap();
        // 使用未规范化的 std::env::temp_dir 根（macOS /var、Windows CI RUNNER~1）核对快照
        assert!(validate_skill_snapshot_location(&proj, &pin).is_ok());
        assert!(skill_snapshot_sha256(&proj, &pin).is_ok());
        // 越出项目根必须被拒绝
        let outside = base.join("outside");
        fs::create_dir_all(&outside).unwrap();
        assert!(validate_skill_snapshot_location(&proj, &outside).is_err());
        let _ = fs::remove_dir_all(&base);
    }
}
