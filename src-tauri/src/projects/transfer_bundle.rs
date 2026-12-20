//! 项目跨机移交包导出预览、打包与新目录「先试读」恢复（R09 / V09A / V09B）。
//!
//! - **导出前预览与打包（`preview_project_transfer_export` / `export_project_transfer_bundle`）**：
//!   默认只带已选正式成果与资料来源清单；原始资料、研究记忆、对话摘录分别勾选授权；外部引用资料只留来源清单不打包原件；
//!   生成 `mesa-project-transfer.json`（含相对路径、SHA-256 校验值、外部来源、排除对象、工具依赖、不可续聊项与暂停计划，出站脱敏）。
//! - **导入前只读试读与恢复（`inspect_project_transfer_import` / `apply_project_transfer_import`）**：
//!   试读阶段零写盘，逐项校验 SHA-256、单独标出不可续聊会话项、检测缺失外链与本机凭据；
//!   恢复到新目录时铸造独立新项目身份、保留来源清单、**随包定时计划一律保持暂停不自动重启**、**缺凭据不自动安装工具或调用模型**。

use super::exit_transfer::{
    collect_external_resources, scan_project_tree_summary, sha256_bytes,
    SKIP_SCAN_DIRS,
};
use super::lifecycle::register_with_policy_at;
use super::{
    canonical_key, config_path, db, list_projects_in, normalize_work_mode, project_config_lock,
    project_id_at, read_config_at, with_project_toml_header, ProjectDto,
};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

pub(super) const TRANSFER_MANIFEST_NAME: &str = "mesa-project-transfer.json";
const TRANSFER_MANIFEST_VERSION: u32 = 1;
const TRANSFER_MAX_MANIFEST_BYTES: u64 = 4 * 1024 * 1024;
const TRANSFER_MAX_SINGLE_FILE: u64 = 128 * 1024 * 1024;
const TRANSFER_MAX_TOTAL_BYTES: u64 = 1024 * 1024 * 1024;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectTransferExportOptionsDto {
    /// 默认 true：正式成果、档案配置与资料来源清单
    pub include_deliverables: bool,
    /// 原始资料（如本地 `papers/` PDF 与原始数据集）单独授权
    pub include_raw_materials: bool,
    /// 已确认的研究记忆（`.ccode/memory.md` 等）单独授权
    pub include_research_memory: bool,
    /// 项目对话只读脱敏摘录单独授权
    pub include_chat_excerpts: bool,
    /// 由作者另外点选的项目内文件。
    pub selected_files: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TransferManifestFileDto {
    pub rel_path: String,
    pub category: String,
    pub size_bytes: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TransferExternalRefDto {
    pub path: String,
    pub title: String,
    pub source_kind: String,
    pub portable_note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TransferNonPortableItemDto {
    pub kind: String,
    pub label: String,
    pub agent: Option<String>,
    pub resumable: bool,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectTransferManifest {
    pub version: u32,
    pub exported_at: String,
    pub app_version: String,
    pub source_project_name: String,
    pub source_project_id: String,
    pub work_mode: String,
    pub required_agents: Vec<String>,
    pub files: Vec<TransferManifestFileDto>,
    pub external_references: Vec<TransferExternalRefDto>,
    pub excluded_objects: Vec<String>,
    pub tool_dependencies: Vec<String>,
    pub non_portable_items: Vec<TransferNonPortableItemDto>,
    pub paused_schedules: Vec<crate::scheduler::Schedule>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectTransferExportPreviewDto {
    pub plan_digest: String,
    pub project_name: String,
    pub work_mode: String,
    pub total_files: usize,
    pub total_bytes: u64,
    pub included_files: Vec<TransferManifestFileDto>,
    pub external_references: Vec<TransferExternalRefDto>,
    pub excluded_objects: Vec<String>,
    pub tool_dependencies: Vec<String>,
    pub non_portable_items: Vec<TransferNonPortableItemDto>,
    pub paused_schedule_names: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectTransferExportReceiptDto {
    pub zip_path: String,
    pub exported_files: usize,
    pub exported_bytes: u64,
    pub external_reference_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferExternalRefCheckDto {
    pub path: String,
    pub title: String,
    pub source_kind: String,
    pub exists_on_host: bool,
    pub note: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectTransferImportPreviewDto {
    pub bundle_digest: String,
    pub source_project_name: String,
    pub work_mode: String,
    pub exported_at: String,
    pub app_version: String,
    pub total_files: usize,
    pub total_bytes: u64,
    pub integrity_ok: bool,
    pub can_import: bool,
    pub checksum_mismatches: Vec<String>,
    pub external_references: Vec<TransferExternalRefCheckDto>,
    pub missing_external_count: usize,
    pub excluded_objects: Vec<String>,
    pub tool_dependencies: Vec<String>,
    pub non_resumable_sessions: Vec<TransferNonPortableItemDto>,
    pub paused_schedule_names: Vec<String>,
    pub missing_credentials: Vec<String>,
    pub safety_note: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectTransferImportReceiptDto {
    pub project: ProjectDto,
    pub restored_files: usize,
    pub restored_external_sources: usize,
    pub non_resumable_count: usize,
    pub paused_schedules_imported: Vec<String>,
    pub missing_credentials: Vec<String>,
}

fn transfer_private_component(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    SKIP_SCAN_DIRS.contains(&name.as_str())
        || matches!(name.as_str(), ".ssh" | ".aws" | ".gnupg" | ".npmrc" | ".netrc"
            | ".git-credentials" | ".pypirc" | ".env" | "keys.json" | "credentials" | "secrets")
        || name.starts_with(".env.")
        || name.starts_with("credentials.")
        || name.starts_with("secrets.")
        || [".pem", ".key", ".pfx", ".p12"].iter().any(|suffix| name.ends_with(suffix))
}

fn classify_transfer_file(
    rel: &str,
    opts: &ProjectTransferExportOptionsDto,
    adopted: &HashSet<String>,
    selected: &HashSet<String>,
) -> Option<&'static str> {
    let lower = rel.to_ascii_lowercase();
    let mut parts = lower.split('/');
    let first = parts.next()?;
    if first == ".ccode" {
        let second = parts.next()?;
        return match (second, parts.next()) {
            ("memory.md" | "rules.md", None) | ("memory", Some(_)) if is_transfer_text(&lower) => {
                opts.include_research_memory.then_some("research_memory")
            }
            ("assistant-history" | "consults", Some(_)) if is_transfer_text(&lower) => {
                opts.include_chat_excerpts.then_some("chat_excerpt")
            }
            _ => None,
        };
    }
    if selected.contains(rel) {
        return Some("selected_file");
    }
    let is_raw_material = (first == "papers"
        && (lower.ends_with(".pdf") || lower.ends_with(".caj")))
        || matches!(first, "data" | "raw" | "datasets" | "raw_data")
        || lower.ends_with(".parquet")
        || lower.ends_with(".sqlite")
        || lower.ends_with(".db");
    if is_raw_material {
        opts.include_raw_materials.then_some("raw_material")
    } else {
        (opts.include_deliverables && adopted.contains(rel)).then_some("deliverable")
    }
}

fn collect_required_agents(conn: &Connection, root: &Path) -> Vec<String> {
    let key = canonical_key(root);
    let mut agents = Vec::new();
    if let Ok(list) = list_projects_in(conn) {
        if let Some(p) = list.into_iter().find(|p| crate::paths::same_path(&p.path, &key)) {
            if let Some(a) = p.default_agent {
                if !a.trim().is_empty() {
                    agents.push(a);
                }
            }
            for k in p.default_profiles.keys() {
                if !agents.contains(k) {
                    agents.push(k.clone());
                }
            }
        }
    }
    agents.sort();
    agents.dedup();
    agents
}

fn collect_non_portable_session_items(
    root: &Path,
    opts: &ProjectTransferExportOptionsDto,
    extra_sessions: &[TransferNonPortableItemDto],
) -> Vec<TransferNonPortableItemDto> {
    let mut items = extra_sessions.to_vec();
    if !cfg!(test) {
        let key = canonical_key(root);
        for s in crate::sessions::list_sessions_sync() {
            let s_proj = s.project_path.as_str();
            if !s_proj.is_empty() && crate::paths::path_within(s_proj, &key) {
                let title = s
                    .custom_title
                    .or(s.title)
                    .unwrap_or_else(|| s.session_id.clone());
                let reason = if s.agent == "cursor" {
                    "Cursor 原生续聊 SQLite（store.db）绑定本机路径哈希，新电脑仅保留只读记录、不可直接原生续聊"
                        .to_string()
                } else if opts.include_chat_excerpts {
                    "移交包仅携带项目脱敏只读摘录（不覆写目标机 CLI 私密会话目录），新电脑不可直接原生续聊，但可参考摘录新开主对话"
                        .to_string()
                } else {
                    "未勾选对话摘录，原 CLI 会话留在本机不会随包迁移".to_string()
                };
                items.push(TransferNonPortableItemDto {
                    kind: "cli_session".into(),
                    label: title,
                    agent: Some(s.agent),
                    resumable: false,
                    reason,
                });
            }
        }
    }
    if root.join(".ccode").join("assistant-history").exists() {
        items.push(TransferNonPortableItemDto {
            kind: "assistant_log".into(),
            label: "项目助手历史记录".into(),
            agent: None,
            resumable: false,
            reason: if opts.include_chat_excerpts {
                "作为只读历史归档随包恢复，不可直接续聊".into()
            } else {
                "未勾选对话摘录，已排除出本次移交包".into()
            },
        });
    }
    items
}

enum TransferSource {
    File(PathBuf),
    Config(Vec<u8>),
}

fn is_transfer_text(rel: &str) -> bool {
    [".md", ".toml", ".json", ".jsonl", ".txt"]
        .iter()
        .any(|suffix| rel.ends_with(suffix))
}

fn read_transfer_contents(root: &Path, path: &Path, category: &str) -> Result<Vec<u8>, String> {
    let canonical = crate::paths::canonicalize_plain(path)
        .map_err(|e| format!("无法核对待导出文件 {}：{e}", path.display()))?;
    if !canonical.is_file() || !crate::paths::path_within_path(&canonical, root)
        || !crate::paths::same_path(&canonical.to_string_lossy(), &path.to_string_lossy())
    {
        return Err(format!("待导出文件 {} 的位置发生变化，请重新预览", path.display()));
    }
    let mut bytes = Vec::new();
    fs::File::open(&canonical)
        .and_then(|file| file.take(TRANSFER_MAX_SINGLE_FILE + 1).read_to_end(&mut bytes))
        .map_err(|e| format!("读取待导出文件 {} 失败：{e}", path.display()))?;
    if bytes.len() as u64 > TRANSFER_MAX_SINGLE_FILE {
        return Err(format!("文件 {} 超过单文件移交包上限（128 MiB）", path.display()));
    }
    if matches!(category, "research_memory" | "chat_excerpt") {
        let text = std::str::from_utf8(&bytes)
            .map_err(|_| format!("待脱敏文件 {} 无法按 UTF-8 读取", path.display()))?;
        return Ok(crate::sessions::redact_sensitive_text(text).into_bytes());
    }
    Ok(bytes)
}

fn build_export_manifest_plan(
    conn: &Connection,
    sched_store: Option<&Path>,
    root: &Path,
    opts: &ProjectTransferExportOptionsDto,
    extra_non_portable: &[TransferNonPortableItemDto],
    now: &str,
) -> Result<(ProjectTransferManifest, Vec<TransferSource>), String> {
    let canonical_root = crate::paths::canonicalize_plain(root)
        .ok()
        .filter(|path| path.is_dir())
        .ok_or("项目文件夹不存在")?;
    let root = canonical_root.as_path();
    let key = canonical_key(root);
    let registered = list_projects_in(conn).unwrap_or_default();
    let matched = registered
        .iter()
        .find(|p| crate::paths::same_path(&p.path, &key));
    let project_name = matched
        .map(|p| p.name.clone())
        .unwrap_or_else(|| {
            root.file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "未命名项目".into())
        });
    let project_id = matched
        .map(|p| p.id.clone())
        .filter(|s| !s.is_empty())
        .or_else(|| project_id_at(root))
        .unwrap_or_default();
    let read = read_config_at(root);
    let work_mode = normalize_work_mode(&read.config.work_mode);

    let adopted = super::read_acceptance_log_at(root)
        .into_iter()
        .filter(|record| record.project_id.as_deref().is_none_or(|id| id == project_id))
        .filter(|record| matches!(record.kind.as_str(),
            crate::review_contract::KIND_GOAL_ADOPT | crate::review_contract::KIND_PIPELINE_MERGE
            | crate::review_contract::KIND_CODING_MERGE | crate::review_contract::KIND_WATCH_ADOPT))
        .flat_map(|record| record.paths)
        .filter_map(|path| safe_relative_transfer_path(&path).ok())
        .collect::<HashSet<_>>();
    let selected = opts.selected_files.iter().map(|path| safe_relative_transfer_path(path))
        .collect::<Result<HashSet<_>, _>>()?;
    let mut pairs = Vec::new();
    let mut total_bytes = 0;

    if opts.include_deliverables {
        let mut config = toml_edit::DocumentMut::new();
        config["work_mode"] = toml_edit::value(work_mode.clone());
        let bytes = config.to_string().into_bytes();
        total_bytes = bytes.len() as u64;
        let meta = TransferManifestFileDto {
            rel_path: ".ccode/project.toml".into(),
            category: "config_and_record".into(),
            size_bytes: total_bytes,
            sha256: sha256_bytes(&bytes),
        };
        pairs.push((meta, TransferSource::Config(bytes)));
    }

    fn walk_export(
        root: &Path,
        cur: &Path,
        opts: &ProjectTransferExportOptionsDto,
        approved: (&HashSet<String>, &HashSet<String>),
        pairs: &mut Vec<(TransferManifestFileDto, TransferSource)>,
        total_bytes: &mut u64,
    ) -> Result<(), String> {
        let entries = fs::read_dir(cur).map_err(|e| format!("扫描项目目录失败：{e}"))?;
        for entry in entries {
            let entry = entry.map_err(|e| e.to_string())?;
            let ft = entry.file_type().map_err(|e| e.to_string())?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            if ft.is_symlink() || transfer_private_component(name)
                || (cur != root && name.eq_ignore_ascii_case(".ccode"))
            {
                continue;
            }
            let p = entry.path();
            let rel = p.strip_prefix(root).map_err(|e| e.to_string())?;
            if rel.components().any(|part| part.as_os_str().to_string_lossy().contains('\\')) {
                continue;
            }
            let rel = rel.to_string_lossy().replace('\\', "/");
            if ft.is_dir() {
                walk_export(root, &p, opts, approved, pairs, total_bytes)?;
            } else if ft.is_file() {
                let Some(cat) = classify_transfer_file(&rel, opts, approved.0, approved.1) else {
                    continue;
                };
                safe_relative_transfer_path(&rel)?;
                let bytes = read_transfer_contents(root, &p, cat)?;
                let size_bytes = bytes.len() as u64;
                let next_total = total_bytes.saturating_add(size_bytes);
                if next_total > TRANSFER_MAX_TOTAL_BYTES {
                    return Err(
                        "所选文件总大小超过移交包上限（1 GiB），请取消勾选大体积原始资料后重试"
                            .into(),
                    );
                }
                *total_bytes = next_total;
                pairs.push((
                    TransferManifestFileDto {
                        rel_path: rel,
                        category: cat.to_string(),
                        size_bytes,
                        sha256: sha256_bytes(&bytes),
                    },
                    TransferSource::File(p),
                ));
            }
        }
        Ok(())
    }

    walk_export(root, root, opts, (&adopted, &selected), &mut pairs, &mut total_bytes)?;
    pairs.sort_by(|a, b| a.0.rel_path.cmp(&b.0.rel_path));
    if selected.iter().any(|path| !pairs.iter().any(|(meta, _)| meta.rel_path == *path && meta.category == "selected_file")) {
        return Err("部分选择的文件已移动、无法访问或属于私密目录，请移除后重新预览".into());
    }
    let (files, sources) = pairs.into_iter().unzip();

    let external_references = collect_external_resources(root);
    let (_, _, mut tool_dependencies) = scan_project_tree_summary(root);
    if external_references.iter().any(|r| r.source_kind == "zotero") {
        tool_dependencies.push("Zotero 本地文献库（外部只读引用）".into());
    }

    let mut excluded_objects = vec![
        "凭据文件（如 .env、keys.json 与私钥）及私密目录".to_string(),
        "未采纳且未单独选中的文件、原始项目配置与本机运行记录".to_string(),
    ];
    if !opts.include_raw_materials {
        excluded_objects.push(
            "未单独选中的本地原始资料".to_string(),
        );
    }
    if !opts.include_research_memory {
        excluded_objects
            .push("项目研究记忆与规则文件（.ccode/memory.md / rules.md）".to_string());
    }
    if !opts.include_chat_excerpts {
        excluded_objects.push("项目对话与研讨只读摘录".to_string());
    }

    let paused_schedules = match sched_store {
        Some(st) => crate::scheduler::export_paused_schedules_for_project_at(st, root),
        None => crate::scheduler::export_paused_schedules_for_project(root),
    };
    let non_portable_items = collect_non_portable_session_items(root, opts, extra_non_portable);
    let required_agents = collect_required_agents(conn, root);

    let manifest = ProjectTransferManifest {
        version: TRANSFER_MANIFEST_VERSION,
        exported_at: now.to_string(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        source_project_name: crate::sessions::redact_sensitive_text(&project_name),
        source_project_id: project_id,
        work_mode,
        required_agents,
        files,
        external_references,
        excluded_objects,
        tool_dependencies,
        non_portable_items,
        paused_schedules,
    };

    Ok((manifest, sources))
}

fn export_plan_digest(manifest: &ProjectTransferManifest) -> Result<String, String> {
    let mut manifest = manifest.clone();
    manifest.exported_at.clear();
    serde_json::to_vec(&manifest)
        .map(|bytes| sha256_bytes(&bytes))
        .map_err(|e| format!("生成移交包清单摘要失败：{e}"))
}

pub(crate) fn preview_project_transfer_export_in(
    conn: &Connection,
    sched_store: Option<&Path>,
    root: &Path,
    opts: &ProjectTransferExportOptionsDto,
    extra_non_portable: &[TransferNonPortableItemDto],
    now: &str,
) -> Result<ProjectTransferExportPreviewDto, String> {
    let (manifest, _) =
        build_export_manifest_plan(conn, sched_store, root, opts, extra_non_portable, now)?;
    let total_bytes = manifest.files.iter().map(|f| f.size_bytes).sum();
    let paused_schedule_names = manifest
        .paused_schedules
        .iter()
        .map(|s| s.name.clone())
        .collect();
    Ok(ProjectTransferExportPreviewDto {
        plan_digest: export_plan_digest(&manifest)?,
        project_name: manifest.source_project_name,
        work_mode: manifest.work_mode,
        total_files: manifest.files.len(),
        total_bytes,
        included_files: manifest.files,
        external_references: manifest.external_references,
        excluded_objects: manifest.excluded_objects,
        tool_dependencies: manifest.tool_dependencies,
        non_portable_items: manifest.non_portable_items,
        paused_schedule_names,
    })
}

pub(crate) fn export_project_transfer_bundle_in(
    conn: &Connection,
    sched_store: Option<&Path>,
    root: &Path,
    dest_zip: &Path,
    opts: &ProjectTransferExportOptionsDto,
    extra_non_portable: &[TransferNonPortableItemDto],
    expected_plan_digest: &str,
    now: &str,
) -> Result<ProjectTransferExportReceiptDto, String> {
    let root = crate::paths::canonicalize_plain(root).map_err(|e| e.to_string())?;
    let (manifest, sources) =
        build_export_manifest_plan(conn, sched_store, &root, opts, extra_non_portable, now)?;
    if expected_plan_digest != export_plan_digest(&manifest)? {
        return Err("移交内容在预览后发生变化，请重新预览并确认".into());
    }
    let parent = dest_zip.parent().ok_or("缺少移交包保存目录")?;
    fs::create_dir_all(parent).map_err(|e| format!("创建导出目录失败：{e}"))?;
    let tmp_zip = parent.join(format!(".mesa-transfer-{}.part", uuid::Uuid::new_v4()));
    let mut file_options = fs::OpenOptions::new();
    file_options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        file_options.mode(0o600);
    }
    let file = file_options.open(&tmp_zip).map_err(|e| format!("创建移交包失败：{e}"))?;
    let result = (|| {
        let mut writer = zip::ZipWriter::new(file);
        let zip_opts = zip::write::SimpleFileOptions::default();
        for (meta, source) in manifest.files.iter().zip(sources) {
            let bytes = match source {
                TransferSource::File(path) => read_transfer_contents(&root, &path, &meta.category)?,
                TransferSource::Config(bytes) => bytes,
            };
            if bytes.len() as u64 != meta.size_bytes || sha256_bytes(&bytes) != meta.sha256 {
                return Err(format!("文件 {} 在预览后换版，请重新预览并确认", meta.rel_path));
            }
            writer.start_file(format!("files/{}", meta.rel_path), zip_opts)
                .and_then(|_| writer.write_all(&bytes).map_err(zip::result::ZipError::Io))
                .map_err(|e| format!("写入移交包条目失败：{e}"))?;
        }
        let manifest_json = serde_json::to_vec_pretty(&manifest)
            .map_err(|e| format!("序列化导出清单失败：{e}"))?;
        writer
            .start_file(TRANSFER_MANIFEST_NAME, zip_opts)
            .map_err(|e| format!("写入移交包清单失败：{e}"))?;
        writer
            .write_all(&manifest_json)
            .map_err(|e| format!("落盘移交包清单失败：{e}"))?;
        writer.finish().map_err(|e| format!("封口移交包失败：{e}"))?
            .sync_all().map_err(|e| format!("保存移交包失败：{e}"))?;
        crate::storage::replace(&tmp_zip, dest_zip)
            .map_err(|e| format!("保存移交包到目标路径失败：{e}"))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp_zip);
    }
    result?;

    Ok(ProjectTransferExportReceiptDto {
        zip_path: dest_zip.to_string_lossy().into_owned(),
        exported_files: manifest.files.len(),
        exported_bytes: manifest.files.iter().map(|f| f.size_bytes).sum(),
        external_reference_count: manifest.external_references.len(),
    })
}

fn safe_relative_transfer_path(rel: &str) -> Result<String, String> {
    let norm = rel.replace('\\', "/");
    if norm.is_empty() || norm.starts_with('/') || norm.contains(':') {
        return Err(format!("移交包内含非法绝对路径：{rel}"));
    }
    for seg in norm.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(format!("移交包内含越界路径段：{rel}"));
        }
    }
    Ok(norm)
}

fn check_missing_host_credentials(
    required_agents: &[String],
    available_agents_override: Option<&[String]>,
) -> Vec<String> {
    if required_agents.is_empty() {
        return Vec::new();
    }
    let available: Vec<String> = match available_agents_override {
        Some(list) => list.to_vec(),
        None if cfg!(test) => Vec::new(),
        None => crate::gateway_store::load_bindings()
            .map(|list| list.into_iter().map(|b| b.agent).collect())
            .unwrap_or_default(),
    };
    required_agents
        .iter()
        .filter(|a| !available.iter().any(|got| got == *a))
        .map(|a| format!("本机尚未配置 {a} 的可用连接或凭据（导入仅恢复文件，不会自动发起调用）"))
        .collect()
}

fn sha256_file_handle(file: &mut fs::File) -> Result<String, String> {
    file.seek(SeekFrom::Start(0))
        .map_err(|e| format!("定位移交包文件失败：{e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("读取移交包文件失败：{e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    file.seek(SeekFrom::Start(0))
        .map_err(|e| format!("重置移交包读取位置失败：{e}"))?;
    Ok(format!("{:x}", hasher.finalize()))
}

fn inspect_open_transfer_bundle(
    file: &mut fs::File,
    available_agents_override: Option<&[String]>,
) -> Result<(ProjectTransferImportPreviewDto, ProjectTransferManifest), String> {
    let bundle_digest = sha256_file_handle(file)?;
    let mut archive =
        zip::ZipArchive::new(&mut *file).map_err(|e| format!("移交包格式损坏或不是有效 ZIP：{e}"))?;

    let manifest: ProjectTransferManifest = {
        let mf = archive
            .by_name(TRANSFER_MANIFEST_NAME)
            .map_err(|_| {
                "该压缩包缺少 mesa-project-transfer.json 清单，不是有效的项目移交包".to_string()
            })?;
        let mut raw = Vec::new();
        mf.take(TRANSFER_MAX_MANIFEST_BYTES + 1)
            .read_to_end(&mut raw)
            .map_err(|e| format!("读取移交包清单失败：{e}"))?;
        if raw.len() as u64 > TRANSFER_MAX_MANIFEST_BYTES {
            return Err("移交包清单超出体积上限，拒绝读取".into());
        }
        serde_json::from_slice(&raw).map_err(|e| format!("解析移交包清单失败：{e}"))?
    };

    let mut checksum_mismatches = Vec::new();
    let mut total_bytes = 0u64;
    for item in &manifest.files {
        if let Err(e) = safe_relative_transfer_path(&item.rel_path) {
            checksum_mismatches.push(e);
            continue;
        }
        if item.size_bytes > TRANSFER_MAX_SINGLE_FILE {
            checksum_mismatches.push(format!("{} 超出单文件解压上限", item.rel_path));
            continue;
        }
        let entry_name = format!("files/{}", item.rel_path);
        match archive.by_name(&entry_name) {
            Ok(mut zf) => {
                let mut hasher = Sha256::new();
                let mut count = 0u64;
                let mut buf = [0u8; 32 * 1024];
                let mut exceeded = false;
                loop {
                    match zf.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            count = count.saturating_add(n as u64);
                            if count > TRANSFER_MAX_SINGLE_FILE {
                                checksum_mismatches.push(format!("{} 实际解压字节超出单文件上限", item.rel_path));
                                exceeded = true;
                                break;
                            }
                            if total_bytes.saturating_add(count) > TRANSFER_MAX_TOTAL_BYTES {
                                checksum_mismatches.push("移交包累计解压体积超出 1 GiB 上限".into());
                                exceeded = true;
                                break;
                            }
                            hasher.update(&buf[..n]);
                        }
                        Err(e) => {
                            checksum_mismatches.push(format!("{} 读取损坏：{e}", item.rel_path));
                            exceeded = true;
                            break;
                        }
                    }
                }
                if exceeded {
                    continue;
                }
                let got_sha = format!("{:x}", hasher.finalize());
                if count != item.size_bytes || got_sha != item.sha256 {
                    checksum_mismatches.push(format!(
                        "{} 校验失败（期望 {} / {} B，实际 {} / {} B）",
                        item.rel_path, item.sha256, item.size_bytes, got_sha, count
                    ));
                }
                total_bytes = total_bytes.saturating_add(count);
            }
            Err(_) => {
                checksum_mismatches.push(format!("{} 在移交包内缺失", item.rel_path));
            }
        }
    }

    let mut external_checks = Vec::new();
    let mut missing_external_count = 0usize;
    for ext in &manifest.external_references {
        let exists_on_host = Path::new(&ext.path).is_file();
        if !exists_on_host {
            missing_external_count += 1;
        }
        external_checks.push(TransferExternalRefCheckDto {
            path: ext.path.clone(),
            title: ext.title.clone(),
            source_kind: ext.source_kind.clone(),
            exists_on_host,
            note: if exists_on_host {
                "本机原路径可达".into()
            } else {
                "本机未找到该外部原文件，导入后将保留来源记录并标为「外链断开」，可稍后重新定位"
                    .into()
            },
        });
    }

    let missing_credentials =
        check_missing_host_credentials(&manifest.required_agents, available_agents_override);
    let paused_schedule_names: Vec<String> = manifest
        .paused_schedules
        .iter()
        .map(|s| s.name.clone())
        .collect();
    let integrity_ok = checksum_mismatches.is_empty();

    let preview = ProjectTransferImportPreviewDto {
        bundle_digest,
        source_project_name: manifest.source_project_name.clone(),
        work_mode: manifest.work_mode.clone(),
        exported_at: manifest.exported_at.clone(),
        app_version: manifest.app_version.clone(),
        total_files: manifest.files.len(),
        total_bytes,
        integrity_ok,
        can_import: integrity_ok,
        checksum_mismatches,
        external_references: external_checks,
        missing_external_count,
        excluded_objects: manifest.excluded_objects.clone(),
        tool_dependencies: manifest.tool_dependencies.clone(),
        non_resumable_sessions: manifest.non_portable_items.clone(),
        paused_schedule_names,
        missing_credentials,
        safety_note: "导入过程只恢复项目文件与来源清单：随包定时计划保持暂停不会自行重启，未经授权不安装工具、不执行脚本、不自动调用任何模型"
            .into(),
    };
    Ok((preview, manifest))
}

pub(crate) fn inspect_project_transfer_import_in(
    zip_path: &Path,
    available_agents_override: Option<&[String]>,
) -> Result<(ProjectTransferImportPreviewDto, ProjectTransferManifest), String> {
    let mut file = fs::File::open(zip_path)
        .map_err(|e| format!("无法打开项目移交包（{}）：{e}", zip_path.display()))?;
    inspect_open_transfer_bundle(&mut file, available_agents_override)
}

pub(crate) fn apply_project_transfer_import_in(
    conn: &Connection,
    sched_store: Option<&Path>,
    zip_path: &Path,
    target_dir: &Path,
    new_name: Option<&str>,
    available_agents_override: Option<&[String]>,
    expected_bundle_digest: &str,
    now: &str,
) -> Result<ProjectTransferImportReceiptDto, String> {
    let mut zip_file = fs::File::open(zip_path)
        .map_err(|e| format!("无法打开项目移交包（{}）：{e}", zip_path.display()))?;
    let (preview, manifest) =
        inspect_open_transfer_bundle(&mut zip_file, available_agents_override)?;
    if expected_bundle_digest.trim().is_empty()
        || !preview.bundle_digest.eq_ignore_ascii_case(expected_bundle_digest.trim())
    {
        return Err("移交包文件在试读预览后已变更或已被替换，已中止导入，请重新试读校验后再确认".into());
    }
    if !preview.integrity_ok {
        return Err(format!(
            "移交包完整性校验未通过，已中止导入且未向目标目录写入任何文件：{}",
            preview.checksum_mismatches.join("；")
        ));
    }

    if target_dir.exists() {
        let mut rd = fs::read_dir(target_dir).map_err(|e| format!("无法检查目标目录：{e}"))?;
        if rd.next().is_some() {
            return Err("目标文件夹非空，请选择一个新的空目录恢复项目副本".into());
        }
    }
    let parent = target_dir
        .parent()
        .ok_or_else(|| "目标路径缺少父目录".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("创建目标上级目录失败：{e}"))?;

    let staging = parent.join(format!(".mesa-import-staging-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&staging).map_err(|e| format!("创建导入临时校验目录失败：{e}"))?;

    let extract_res = (|| -> Result<usize, String> {
        zip_file
            .seek(SeekFrom::Start(0))
            .map_err(|e| format!("重置移交包读取位置失败：{e}"))?;
        let mut archive = zip::ZipArchive::new(&mut zip_file).map_err(|e| e.to_string())?;
        let mut count = 0usize;
        let mut total_written = 0u64;
        for item in &manifest.files {
            let rel = safe_relative_transfer_path(&item.rel_path)?;
            let entry_name = format!("files/{rel}");
            let mut zf = archive
                .by_name(&entry_name)
                .map_err(|e| format!("解压条目缺失（{rel}）：{e}"))?;
            let dst = staging.join(&rel);
            if let Some(p) = dst.parent() {
                fs::create_dir_all(p).map_err(|e| format!("建立子目录失败：{e}"))?;
            }
            let mut out = fs::File::create(&dst).map_err(|e| format!("写入文件失败：{e}"))?;
            let mut hasher = Sha256::new();
            let mut written = 0u64;
            let mut buf = [0u8; 32 * 1024];
            loop {
                let n = zf.read(&mut buf).map_err(|e| format!("解压读取失败（{rel}）：{e}"))?;
                if n == 0 {
                    break;
                }
                written = written.saturating_add(n as u64);
                if written > TRANSFER_MAX_SINGLE_FILE
                    || total_written.saturating_add(written) > TRANSFER_MAX_TOTAL_BYTES
                {
                    return Err(format!("移交包条目（{rel}）超出解压安全上限，已中止导入"));
                }
                out.write_all(&buf[..n]).map_err(|e| format!("解压写入失败：{e}"))?;
                hasher.update(&buf[..n]);
            }
            let got_sha = format!("{:x}", hasher.finalize());
            if written != item.size_bytes || got_sha != item.sha256 {
                return Err(format!(
                    "移交包在校验后发生变化或损坏（{rel}），已中止导入且未切换目录"
                ));
            }
            total_written = total_written.saturating_add(written);
            count += 1;
        }
        fs::create_dir_all(staging.join(".ccode")).map_err(|e| e.to_string())?;
        let _guard = project_config_lock(&staging)?;
        let toml_p = config_path(&staging);
        let existing = fs::read_to_string(&toml_p).unwrap_or_default();
        let mut doc = existing
            .parse::<toml_edit::DocumentMut>()
            .unwrap_or_else(|_| toml_edit::DocumentMut::new());
        doc["id"] = toml_edit::value(uuid::Uuid::new_v4().to_string());
        if doc.get("work_mode").is_none() {
            doc["work_mode"] = toml_edit::value(manifest.work_mode.clone());
        }
        // 将移交包记录的外部来源恢复到 project.toml [[resources]]，便于本机检测外链断开并重新定位（V09A）
        if !manifest.external_references.is_empty() {
            let mut existing_paths: HashSet<String> = doc
                .get("resources")
                .and_then(|v| v.as_array_of_tables())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|t| t.get("path").and_then(|v| v.as_str()))
                        .map(crate::paths::path_key)
                        .collect()
                })
                .unwrap_or_default();
            if !doc.contains_key("resources") {
                doc["resources"] = toml_edit::Item::ArrayOfTables(toml_edit::ArrayOfTables::new());
            }
            if let Some(arr) = doc["resources"].as_array_of_tables_mut() {
                for ext in &manifest.external_references {
                    let clean_path = ext.path.trim();
                    if clean_path.is_empty() || !existing_paths.insert(crate::paths::path_key(clean_path)) {
                        continue;
                    }
                    let mut tbl = toml_edit::Table::new();
                    tbl["name"] = toml_edit::value(ext.title.clone());
                    tbl["path"] = toml_edit::value(clean_path.to_string());
                    tbl["type"] = toml_edit::value(ext.source_kind.clone());
                    tbl["readonly"] = toml_edit::value(true);
                    tbl["note"] = toml_edit::value("随移交包恢复的外部来源记录（若本机路径不可达请重新定位）");
                    arr.push(tbl);
                }
            }
        }
        crate::profiles::atomic_write(&toml_p, &with_project_toml_header(doc.to_string()))?;

        let sources_note = serde_json::json!({
            "importedAt": now,
            "sourceProjectName": manifest.source_project_name,
            "externalReferences": manifest.external_references,
            "nonResumableSessions": manifest.non_portable_items,
            "toolDependencies": manifest.tool_dependencies,
        });
        let _ = crate::profiles::atomic_write(
            &staging.join(".ccode").join("transfer-sources.json"),
            &serde_json::to_string_pretty(&sources_note).unwrap_or_default(),
        );
        Ok(count)
    })();

    let restored_files = match extract_res {
        Ok(n) => n,
        Err(e) => {
            let _ = fs::remove_dir_all(&staging);
            return Err(e);
        }
    };

    if target_dir.exists() {
        let _ = fs::remove_dir(target_dir);
    }
    if let Err(e) = fs::rename(&staging, target_dir) {
        let _ = fs::remove_dir_all(&staging);
        return Err(format!("切换导入目录失败：{e}"));
    }

    let resolved_name = new_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| manifest.source_project_name.clone());
    let project =
        register_with_policy_at(conn, target_dir, &resolved_name, now, Some("fork_new_id"))?;

    let paused_schedules_imported = match sched_store {
        Some(st) => crate::scheduler::import_paused_schedules_for_project_at(
            st,
            target_dir,
            &manifest.paused_schedules,
        )?,
        None => crate::scheduler::import_paused_schedules_for_project(
            target_dir,
            &manifest.paused_schedules,
        )?,
    };

    Ok(ProjectTransferImportReceiptDto {
        project,
        restored_files,
        restored_external_sources: manifest.external_references.len(),
        non_resumable_count: manifest.non_portable_items.len(),
        paused_schedules_imported,
        missing_credentials: preview.missing_credentials,
    })
}

#[tauri::command]
pub async fn preview_project_transfer_export(
    path: String,
    options: ProjectTransferExportOptionsDto,
) -> Result<ProjectTransferExportPreviewDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = PathBuf::from(crate::sessions::expand_tilde(path.trim()));
        let conn = db()?;
        preview_project_transfer_export_in(
            &conn,
            None,
            &dir,
            &options,
            &[],
            &crate::sessions::now_iso(),
        )
    })
    .await
    .map_err(|e| format!("生成移交导出预览失败: {e}"))?
}

#[tauri::command]
pub async fn export_project_transfer_bundle(
    path: String,
    dest_zip_path: String,
    options: ProjectTransferExportOptionsDto,
    expected_plan_digest: String,
) -> Result<ProjectTransferExportReceiptDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = PathBuf::from(crate::sessions::expand_tilde(path.trim()));
        let dst = PathBuf::from(crate::sessions::expand_tilde(dest_zip_path.trim()));
        let conn = db()?;
        export_project_transfer_bundle_in(
            &conn,
            None,
            &dir,
            &dst,
            &options,
            &[],
            &expected_plan_digest,
            &crate::sessions::now_iso(),
        )
    })
    .await
    .map_err(|e| format!("导出项目移交包失败: {e}"))?
}

#[tauri::command]
pub async fn inspect_project_transfer_import(
    zip_path: String,
) -> Result<ProjectTransferImportPreviewDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let zp = PathBuf::from(crate::sessions::expand_tilde(zip_path.trim()));
        let (preview, _) = inspect_project_transfer_import_in(&zp, None)?;
        Ok(preview)
    })
    .await
    .map_err(|e| format!("试读项目移交包失败: {e}"))?
}

#[tauri::command]
pub async fn apply_project_transfer_import(
    zip_path: String,
    target_dir: String,
    new_name: Option<String>,
    expected_bundle_digest: String,
) -> Result<ProjectTransferImportReceiptDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let zp = PathBuf::from(crate::sessions::expand_tilde(zip_path.trim()));
        let td = PathBuf::from(crate::sessions::expand_tilde(target_dir.trim()));
        let conn = db()?;
        apply_project_transfer_import_in(
            &conn,
            None,
            &zp,
            &td,
            new_name.as_deref(),
            None,
            &expected_bundle_digest,
            &crate::sessions::now_iso(),
        )
    })
    .await
    .map_err(|e| format!("导入项目移交包失败: {e}"))?
}
