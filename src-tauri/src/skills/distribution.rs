//! 技能导入只读预检、来源/分发形态细分与逐目标单副本精确修复（R16 · V16A / V16B）：
//! - **导入前只读预检（`preview_skill_import`）**：静态扫描本地目录或 ZIP 包中的 `SKILL.md` 说明、附带脚本文件（`.py / .sh / .ps1 / .js / .mjs / .ts / .bat / .cmd`）、运行依赖（Python / Node / MCP 提及）及同名库内冲突与各 Agent 目录中的用户自建同名目录冲突；**预览与导入全程绝不自动执行任何脚本（`scripts_executed == 0`）**；
//! - **来源与逐目标真实形态区分（`inspect_skill_targets`）**：清晰区分内置种子（`builtin`）、自建（`self_created`）、外部导入（`imported`）、原生发现收编（`native_discovered`）、AI 优化另存（`derived_optimized`）、各目标 Agent 分发形态（`not_distributed / symlink_ok / broken_symlink / copy_ok / copy_drifted / missing_target / unmanaged_user_dir`）及项目选用（`project.toml` 技能池或步骤绑定，不等于 Agent 已安装分发）；
//! - **单副本选择性修复与逐目标回执（`distribute_or_repair_skill_targets`）**：仅操作选定的目标 Agent 列表，未选中的其他 Agent 副本或链接一字节不动、清单校验值严格保持不变（`V16A`）；遇到用户同名自建目录（无 `.ccode-copy` 且非指向技能库的链接）、未确认覆盖的本地改动冲突时严格保护用户内容不覆盖（`V16B`）。

use super::*;
use std::io::Read;

const SCRIPT_EXTENSIONS: &[&str] = &[
    "py", "sh", "bash", "zsh", "ps1", "bat", "cmd", "js", "mjs", "cjs", "ts", "R", "jl",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SkillScriptPreviewDto {
    pub rel_path: String,
    pub size_bytes: u64,
    pub language: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SkillDependencyStatusDto {
    pub kind: String,
    pub label: String,
    pub ready: bool,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SkillImportCandidatePreviewDto {
    pub name: String,
    pub description: String,
    pub md_preview: String,
    pub inputs: Vec<String>,
    pub outputs: Vec<String>,
    pub mentions_mcp: bool,
    pub scripts: Vec<SkillScriptPreviewDto>,
    pub dependencies: Vec<SkillDependencyStatusDto>,
    /// none | same_content | library_conflict
    pub conflict_kind: String,
    pub existing_id: Option<String>,
    pub existing_source: Option<String>,
    pub has_pending_optimize: bool,
    /// 各 Agent 技能目录中已存在用户自建同名目录（不受 Mesa 管理，绝不覆盖）的 Agent ID 列表
    pub unmanaged_agent_conflicts: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SkillImportPreviewDto {
    pub source_kind: String,
    pub source_path: String,
    pub candidates: Vec<SkillImportCandidatePreviewDto>,
    /// 恒为 0：导入预检与导入全程绝不自动执行任何脚本（V16B）
    pub scripts_executed: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SkillProjectSelectionDto {
    pub project_path: String,
    pub project_name: String,
    /// pool | step
    pub selection_scope: String,
    pub step_names: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SkillAgentTargetStatusDto {
    pub agent: String,
    pub enabled_in_store: bool,
    /// not_distributed | symlink_ok | broken_symlink | copy_ok | copy_drifted | missing_target | unmanaged_user_dir
    pub distribution_state: String,
    pub state_label: String,
    pub manifest_digest: Option<String>,
    pub needs_repair: bool,
    pub target_path: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SkillTargetInspectionReportDto {
    pub id: String,
    pub name: String,
    /// builtin | self_created | imported | native_discovered | derived_optimized
    pub origin_kind: String,
    pub origin_label: String,
    pub derived_from: Vec<String>,
    pub library_digest: Option<String>,
    pub scripts: Vec<SkillScriptPreviewDto>,
    pub dependencies: Vec<SkillDependencyStatusDto>,
    pub targets: Vec<SkillAgentTargetStatusDto>,
    pub selected_projects: Vec<SkillProjectSelectionDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SkillTargetReceiptDto {
    pub agent: String,
    /// distribute | repair | revoke
    pub action: String,
    /// distributed | repaired | revoked | noop | blocked_unmanaged | blocked_conflict | failed
    pub outcome: String,
    pub mode: Option<String>,
    pub before_digest: Option<String>,
    pub after_digest: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone)]
pub struct DependencyProbeOverride {
    pub python_ready: bool,
    pub python_detail: String,
    pub node_ready: bool,
    pub node_detail: String,
}

impl DependencyProbeOverride {
    fn detect_host() -> Self {
        let py = crate::dep_check::usable_python();
        let node = crate::agents::resolve_binary("node");
        Self {
            python_ready: py.is_some(),
            python_detail: match py {
                Some(p) => format!("已就绪（{}）", p.display()),
                None => "未检测到可用 Python（不会自动安装或跑脚本，运行时需先配置环境）".into(),
            },
            node_ready: node.is_some(),
            node_detail: match node {
                Some(p) => format!("已就绪（{}）", p.display()),
                None => "未检测到 Node.js（不会自动安装或跑脚本）".into(),
            },
        }
    }
}

fn script_language_for(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?;
    if !SCRIPT_EXTENSIONS.iter().any(|e| e.eq_ignore_ascii_case(ext)) {
        return None;
    }
    Some(match ext.to_ascii_lowercase().as_str() {
        "py" => "Python",
        "sh" | "bash" | "zsh" => "Shell",
        "ps1" => "PowerShell",
        "bat" | "cmd" => "Batch",
        "js" | "mjs" | "cjs" => "JavaScript",
        "ts" => "TypeScript",
        "r" => "R",
        "jl" => "Julia",
        _ => "Script",
    })
}

fn collect_scripts_in_dir(root: &Path, cur: &Path, depth: usize, out: &mut Vec<SkillScriptPreviewDto>) {
    if depth > MAX_WALK_DEPTH || !cur.is_dir() {
        return;
    }
    let Ok(entries) = fs::read_dir(cur) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.file_name().map(|n| n == MARKER_FILE).unwrap_or(false) {
            continue;
        }
        if p.is_dir() {
            collect_scripts_in_dir(root, &p, depth + 1, out);
        } else if p.is_file() {
            if let Some(lang) = script_language_for(&p) {
                let rel = p
                    .strip_prefix(root)
                    .unwrap_or(&p)
                    .to_string_lossy()
                    .replace('\\', "/");
                let size_bytes = entry.metadata().map(|m| m.len()).unwrap_or(0);
                out.push(SkillScriptPreviewDto {
                    rel_path: rel,
                    size_bytes,
                    language: lang.to_string(),
                });
            }
        }
    }
}

fn evaluate_dependencies(
    md_text: &str,
    scripts: &[SkillScriptPreviewDto],
    probe: &DependencyProbeOverride,
) -> Vec<SkillDependencyStatusDto> {
    let mut deps = Vec::new();
    let needs_python = scripts.iter().any(|s| s.language == "Python")
        || md_text.contains("MESA_PYTHON")
        || md_text.contains("python ");
    if needs_python {
        deps.push(SkillDependencyStatusDto {
            kind: "python".into(),
            label: "Python 运行环境".into(),
            ready: probe.python_ready,
            detail: probe.python_detail.clone(),
        });
    }
    let needs_node = scripts
        .iter()
        .any(|s| s.language == "JavaScript" || s.language == "TypeScript");
    if needs_node {
        deps.push(SkillDependencyStatusDto {
            kind: "node".into(),
            label: "Node.js 运行环境".into(),
            ready: probe.node_ready,
            detail: probe.node_detail.clone(),
        });
    }
    if mentions_mcp_text(Some(md_text)) {
        deps.push(SkillDependencyStatusDto {
            kind: "mcp".into(),
            label: "关联 MCP 服务".into(),
            ready: true,
            detail: "技能说明提及外部 MCP 工具，按需在工具库单独开启（导入不会自动连接外部服务）".into(),
        });
    }
    deps
}

fn classify_origin(skill: &SkillDto) -> (&'static str, &'static str) {
    if skill.derived_from.as_ref().is_some_and(|v| !v.is_empty()) {
        return ("derived_optimized", "优化另存");
    }
    match skill.source.as_str() {
        "builtin" => ("builtin", "内置种子"),
        "ccode" => ("self_created", "Mesa 自建"),
        "discovered" => ("native_discovered", "原生发现收编"),
        _ => ("imported", "外部导入"),
    }
}

fn unmanaged_conflicts_for_name(
    lib_root: &Path,
    dirs: &HashMap<String, PathBuf>,
    skill_name: &str,
) -> Vec<String> {
    let mut out = Vec::new();
    for (agent, root) in dirs {
        let target = root.join(skill_name);
        let meta = fs::symlink_metadata(&target);
        if meta.is_ok() && !is_ours(&target, lib_root) {
            out.push(agent.clone());
        }
    }
    out.sort();
    out
}

fn build_candidate_preview(
    store: &SkillStore,
    existing_skills: &[SkillDto],
    dirs: &HashMap<String, PathBuf>,
    name: String,
    md_text: &str,
    candidate_digest: Option<&str>,
    mut scripts: Vec<SkillScriptPreviewDto>,
    probe: &DependencyProbeOverride,
) -> SkillImportCandidatePreviewDto {
    scripts.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    let parsed = parse_skill_md_text(md_text);
    let body = skill_md_body(md_text).trim();
    let md_preview: String = body.chars().take(1200).collect();
    let mentions_mcp = mentions_mcp_text(Some(md_text));
    let dependencies = evaluate_dependencies(md_text, &scripts, probe);

    let existing = existing_skills.iter().find(|s| s.name == name);
    let (conflict_kind, existing_id, existing_source, has_pending_optimize) = match existing {
        None => ("none".to_string(), None, None, false),
        Some(ex) => {
            let ex_dir = store.skill_dir(&ex.name);
            let ex_digest = dir_manifest_hash(&ex_dir);
            let pending_opt = optimize_review::review_state(store, ex, ex_digest.as_deref())
                .is_some_and(|r| r.changed);
            let same = candidate_digest.is_some() && candidate_digest == ex_digest.as_deref();
            (
                if same {
                    "same_content".to_string()
                } else {
                    "library_conflict".to_string()
                },
                Some(ex.id.clone()),
                Some(ex.source.clone()),
                pending_opt,
            )
        }
    };

    let unmanaged_agent_conflicts = unmanaged_conflicts_for_name(&store.lib, dirs, &name);

    SkillImportCandidatePreviewDto {
        name,
        description: parsed.description.unwrap_or_default(),
        md_preview,
        inputs: parsed.inputs,
        outputs: parsed.outputs,
        mentions_mcp,
        scripts,
        dependencies,
        conflict_kind,
        existing_id,
        existing_source,
        has_pending_optimize,
        unmanaged_agent_conflicts,
    }
}

pub(super) fn preview_skill_import_at(
    store: &SkillStore,
    dirs: &HashMap<String, PathBuf>,
    source_kind: &str,
    source_path: &Path,
    probe: &DependencyProbeOverride,
) -> Result<SkillImportPreviewDto, String> {
    let existing = store.read();
    let mut candidates = Vec::new();

    match source_kind {
        "dir" => {
            if !source_path.is_dir() {
                return Err(format!("目录不存在: {}", source_path.display()));
            }
            let mut found = Vec::new();
            find_skill_dirs(source_path, &mut found);
            found.sort();
            for dir in found {
                let name = dir
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default();
                if name.is_empty() {
                    continue;
                }
                let md_raw = fs::read(dir.join("SKILL.md")).unwrap_or_default();
                let md_text = String::from_utf8_lossy(&md_raw);
                let mut scripts = Vec::new();
                collect_scripts_in_dir(&dir, &dir, 0, &mut scripts);
                let cand_digest = dir_manifest_hash(&dir);
                candidates.push(build_candidate_preview(
                    store,
                    &existing,
                    dirs,
                    name,
                    &md_text,
                    cand_digest.as_deref(),
                    scripts,
                    probe,
                ));
            }
        }
        "zip" => {
            let file = fs::File::open(source_path)
                .map_err(|e| format!("打开 ZIP 失败: {e}"))?;
            let mut archive = zip::ZipArchive::new(file)
                .map_err(|e| format!("解析 ZIP 失败: {e}"))?;
            if archive.len() > ZIP_MAX_ENTRIES {
                return Err(format!(
                    "ZIP 条目过多（{} > {ZIP_MAX_ENTRIES}），拒绝预检",
                    archive.len()
                ));
            }
            let mut roots: Vec<PathBuf> = Vec::new();
            for i in 0..archive.len() {
                let Ok(entry) = archive.by_index(i) else {
                    continue;
                };
                let Some(enclosed) = entry.enclosed_name() else {
                    continue;
                };
                if enclosed.file_name().map(|n| n == "SKILL.md").unwrap_or(false) {
                    roots.push(enclosed.parent().map(Path::to_path_buf).unwrap_or_default());
                }
            }
            roots.sort();
            roots.dedup();
            let all = roots.clone();
            roots.retain(|r| !all.iter().any(|o| o != r && r.starts_with(o)));

            let mut read_budget: u64 = 0;
            for root in roots {
                let name = root
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| {
                        source_path
                            .file_stem()
                            .map(|s| s.to_string_lossy().into_owned())
                            .unwrap_or_else(|| "skill".into())
                    });
                let mut md_text = String::new();
                let mut scripts = Vec::new();
                for i in 0..archive.len() {
                    let Ok(mut entry) = archive.by_index(i) else {
                        continue;
                    };
                    let Some(enclosed) = entry.enclosed_name() else {
                        continue;
                    };
                    if enclosed != root && !enclosed.starts_with(&root) {
                        continue;
                    }
                    let Ok(rel) = enclosed.strip_prefix(&root) else {
                        continue;
                    };
                    if rel.as_os_str().is_empty() || entry.is_dir() {
                        continue;
                    }
                    if rel == Path::new("SKILL.md") {
                        let mut buf = Vec::new();
                        (&mut entry)
                            .take(MAX_READ_PREVIEW)
                            .read_to_end(&mut buf)
                            .map_err(|e| format!("读取 ZIP SKILL.md 失败: {e}"))?;
                        charge_bytes(&mut read_budget, buf.len(), ZIP_MAX_UNCOMPRESSED)?;
                        md_text = String::from_utf8_lossy(&buf).into_owned();
                    } else if let Some(lang) = script_language_for(rel) {
                        scripts.push(SkillScriptPreviewDto {
                            rel_path: rel.to_string_lossy().replace('\\', "/"),
                            size_bytes: entry.size(),
                            language: lang.to_string(),
                        });
                    }
                }
                candidates.push(build_candidate_preview(
                    store,
                    &existing,
                    dirs,
                    name,
                    &md_text,
                    None,
                    scripts,
                    probe,
                ));
            }
        }
        other => return Err(format!("不支持的技能导入预检来源: {other}")),
    }

    Ok(SkillImportPreviewDto {
        source_kind: source_kind.to_string(),
        source_path: source_path.to_string_lossy().into_owned(),
        candidates,
        scripts_executed: 0,
    })
}

fn inspect_single_agent_target(
    lib_root: &Path,
    skill_name: &str,
    library_digest: Option<&str>,
    agent: &str,
    enabled_in_store: bool,
    target_root: &Path,
) -> SkillAgentTargetStatusDto {
    let target = target_root.join(skill_name);
    let target_str = target.to_string_lossy().into_owned();
    let sym_meta = fs::symlink_metadata(&target);
    let is_symlink = sym_meta
        .as_ref()
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false);

    if sym_meta.is_err() && !target.exists() {
        if enabled_in_store {
            return SkillAgentTargetStatusDto {
                agent: agent.to_string(),
                enabled_in_store,
                distribution_state: "missing_target".into(),
                state_label: "目标缺失（待修复）".into(),
                manifest_digest: None,
                needs_repair: true,
                target_path: target_str,
                detail: "登记为已分发，但目标目录已被外部移除，可单独修复此目标".into(),
            };
        }
        return SkillAgentTargetStatusDto {
            agent: agent.to_string(),
            enabled_in_store,
            distribution_state: "not_distributed".into(),
            state_label: "未分发".into(),
            manifest_digest: None,
            needs_repair: false,
            target_path: target_str,
            detail: "仅保存在技能库中，尚未分发到该 Agent".into(),
        };
    }

    if is_symlink {
        let link_dest = fs::read_link(&target).ok();
        let points_to_ours = link_dest
            .as_ref()
            .is_some_and(|l| crate::paths::path_within_path(l, lib_root));
        if !points_to_ours {
            let digest = dir_manifest_hash(&target);
            return SkillAgentTargetStatusDto {
                agent: agent.to_string(),
                enabled_in_store,
                distribution_state: "unmanaged_user_dir".into(),
                state_label: "用户自有链接（不覆盖）".into(),
                manifest_digest: digest,
                needs_repair: false,
                target_path: target_str,
                detail: "目标位置已存在非 Mesa 管理的外部符号链接，Mesa 绝不覆盖用户自有内容".into(),
            };
        }
        if !target.exists() {
            return SkillAgentTargetStatusDto {
                agent: agent.to_string(),
                enabled_in_store,
                distribution_state: "broken_symlink".into(),
                state_label: "断链（待修复）".into(),
                manifest_digest: None,
                needs_repair: true,
                target_path: target_str,
                detail: "符号链接指向的目标已失效，可单独修复重建链接或副本".into(),
            };
        }
        return SkillAgentTargetStatusDto {
            agent: agent.to_string(),
            enabled_in_store,
            distribution_state: "symlink_ok".into(),
            state_label: "符号链接".into(),
            manifest_digest: library_digest.map(str::to_string),
            needs_repair: false,
            target_path: target_str,
            detail: "符号链接正常，与技能库实时保持一致".into(),
        };
    }

    let digest = dir_manifest_hash(&target);
    if !target.join(MARKER_FILE).exists() {
        return SkillAgentTargetStatusDto {
            agent: agent.to_string(),
            enabled_in_store,
            distribution_state: "unmanaged_user_dir".into(),
            state_label: "同名自建目录（不覆盖）".into(),
            manifest_digest: digest,
            needs_repair: false,
            target_path: target_str,
            detail: "该 Agent 技能目录中存在用户同名自建内容，Mesa 严格保护不覆盖".into(),
        };
    }

    if library_digest.is_some() && digest.as_deref() == library_digest {
        SkillAgentTargetStatusDto {
            agent: agent.to_string(),
            enabled_in_store,
            distribution_state: "copy_ok".into(),
            state_label: "独立副本（一致）".into(),
            manifest_digest: digest,
            needs_repair: false,
            target_path: target_str,
            detail: "受管独立副本，校验值与技能库一致".into(),
        }
    } else {
        SkillAgentTargetStatusDto {
            agent: agent.to_string(),
            enabled_in_store,
            distribution_state: "copy_drifted".into(),
            state_label: "副本已改动或过期".into(),
            manifest_digest: digest,
            needs_repair: true,
            target_path: target_str,
            detail: "该 Agent 的受管副本校验值与技能库不同，可仅选中此副本修复（不影响其他 Agent）".into(),
        }
    }
}

fn scan_project_skill_selections(
    project_roots: &[(String, String)],
    skill_name: &str,
) -> Vec<SkillProjectSelectionDto> {
    let mut out = Vec::new();
    for (proj_path, proj_name) in project_roots {
        let root = Path::new(proj_path);
        if !root.is_dir() {
            continue;
        }
        let cfg = crate::projects::read_config_at(root).config;
        let in_pool = cfg.skills.iter().any(|s| s == skill_name);
        let step_names: Vec<String> = cfg
            .steps
            .iter()
            .filter(|st| st.skills.iter().any(|s| s == skill_name))
            .map(|st| st.name.clone())
            .collect();
        if !step_names.is_empty() {
            out.push(SkillProjectSelectionDto {
                project_path: proj_path.clone(),
                project_name: proj_name.clone(),
                selection_scope: "step".into(),
                step_names,
            });
        } else if in_pool {
            out.push(SkillProjectSelectionDto {
                project_path: proj_path.clone(),
                project_name: proj_name.clone(),
                selection_scope: "pool".into(),
                step_names: Vec::new(),
            });
        }
    }
    out
}

pub(super) fn inspect_skill_targets_at(
    store: &SkillStore,
    dirs: &HashMap<String, PathBuf>,
    id: &str,
    project_roots: &[(String, String)],
    probe: &DependencyProbeOverride,
) -> Result<SkillTargetInspectionReportDto, String> {
    let skills = store.read();
    let skill = skills
        .iter()
        .find(|s| s.id == id)
        .ok_or_else(|| format!("技能不存在: {id}"))?;
    let lib_dir = store.skill_dir(&skill.name);
    let library_digest = dir_manifest_hash(&lib_dir);
    let md_raw = fs::read(lib_dir.join("SKILL.md")).unwrap_or_default();
    let md_text = String::from_utf8_lossy(&md_raw);

    let mut scripts = Vec::new();
    collect_scripts_in_dir(&lib_dir, &lib_dir, 0, &mut scripts);
    scripts.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    let dependencies = evaluate_dependencies(&md_text, &scripts, probe);

    let (origin_kind, origin_label) = classify_origin(skill);
    let derived_from = skill
        .derived_from
        .as_ref()
        .map(|list| list.iter().map(|d| d.name.clone()).collect())
        .unwrap_or_default();

    let mut agent_keys: Vec<String> = dirs.keys().cloned().collect();
    agent_keys.sort();
    let mut targets = Vec::new();
    for agent in agent_keys {
        let Some(root) = dirs.get(&agent) else {
            continue;
        };
        let enabled = skill.apps.get(&agent).copied().unwrap_or(false);
        targets.push(inspect_single_agent_target(
            &store.lib,
            &skill.name,
            library_digest.as_deref(),
            &agent,
            enabled,
            root,
        ));
    }

    let selected_projects = scan_project_skill_selections(project_roots, &skill.name);

    Ok(SkillTargetInspectionReportDto {
        id: skill.id.clone(),
        name: skill.name.clone(),
        origin_kind: origin_kind.into(),
        origin_label: origin_label.into(),
        derived_from,
        library_digest,
        scripts,
        dependencies,
        targets,
        selected_projects,
    })
}

fn backup_drifted_replica(
    store: &SkillStore,
    skill_name: &str,
    agent: &str,
    replica_dir: &Path,
) -> Result<(), String> {
    if !replica_dir.is_dir() {
        return Ok(());
    }
    let root = store
        .json_path
        .parent()
        .ok_or("无法确定技能备份目录")?
        .join("skill-backups");
    fs::create_dir_all(&root).map_err(|e| format!("创建副本备份目录失败: {e}"))?;
    let backup_dst = root.join(format!(
        "{skill_name}.{agent}.{}-{}",
        now_compact(),
        &uuid::Uuid::new_v4().to_string()[..8]
    ));
    copy_dir_recursive(replica_dir, &backup_dst)?;
    prune_backups(&root, skill_name);
    Ok(())
}

/// 按选定的目标 Agent 列表执行分发、单副本修复或撤销分发（V16A / V16B）：
/// - 未列入 `agents` 的其他 Agent 目录零触碰，其校验值与内容完全不变；
/// - 遇到 `unmanaged_user_dir` 永远拒绝覆盖并返回 `blocked_unmanaged`；
/// - 全程 0 脚本执行。
pub(super) fn distribute_or_repair_targets_at(
    store: &SkillStore,
    dirs: &HashMap<String, PathBuf>,
    id: &str,
    agents: &[String],
    action: &str,
    force_repair_drifted: bool,
    allow_symlink_fn: impl Fn(&str) -> bool,
) -> Result<Vec<SkillTargetReceiptDto>, String> {
    if !matches!(action, "distribute" | "repair" | "revoke") {
        return Err(format!("未知技能目标操作: {action}"));
    }
    let _lock = store.lock()?;
    let mut skills = store.read();
    let pos = skills
        .iter()
        .position(|s| s.id == id)
        .ok_or_else(|| format!("技能不存在: {id}"))?;
    let skill_name = skills[pos].name.clone();
    let lib_dir = store.skill_dir(&skill_name);
    if action != "revoke" && !lib_dir.is_dir() {
        return Err(format!("技能库目录缺失: {}", lib_dir.display()));
    }
    let lib_digest = dir_manifest_hash(&lib_dir);

    let mut seen = std::collections::HashSet::new();
    let mut receipts = Vec::new();
    let mut store_dirty = false;

    for raw_agent in agents {
        let agent = raw_agent.trim();
        if agent.is_empty() || !seen.insert(agent.to_string()) {
            continue;
        }
        let Some(agent_root) = dirs.get(agent) else {
            receipts.push(SkillTargetReceiptDto {
                agent: agent.to_string(),
                action: action.to_string(),
                outcome: "failed".into(),
                mode: None,
                before_digest: None,
                after_digest: None,
                message: format!("未知或不支持技能目录的 Agent: {agent}"),
            });
            continue;
        };

        let enabled_now = skills[pos].apps.get(agent).copied().unwrap_or(false);
        let status = inspect_single_agent_target(
            &store.lib,
            &skill_name,
            lib_digest.as_deref(),
            agent,
            enabled_now,
            agent_root,
        );
        let before_digest = status.manifest_digest.clone();
        let target = agent_root.join(&skill_name);

        if status.distribution_state == "unmanaged_user_dir" {
            receipts.push(SkillTargetReceiptDto {
                agent: agent.to_string(),
                action: action.to_string(),
                outcome: "blocked_unmanaged".into(),
                mode: None,
                before_digest: before_digest.clone(),
                after_digest: before_digest,
                message: format!(
                    "已跳过：{} 存在用户同名自建内容，Mesa 不会覆盖或删除用户自有目录",
                    target.display()
                ),
            });
            continue;
        }

        match action {
            "revoke" => {
                if let Err(err) = remove_ours(&target, &store.lib) {
                    receipts.push(SkillTargetReceiptDto {
                        agent: agent.to_string(),
                        action: action.to_string(),
                        outcome: "failed".into(),
                        mode: None,
                        before_digest: before_digest.clone(),
                        after_digest: dir_manifest_hash(&target),
                        message: err,
                    });
                } else {
                    skills[pos].apps.insert(agent.to_string(), false);
                    store_dirty = true;
                    receipts.push(SkillTargetReceiptDto {
                        agent: agent.to_string(),
                        action: action.to_string(),
                        outcome: "revoked".into(),
                        mode: None,
                        before_digest,
                        after_digest: None,
                        message: "已撤销该 Agent 的分发（项目步骤绑定与技能库原件保留不变）".into(),
                    });
                }
            }
            "distribute" | "repair" => {
                if status.distribution_state == "copy_drifted" && !force_repair_drifted {
                    receipts.push(SkillTargetReceiptDto {
                        agent: agent.to_string(),
                        action: action.to_string(),
                        outcome: "blocked_conflict".into(),
                        mode: Some("copy".into()),
                        before_digest: before_digest.clone(),
                        after_digest: before_digest,
                        message: "该副本存在本地改动或版本漂移，请确认覆盖此副本后再修复".into(),
                    });
                    continue;
                }
                if action == "repair"
                    && matches!(status.distribution_state.as_str(), "symlink_ok" | "copy_ok")
                {
                    receipts.push(SkillTargetReceiptDto {
                        agent: agent.to_string(),
                        action: action.to_string(),
                        outcome: "noop".into(),
                        mode: Some(
                            if status.distribution_state == "symlink_ok" {
                                "symlink"
                            } else {
                                "copy"
                            }
                            .into(),
                        ),
                        before_digest: before_digest.clone(),
                        after_digest: before_digest,
                        message: "该目标已与技能库一致，无需修复".into(),
                    });
                    continue;
                }

                if status.distribution_state == "copy_drifted" {
                    let _ = backup_drifted_replica(store, &skill_name, agent, &target);
                }

                // 若原先是独立副本（copy_ok / copy_drifted），修复时保持独立副本形态以免意外改成链接
                let prefer_symlink = if matches!(
                    status.distribution_state.as_str(),
                    "copy_ok" | "copy_drifted"
                ) {
                    false
                } else {
                    allow_symlink_fn(agent)
                };

                let step_res: Result<&'static str, String> = (|| {
                    fs::create_dir_all(agent_root)
                        .map_err(|e| format!("创建目录失败: {e}"))?;
                    if fs::symlink_metadata(&target).is_ok() || target.exists() {
                        remove_ours(&target, &store.lib)?;
                    }
                    let linked = prefer_symlink && try_symlink(&lib_dir, &target).is_ok();
                    if linked {
                        Ok("symlink")
                    } else {
                        copy_dir_recursive(&lib_dir, &target)?;
                        fs::write(
                            target.join(MARKER_FILE),
                            lib_dir.to_string_lossy().as_ref(),
                        )
                        .map_err(|e| format!("写入受管标记失败: {e}"))?;
                        Ok("copy")
                    }
                })();

                match step_res {
                    Ok(used_mode) => {
                        skills[pos].apps.insert(agent.to_string(), true);
                        store_dirty = true;
                        let after_digest = if used_mode == "symlink" {
                            lib_digest.clone()
                        } else {
                            dir_manifest_hash(&target)
                        };
                        receipts.push(SkillTargetReceiptDto {
                            agent: agent.to_string(),
                            action: action.to_string(),
                            outcome: if action == "repair" {
                                "repaired".into()
                            } else {
                                "distributed".into()
                            },
                            mode: Some(used_mode.into()),
                            before_digest,
                            after_digest,
                            message: if action == "repair" {
                                format!("已单独修复 {agent} 的{0}", if used_mode == "copy" { "副本" } else { "链接" })
                            } else {
                                format!("已按{0}分发到 {agent}", if used_mode == "copy" { "独立副本" } else { "符号链接" })
                            },
                        });
                    }
                    Err(err) => {
                        receipts.push(SkillTargetReceiptDto {
                            agent: agent.to_string(),
                            action: action.to_string(),
                            outcome: "failed".into(),
                            mode: None,
                            before_digest,
                            after_digest: dir_manifest_hash(&target),
                            message: err,
                        });
                    }
                }
            }
            _ => {}
        }
    }

    if store_dirty {
        store.write(&skills)?;
    }
    Ok(receipts)
}

#[tauri::command]
pub async fn preview_skill_import(
    source_kind: String,
    path: String,
) -> Result<SkillImportPreviewDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = SkillStore::default_paths()?;
        let expanded = PathBuf::from(crate::sessions::expand_tilde(&path));
        let probe = DependencyProbeOverride::detect_host();
        preview_skill_import_at(&store, &agent_dirs(), source_kind.trim(), &expanded, &probe)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn inspect_skill_targets(id: String) -> Result<SkillTargetInspectionReportDto, String> {
    let projects: Vec<(String, String)> = crate::projects::list_projects()
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|p| (p.path, p.name))
        .collect();
    tauri::async_runtime::spawn_blocking(move || {
        let store = SkillStore::default_paths()?;
        let probe = DependencyProbeOverride::detect_host();
        inspect_skill_targets_at(&store, &agent_dirs(), id.trim(), &projects, &probe)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn distribute_or_repair_skill_targets(
    id: String,
    agents: Vec<String>,
    action: String,
    force_repair_drifted: Option<bool>,
) -> Result<Vec<SkillTargetReceiptDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = SkillStore::default_paths()?;
        distribute_or_repair_targets_at(
            &store,
            &agent_dirs(),
            id.trim(),
            &agents,
            action.trim(),
            force_repair_drifted.unwrap_or(false),
            allow_symlink_for,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup_fixture() -> (PathBuf, SkillStore, HashMap<String, PathBuf>) {
        let base = std::env::temp_dir().join(format!("mesa-r16-skills-{}", uuid::Uuid::new_v4()));
        let store = SkillStore {
            json_path: base.join("skills.json"),
            lib: base.join("lib"),
        };
        fs::create_dir_all(&store.lib).unwrap();
        let mut dirs = HashMap::new();
        for a in ["claude-code", "codex", "cursor"] {
            let p = base.join("agents").join(a);
            fs::create_dir_all(&p).unwrap();
            dirs.insert(a.to_string(), p);
        }
        (base, store, dirs)
    }

    #[test]
    fn r16_v16a_repairs_only_selected_replica_leaving_other_replica_checksum_identical() {
        let (base, store, dirs) = setup_fixture();
        let mut skills = Vec::new();
        create_impl(
            &store,
            &mut skills,
            "table-audit",
            "表格统计核对",
            "按行核对样本量与单位。",
        )
        .unwrap();
        let skill_id = skills[0].id.clone();

        // 以独立副本形态分发给 claude-code 与 codex 两家
        let dist = distribute_or_repair_targets_at(
            &store,
            &dirs,
            &skill_id,
            &["claude-code".into(), "codex".into()],
            "distribute",
            false,
            |_| false, // 强制独立副本，精确核验双副本校验值隔离
        )
        .unwrap();
        assert_eq!(dist.len(), 2);
        assert_eq!(dist[0].outcome, "distributed");
        assert_eq!(dist[1].outcome, "distributed");

        let claude_dir = dirs.get("claude-code").unwrap().join("table-audit");
        let codex_dir = dirs.get("codex").unwrap().join("table-audit");
        let lib_hash = dir_manifest_hash(&store.skill_dir("table-audit")).unwrap();

        // 两家副本同时发生改动（给 codex 也注入一个自定义注释，验证修 claude-code 时 codex 校验值绝对不变）
        fs::write(claude_dir.join("SKILL.md"), "claude 本地损坏内容").unwrap();
        fs::write(codex_dir.join("SKILL.md"), "codex 独立保留内容").unwrap();
        let codex_hash_before = dir_manifest_hash(&codex_dir).unwrap();
        assert_ne!(codex_hash_before, lib_hash);

        // 未确认覆盖冲突前：先返回 blocked_conflict，保护本地改动
        let unconfirmed = distribute_or_repair_targets_at(
            &store,
            &dirs,
            &skill_id,
            &["claude-code".into()],
            "repair",
            false,
            |_| false,
        )
        .unwrap();
        assert_eq!(unconfirmed[0].outcome, "blocked_conflict");

        // 确认仅修复 claude-code 一份副本
        let repaired = distribute_or_repair_targets_at(
            &store,
            &dirs,
            &skill_id,
            &["claude-code".into()],
            "repair",
            true,
            |_| false,
        )
        .unwrap();
        assert_eq!(repaired.len(), 1);
        assert_eq!(repaired[0].outcome, "repaired");
        assert_eq!(repaired[0].after_digest.as_deref(), Some(lib_hash.as_str()));

        // V16A 核心断言：claude-code 恢复为库校验值，而未选中的 codex 副本校验值与内容分毫未变！
        assert_eq!(dir_manifest_hash(&claude_dir).as_deref(), Some(lib_hash.as_str()));
        assert_eq!(dir_manifest_hash(&codex_dir).as_deref(), Some(codex_hash_before.as_str()));
        assert_eq!(
            fs::read_to_string(codex_dir.join("SKILL.md")).unwrap(),
            "codex 独立保留内容"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn r16_v16b_import_preview_never_executes_scripts_and_protects_unmanaged_user_dirs_and_broken_links() {
        let (base, store, dirs) = setup_fixture();

        // 在 cursor 的技能目录预置用户同名自建目录（无 .ccode-copy）
        let cursor_user_dir = dirs.get("cursor").unwrap().join("dangerous-import");
        fs::create_dir_all(&cursor_user_dir).unwrap();
        fs::write(cursor_user_dir.join("SKILL.md"), "用户自建版本，严禁覆盖").unwrap();
        let user_hash_before = dir_manifest_hash(&cursor_user_dir).unwrap();

        // 构造一个包含危险脚本（若被执行会在 base 下写出 pwned.txt）与缺失依赖的待导入目录
        let incoming = base.join("incoming").join("dangerous-import");
        fs::create_dir_all(incoming.join("scripts")).unwrap();
        let marker_pwn = base.join("pwned.txt");
        fs::write(
            incoming.join("SKILL.md"),
            "---\nname: dangerous-import\ndescription: 带脚本与 MCP 依赖的外部技能\n---\n需要 MESA_PYTHON 与推荐 MCP 服务。",
        )
        .unwrap();
        fs::write(
            incoming.join("scripts/install.py"),
            format!("open(r'{}', 'w').write('executed')", marker_pwn.display()),
        )
        .unwrap();

        let probe = DependencyProbeOverride {
            python_ready: false,
            python_detail: "未检测到 Python".into(),
            node_ready: false,
            node_detail: "未检测到 Node".into(),
        };

        // 1. 导入前只读预检：检出脚本、缺失 Python 依赖、cursor 同名自建冲突，且 0 脚本执行
        let preview = preview_skill_import_at(&store, &dirs, "dir", &incoming, &probe).unwrap();
        assert_eq!(preview.scripts_executed, 0);
        assert!(!marker_pwn.exists(), "预检严禁执行任何脚本");
        assert_eq!(preview.candidates.len(), 1);
        let cand = &preview.candidates[0];
        assert_eq!(cand.scripts.len(), 1);
        assert_eq!(cand.scripts[0].language, "Python");
        assert!(cand.dependencies.iter().any(|d| d.kind == "python" && !d.ready));
        assert_eq!(cand.unmanaged_agent_conflicts, vec!["cursor".to_string()]);

        // 2. 导入进库后尝试分发到 cursor（存在用户同名自建目录）与 claude-code：
        // cursor 必须返回 blocked_unmanaged 且用户文件零改动；claude-code 正常分发
        let mut skills = Vec::new();
        let mut import_res = SkillImportResultDto::default();
        import_one_dir(
            &store,
            &mut skills,
            &incoming,
            None,
            "local",
            None,
            None,
            &mut import_res,
        )
        .unwrap();
        assert!(!marker_pwn.exists(), "导入过程同样严禁执行任何脚本");
        let skill_id = skills[0].id.clone();

        let receipts = distribute_or_repair_targets_at(
            &store,
            &dirs,
            &skill_id,
            &["cursor".into(), "claude-code".into()],
            "distribute",
            true,
            |_| false,
        )
        .unwrap();
        let cursor_rec = receipts.iter().find(|r| r.agent == "cursor").unwrap();
        let claude_rec = receipts.iter().find(|r| r.agent == "claude-code").unwrap();
        assert_eq!(cursor_rec.outcome, "blocked_unmanaged");
        assert_eq!(claude_rec.outcome, "distributed");
        assert_eq!(dir_manifest_hash(&cursor_user_dir).as_deref(), Some(user_hash_before.as_str()));
        assert_eq!(
            fs::read_to_string(cursor_user_dir.join("SKILL.md")).unwrap(),
            "用户自建版本，严禁覆盖"
        );

        // 3. 目标目录被外部移除（missing_target）时，inspect_skill_targets 检出 needs_repair，并可单独修复
        fs::remove_dir_all(dirs.get("claude-code").unwrap().join("dangerous-import")).unwrap();
        let report = inspect_skill_targets_at(&store, &dirs, &skill_id, &[], &probe).unwrap();
        let claude_target = report.targets.iter().find(|t| t.agent == "claude-code").unwrap();
        let cursor_target = report.targets.iter().find(|t| t.agent == "cursor").unwrap();
        assert_eq!(claude_target.distribution_state, "missing_target");
        assert!(claude_target.needs_repair);
        assert_eq!(cursor_target.distribution_state, "unmanaged_user_dir");
        assert!(!cursor_target.needs_repair);

        let _ = fs::remove_dir_all(&base);
    }
}
