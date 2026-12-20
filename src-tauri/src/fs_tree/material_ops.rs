//! 右栏与项目文件视图的新建、另存、资料导入（复制 / 只读引用 / 预检 / 逐项回执）与外链巡检（R07 / V07A / V07B）。
//!
//! 核心约束：
//! 1. **禁止创建伪二进制文件**：无模板或生成器时拒绝直接新建空白 `.docx / .xlsx / .pptx / .pdf` 等二进制容器，
//!    亦拒绝将纯文本直接另存为二进制扩展名，防止落盘 0 字节或纯文本伪装的损坏文件；
//! 2. **三种导入去向严格分离**：
//!    - `copy`：复制进项目指定目录，支持同名 `skip / keep_both / overwrite` 与 SHA-256 相同内容识别；
//!    - `link`：不复制、不改动原文件，仅在已初始化项目的 `.ccode/project.toml` `[[resources]]` 登记只读引用；
//!    - 单次附带（`attach_once`）由前端直接挂入当前对话草稿附件，项目目录与 `project.toml` 零写入；
//! 3. **批量逐项回执与外链安全**：每项独立返回状态供前端展示与「仅重试失败项」；
//!    解除引用（`project_unlink_resource`）与重新定位（`project_relocate_resource`）仅更新 `project.toml`，绝不修改或删除磁盘原件。

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use super::{copy_recursive, expand_tilde, is_protected_path, lexical_in_root, unique_target};
use crate::projects::{read_config_at, update_config_at, ProjectConfigDto, ResourceDto};

/// 无模板/生成器时严禁直接新建空白文件或由纯文本伪装另存的二进制扩展名（与前端 `src/file-material-ops.ts` 同口径）。
pub(crate) const NON_CREATABLE_BINARY_EXTS: &[&str] = &[
    // Office / PDF / 电子书容器
    "docx", "doc", "docm", "dotx", "xlsx", "xls", "xlsm", "xlsb", "pptx", "ppt", "pptm", "ppsx",
    "odt", "ods", "odp", "pdf", "epub",
    // 压缩包
    "zip", "7z", "rar", "tar", "gz", "bz2", "xz", "tgz",
    // 位图与音视频（注意 svg 为纯文本 XML，允许新建）
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "tiff", "tif", "mp3", "wav", "flac", "m4a",
    "ogg", "mp4", "mov", "avi", "mkv", "webm",
    // 二进制数据与可执行文件
    "sqlite", "sqlite3", "db", "parquet", "feather", "npy", "npz", "pkl", "h5", "hdf5", "exe",
    "dll", "so", "dylib", "wasm",
];

fn lower_ext(file_name: &str) -> Option<String> {
    let trimmed = file_name.trim();
    let dot = trimmed.rfind('.')?;
    if dot == 0 || dot + 1 >= trimmed.len() {
        return None;
    }
    Some(trimmed[dot + 1..].to_ascii_lowercase())
}

pub(crate) fn is_non_creatable_binary_ext(file_name: &str) -> bool {
    lower_ext(file_name)
        .map(|ext| NON_CREATABLE_BINARY_EXTS.contains(&ext.as_str()))
        .unwrap_or(false)
}

pub(crate) fn ensure_creatable_text_filename(file_name: &str) -> Result<(), String> {
    let trimmed = file_name.trim();
    crate::paths::validate_fs_name(trimmed).map_err(|e| format!("文件名无效（{e}）"))?;
    if is_non_creatable_binary_ext(trimmed) {
        let ext = lower_ext(trimmed).unwrap_or_default();
        return Err(format!(
            "不能直接创建空白或纯文本伪装的 .{ext} 二进制文件（外部软件打开会提示文件损坏）。请改建 Markdown（.md）或 CSV（.csv），或从已有模板文件另存、交由生成器产出"
        ));
    }
    Ok(())
}

fn infer_resource_kind(file_name: &str) -> &'static str {
    match lower_ext(file_name).as_deref() {
        Some("pdf" | "caj" | "djvu" | "epub") => "paper",
        Some("bib" | "ris" | "enw" | "nbib" | "csl") => "reference",
        Some("csv" | "tsv" | "xlsx" | "xls" | "parquet" | "jsonl" | "sqlite" | "db" | "npz" | "h5") => {
            "dataset"
        }
        _ => "other",
    }
}

fn is_zotero_resource(path: &str, note: &str) -> bool {
    let note_trim = note.trim();
    if note_trim.len() >= 6 && note_trim[..6].eq_ignore_ascii_case("zotero") {
        return true;
    }
    let norm = path.replace('\\', "/").to_ascii_lowercase();
    norm.contains("/zotero/") || norm.ends_with("/zotero")
}

fn is_abs_external_path(raw: &str, project_root: &Path) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    let p = Path::new(trimmed);
    let looks_abs = p.is_absolute()
        || trimmed.starts_with('/')
        || (trimmed.len() >= 3
            && trimmed.as_bytes()[0].is_ascii_alphabetic()
            && trimmed.as_bytes()[1] == b':'
            && matches!(trimmed.as_bytes()[2], b'/' | b'\\'));
    if !looks_abs {
        return false;
    }
    !crate::paths::path_within(trimmed, &project_root.to_string_lossy())
}

fn file_sha256(path: &Path) -> Result<([u8; 32], u64), String> {
    let mut f = fs::File::open(path).map_err(|e| format!("读取文件失败: {e}"))?;
    let mut hasher = Sha256::new();
    let mut total = 0u64;
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf).map_err(|e| format!("读取文件失败: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total += n as u64;
    }
    let digest: [u8; 32] = hasher.finalize().into();
    Ok((digest, total))
}

fn files_have_identical_bytes(a: &Path, b: &Path) -> bool {
    let (Ok(ma), Ok(mb)) = (fs::metadata(a), fs::metadata(b)) else {
        return false;
    };
    if !ma.is_file() || !mb.is_file() || ma.len() != mb.len() {
        return false;
    }
    match (file_sha256(a), file_sha256(b)) {
        (Ok((ha, _)), Ok((hb, _))) => ha == hb,
        _ => false,
    }
}

fn is_symlink_or_reparse(md: &fs::Metadata) -> bool {
    if md.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        return (md.file_attributes() & 0x0400) != 0;
    }
    #[cfg(not(windows))]
    false
}

fn ensure_no_symlink_components_under(root_canon: &Path, candidate: &Path) -> Result<(), String> {
    let rel = candidate.strip_prefix(root_canon).map_err(|_| "目标目录超出项目根目录".to_string())?;
    let mut cur = root_canon.to_path_buf();
    for comp in rel.components() {
        match comp {
            std::path::Component::Normal(seg) => {
                cur.push(seg);
                match fs::symlink_metadata(&cur) {
                    Ok(md) if is_symlink_or_reparse(&md) => return Err("目标路径包含符号链接或目录联结，拒绝越界写入".into()),
                    Ok(_) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
                    Err(e) => return Err(format!("检查目标路径失败: {e}")),
                }
            }
            std::path::Component::CurDir => {}
            _ => return Err("目标目录超出项目根目录".into()),
        }
    }
    Ok(())
}

fn resolve_target_dir_in_root(dest_dir: &str, root: &str) -> Result<(PathBuf, PathBuf), String> {
    let root_exp = expand_tilde(root);
    let dest_exp = if dest_dir.trim().is_empty() { root_exp.clone() } else { expand_tilde(dest_dir) };
    let root_pb = PathBuf::from(&root_exp);
    if !root_pb.is_dir() {
        return Err("项目根目录不存在或不可访问".into());
    }
    if Path::new(&dest_exp).components().any(|c| matches!(c, std::path::Component::ParentDir))
        || !lexical_in_root(&dest_exp, &root_exp)
    {
        return Err("目标目录超出项目根目录".into());
    }
    let root_canon = crate::paths::canonicalize_plain(&root_pb).unwrap_or_else(|_| root_pb.clone());
    let dest_pb = PathBuf::from(&dest_exp);
    let mut anchored = root_canon.clone();
    let rel_from_prefix = dest_pb.strip_prefix(&root_pb).or_else(|_| dest_pb.strip_prefix(&root_canon));
    if let Ok(r) = rel_from_prefix {
        for c in r.components() {
            if let std::path::Component::Normal(s) = c { anchored.push(s); }
        }
    } else {
        let (rn, dn) = (root_exp.replace('\\', "/"), dest_exp.replace('\\', "/"));
        for s in dn.get(rn.trim_end_matches('/').len()..).unwrap_or("").trim_start_matches('/').split('/').filter(|s| !s.is_empty() && *s != ".") {
            anchored.push(s);
        }
    }
    ensure_no_symlink_components_under(&root_canon, &anchored)?;
    if anchored.exists() {
        let dest_canon = crate::paths::canonicalize_plain(&anchored).map_err(|_| "目标目录不可访问".to_string())?;
        if !crate::paths::path_within(&dest_canon.to_string_lossy(), &root_canon.to_string_lossy()) {
            return Err("目标目录指向项目根目录之外，拒绝写入".into());
        }
        return Ok((dest_canon, root_canon));
    }
    Ok((anchored, root_canon))
}

fn write_text_with_policy(
    target_dir: &Path,
    file_name: &str,
    content: &str,
    conflict_policy: &str,
) -> Result<PathBuf, String> {
    fs::create_dir_all(target_dir).map_err(|e| format!("创建目标文件夹失败: {e}"))?;
    let desired = target_dir.join(file_name);
    if is_protected_path(&desired.to_string_lossy()) {
        return Err("系统或重要配置路径受保护，拒绝写入".into());
    }
    match conflict_policy {
        "keep_both" => {
            let dst = unique_target(target_dir, file_name, "", true);
            let mut f = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&dst)
                .map_err(|e| format!("创建文件失败: {e}"))?;
            std::io::Write::write_all(&mut f, content.as_bytes())
                .map_err(|e| format!("写入文件失败: {e}"))?;
            Ok(dst)
        }
        "overwrite" => {
            if let Ok(md) = fs::symlink_metadata(&desired) {
                if is_symlink_or_reparse(&md) {
                    return Err("目标位置为符号链接，拒绝覆盖写入".into());
                }
                if md.is_dir() {
                    return Err("已存在同名文件夹，不能覆盖为文件".into());
                }
            }
            crate::profiles::atomic_write(&desired, content)?;
            Ok(desired)
        }
        _ => {
            // 默认 "reject"：同名严格拒绝，保留用户草稿
            let mut f = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&desired)
                .map_err(|e| {
                    if e.kind() == std::io::ErrorKind::AlreadyExists {
                        format!("已存在同名文件或目录「{file_name}」，请改名、选择保留两份或确认覆盖")
                    } else {
                        format!("新建文件失败: {e}")
                    }
                })?;
            std::io::Write::write_all(&mut f, content.as_bytes())
                .map_err(|e| format!("写入文件失败: {e}"))?;
            Ok(desired)
        }
    }
}

pub(crate) fn create_file_with_content_sync(
    root: &str,
    dest_dir: &str,
    name: &str,
    content: &str,
    conflict_policy: &str,
) -> Result<String, String> {
    let trimmed = name.trim();
    ensure_creatable_text_filename(trimmed)?;
    let (dir_pb, root_pb) = resolve_target_dir_in_root(dest_dir, root)?;
    let candidate = dir_pb.join(trimmed);
    if !crate::paths::path_within(&candidate.to_string_lossy(), &root_pb.to_string_lossy()) {
        return Err("路径超出项目根目录，拒绝创建".into());
    }
    let written = write_text_with_policy(&dir_pb, trimmed, content, conflict_policy)?;
    Ok(written.to_string_lossy().into_owned())
}

fn is_known_project_external_resource(root: &Path, src: &Path) -> bool {
    if !root.join(".ccode").join("project.toml").is_file() {
        return false;
    }
    let src_str = src.to_string_lossy();
    let cfg = read_config_at(root).config;
    cfg.resources
        .iter()
        .any(|r| crate::paths::same_path(&r.path, &src_str))
}

pub(crate) fn save_as_file_sync(
    src_path: &str,
    dest_dir: &str,
    new_name: &str,
    root: &str,
    text_override: Option<&str>,
    conflict_policy: &str,
    require_grant_for_external: bool,
) -> Result<String, String> {
    let trimmed_name = new_name.trim();
    crate::paths::validate_fs_name(trimmed_name).map_err(|e| format!("目标文件名无效（{e}）"))?;
    let (dir_pb, root_pb) = resolve_target_dir_in_root(dest_dir, root)?;
    let candidate = dir_pb.join(trimmed_name);
    if !crate::paths::path_within(&candidate.to_string_lossy(), &root_pb.to_string_lossy()) {
        return Err("目标路径超出项目根目录，拒绝另存".into());
    }

    if let Some(text) = text_override {
        ensure_creatable_text_filename(trimmed_name)?;
        let written = write_text_with_policy(&dir_pb, trimmed_name, text, conflict_policy)?;
        return Ok(written.to_string_lossy().into_owned());
    }

    let src_exp = expand_tilde(src_path);
    let src_pb = PathBuf::from(&src_exp);
    if !src_pb.is_file() {
        return Err("源文件不存在或不是普通文件，无法另存".into());
    }
    let in_root = lexical_in_root(&src_exp, root);
    if !in_root
        && require_grant_for_external
        && !is_known_project_external_resource(&root_pb, &src_pb)
        && !crate::attach_grants::user_supplied(&src_pb)
    {
        return Err("项目外的源文件未经选择授权，拒绝读取另存".into());
    }

    // 防止把纯文本或不同格式文件直接换后缀伪装成二进制容器（如 a.md 另存为 a.docx）
    let src_ext = lower_ext(&src_pb.file_name().unwrap_or_default().to_string_lossy());
    let dst_ext = lower_ext(trimmed_name);
    if is_non_creatable_binary_ext(trimmed_name) && src_ext != dst_ext {
        let ext = dst_ext.unwrap_or_default();
        return Err(format!(
            "不能通过直接改扩展名将文件另存为 .{ext} 二进制格式（会产生无法打开的伪文件）"
        ));
    }

    fs::create_dir_all(&dir_pb).map_err(|e| format!("创建目标文件夹失败: {e}"))?;
    let final_dst = match conflict_policy {
        "keep_both" => unique_target(&dir_pb, trimmed_name, "", true),
        "overwrite" => {
            if crate::paths::same_path(&src_pb.to_string_lossy(), &candidate.to_string_lossy()) {
                return Ok(candidate.to_string_lossy().into_owned());
            }
            if let Ok(md) = fs::symlink_metadata(&candidate) {
                if is_symlink_or_reparse(&md) {
                    return Err("目标位置为符号链接，拒绝覆盖".into());
                }
                if md.is_dir() {
                    return Err("已存在同名文件夹，不能覆盖".into());
                }
            }
            candidate
        }
        _ => {
            if fs::symlink_metadata(&candidate).is_ok() {
                return Err(format!(
                    "已存在同名文件或目录「{trimmed_name}」，请改名、选择保留两份或确认覆盖"
                ));
            }
            candidate
        }
    };
    fs::copy(&src_pb, &final_dst).map_err(|e| format!("另存文件失败: {e}"))?;
    Ok(final_dst.to_string_lossy().into_owned())
}

// ===== 资料导入预检与批量执行 =====

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MaterialImportPreviewItemDto {
    pub source_path: String,
    pub name: String,
    pub exists: bool,
    pub is_dir: bool,
    pub size: u64,
    pub dest_path: String,
    /// "none" | "same_content" | "different_content"
    pub conflict_kind: String,
    pub already_linked: bool,
    pub suggested_resource_kind: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MaterialImportItemReceiptDto {
    pub source_path: String,
    pub name: String,
    /// "copied" | "linked" | "skipped_identical" | "skipped_conflict" | "failed"
    pub status: String,
    pub target_path: Option<String>,
    pub size: u64,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MaterialImportBatchResultDto {
    pub mode: String,
    pub items: Vec<MaterialImportItemReceiptDto>,
    pub succeeded_count: usize,
    pub skipped_count: usize,
    pub failed_count: usize,
    pub config: Option<ProjectConfigDto>,
}

pub(crate) fn inspect_import_sources_sync(
    paths: &[String],
    dest_dir: &str,
    root: &str,
    require_grant: bool,
) -> Result<Vec<MaterialImportPreviewItemDto>, String> {
    let (dir_pb, root_pb) = resolve_target_dir_in_root(dest_dir, root)?;
    let existing_resources = if root_pb.join(".ccode").join("project.toml").is_file() {
        read_config_at(&root_pb).config.resources
    } else {
        Vec::new()
    };

    let mut out = Vec::with_capacity(paths.len());
    for raw in paths {
        let exp = expand_tilde(raw.trim());
        let src = PathBuf::from(&exp);
        let name = src
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| raw.trim().to_string());
        let dest_candidate = dir_pb.join(&name);
        let dest_str = dest_candidate.to_string_lossy().into_owned();
        let suggested = infer_resource_kind(&name).to_string();

        let md = match fs::metadata(&src) {
            Ok(m) => m,
            Err(e) => {
                out.push(MaterialImportPreviewItemDto {
                    source_path: raw.clone(),
                    name,
                    exists: false,
                    is_dir: false,
                    size: 0,
                    dest_path: dest_str,
                    conflict_kind: "none".into(),
                    already_linked: false,
                    suggested_resource_kind: suggested,
                    error: Some(format!("原文件不存在或不可读：{e}")),
                });
                continue;
            }
        };

        let is_dir = md.is_dir();
        let size = if is_dir { 0 } else { md.len() };
        if require_grant
            && !lexical_in_root(&exp, root)
            && !crate::attach_grants::user_supplied(&src)
        {
            out.push(MaterialImportPreviewItemDto {
                source_path: raw.clone(),
                name,
                exists: true,
                is_dir,
                size,
                dest_path: dest_str,
                conflict_kind: "none".into(),
                already_linked: false,
                suggested_resource_kind: suggested,
                error: Some("该路径未经文件选择器或拖放授权，已拒绝读取".into()),
            });
            continue;
        }

        if is_dir && crate::paths::path_within_path(&dir_pb, &src) {
            out.push(MaterialImportPreviewItemDto {
                source_path: raw.clone(),
                name,
                exists: true,
                is_dir: true,
                size: 0,
                dest_path: dest_str,
                conflict_kind: "none".into(),
                already_linked: false,
                suggested_resource_kind: suggested,
                error: Some("不能把文件夹复制到它自己里面".into()),
            });
            continue;
        }

        let canon_src = crate::paths::canonicalize_plain(&src)
            .unwrap_or_else(|_| src.clone())
            .to_string_lossy()
            .into_owned();
        let already_linked = existing_resources
            .iter()
            .any(|r| crate::paths::same_path(&r.path, &canon_src));

        let conflict_kind = if fs::symlink_metadata(&dest_candidate).is_ok() {
            if !is_dir && files_have_identical_bytes(&src, &dest_candidate) {
                "same_content".to_string()
            } else {
                "different_content".to_string()
            }
        } else {
            "none".to_string()
        };

        out.push(MaterialImportPreviewItemDto {
            source_path: raw.clone(),
            name,
            exists: true,
            is_dir,
            size,
            dest_path: dest_str,
            conflict_kind,
            already_linked,
            suggested_resource_kind: suggested,
            error: None,
        });
    }
    Ok(out)
}

fn project_allows_resource_write(root: &Path) -> bool {
    if root.join(".ccode").join("project.toml").is_file() {
        return true;
    }
    if cfg!(test) {
        return false;
    }
    crate::projects::project_default_prefs(root).is_some()
        || crate::projects::registered_project_roots()
            .into_iter()
            .any(|(_, p)| crate::paths::same_path(&p.to_string_lossy(), &root.to_string_lossy()))
}

pub(crate) fn execute_material_import_sync(
    paths: &[String],
    mode: &str,
    dest_dir: &str,
    root: &str,
    conflict_policy: &str,
    require_grant: bool,
) -> Result<MaterialImportBatchResultDto, String> {
    let normalized_mode = match mode.trim() {
        "copy" => "copy",
        "link" => "link",
        other => return Err(format!("不支持的资料导入方式：{other}")),
    };
    let (dir_pb, root_pb) = resolve_target_dir_in_root(dest_dir, root)?;
    if normalized_mode == "link" && !project_allows_resource_write(&root_pb) {
        return Err(
            "当前文件夹处于「仅打开」零写盘状态，尚未登记为项目；请先登记为项目后再添加长期引用，或改选「只用于本次提问」"
                .into(),
        );
    }

    let mut receipts = Vec::with_capacity(paths.len());
    let mut to_link: Vec<ResourceDto> = Vec::new();

    if normalized_mode == "copy" {
        fs::create_dir_all(&dir_pb).map_err(|e| format!("创建目标文件夹失败: {e}"))?;
    }

    for raw in paths {
        let exp = expand_tilde(raw.trim());
        let src = PathBuf::from(&exp);
        let name = src
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| raw.trim().to_string());

        let md = match fs::metadata(&src) {
            Ok(m) => m,
            Err(e) => {
                receipts.push(MaterialImportItemReceiptDto {
                    source_path: raw.clone(),
                    name,
                    status: "failed".into(),
                    target_path: None,
                    size: 0,
                    message: format!("原文件不存在或不可读：{e}"),
                });
                continue;
            }
        };
        let is_dir = md.is_dir();
        let size = if is_dir { 0 } else { md.len() };

        if require_grant
            && !lexical_in_root(&exp, root)
            && !crate::attach_grants::user_supplied(&src)
        {
            receipts.push(MaterialImportItemReceiptDto {
                source_path: raw.clone(),
                name,
                status: "failed".into(),
                target_path: None,
                size,
                message: "该路径未经文件选择器或拖放授权，已拒绝导入".into(),
            });
            continue;
        }

        if normalized_mode == "link" {
            if is_dir {
                receipts.push(MaterialImportItemReceiptDto {
                    source_path: raw.clone(),
                    name,
                    status: "failed".into(),
                    target_path: None,
                    size: 0,
                    message: "外部只读引用仅支持具体文件（如 PDF、CSV、题录），不支持整目录引用".into(),
                });
                continue;
            }
            let canon = match crate::paths::canonicalize_plain(&src) {
                Ok(c) => c,
                Err(e) => {
                    receipts.push(MaterialImportItemReceiptDto {
                        source_path: raw.clone(),
                        name,
                        status: "failed".into(),
                        target_path: None,
                        size,
                        message: format!("无法解析原文件规范路径：{e}"),
                    });
                    continue;
                }
            };
            let canon_str = canon.to_string_lossy().into_owned();
            if crate::paths::path_within(&canon_str, &root_pb.to_string_lossy()) {
                receipts.push(MaterialImportItemReceiptDto {
                    source_path: raw.clone(),
                    name,
                    status: "skipped_identical".into(),
                    target_path: Some(canon_str),
                    size,
                    message: "该文件已在当前项目目录内，无需重复登记为外部引用".into(),
                });
                continue;
            }
            crate::attach_grants::grant([&canon]);
            let stem_title = canon
                .file_stem()
                .map(|s| s.to_string_lossy().into_owned())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| name.clone());
            let note = if is_zotero_resource(&canon_str, "") {
                "Zotero 外部只读引用".to_string()
            } else {
                "外部只读引用".to_string()
            };
            to_link.push(ResourceDto {
                name: stem_title,
                path: canon_str.clone(),
                kind: infer_resource_kind(&name).into(),
                readonly: true,
                note,
            });
            receipts.push(MaterialImportItemReceiptDto {
                source_path: raw.clone(),
                name,
                status: "linked".into(),
                target_path: Some(canon_str),
                size,
                message: "已登记为只读引用（原文件留在原位置，未复制）".into(),
            });
            continue;
        }

        // normalized_mode == "copy"
        if is_dir && crate::paths::path_within_path(&dir_pb, &src) {
            receipts.push(MaterialImportItemReceiptDto {
                source_path: raw.clone(),
                name,
                status: "failed".into(),
                target_path: None,
                size: 0,
                message: "不能把文件夹复制到它自己里面".into(),
            });
            continue;
        }
        if let Err(e) = crate::paths::validate_fs_name(&name) {
            receipts.push(MaterialImportItemReceiptDto {
                source_path: raw.clone(),
                name,
                status: "failed".into(),
                target_path: None,
                size,
                message: format!("文件名无效：{e}"),
            });
            continue;
        }

        let desired = dir_pb.join(&name);
        if crate::paths::same_path(&src.to_string_lossy(), &desired.to_string_lossy()) {
            receipts.push(MaterialImportItemReceiptDto {
                source_path: raw.clone(),
                name,
                status: "skipped_identical".into(),
                target_path: Some(desired.to_string_lossy().into_owned()),
                size,
                message: "源文件已在目标位置，已跳过".into(),
            });
            continue;
        }

        let exists_at_dest = fs::symlink_metadata(&desired).is_ok();
        if exists_at_dest && !is_dir && conflict_policy != "keep_both" && files_have_identical_bytes(&src, &desired) {
            receipts.push(MaterialImportItemReceiptDto {
                source_path: raw.clone(),
                name,
                status: "skipped_identical".into(),
                target_path: Some(desired.to_string_lossy().into_owned()),
                size,
                message: "目标位置已有内容完全相同的文件（SHA-256 一致），已免重复复制".into(),
            });
            continue;
        }

        let final_dst = if exists_at_dest {
            match conflict_policy {
                "skip" => {
                    receipts.push(MaterialImportItemReceiptDto {
                        source_path: raw.clone(),
                        name,
                        status: "skipped_conflict".into(),
                        target_path: Some(desired.to_string_lossy().into_owned()),
                        size,
                        message: "目标位置已存在同名项，按所选策略已跳过".into(),
                    });
                    continue;
                }
                "overwrite" => {
                    let dst_meta = fs::symlink_metadata(&desired).ok();
                    if dst_meta.as_ref().is_some_and(is_symlink_or_reparse) {
                        receipts.push(MaterialImportItemReceiptDto {
                            source_path: raw.clone(),
                            name,
                            status: "failed".into(),
                            target_path: None,
                            size,
                            message: "目标位置为符号链接，拒绝覆盖写入".into(),
                        });
                        continue;
                    }
                    let dst_is_dir = dst_meta.as_ref().is_some_and(|m| m.is_dir());
                    if dst_is_dir || is_dir {
                        receipts.push(MaterialImportItemReceiptDto {
                            source_path: raw.clone(),
                            name,
                            status: "failed".into(),
                            target_path: None,
                            size,
                            message: "文件夹不支持直接覆盖，请改选保留两份或跳过".into(),
                        });
                        continue;
                    }
                    desired
                }
                _ => unique_target(&dir_pb, &name, "", !is_dir),
            }
        } else {
            desired
        };

        match copy_recursive(&src, &final_dst) {
            Ok(()) => {
                let dst_str = final_dst.to_string_lossy().into_owned();
                let renamed = final_dst.file_name() != src.file_name();
                receipts.push(MaterialImportItemReceiptDto {
                    source_path: raw.clone(),
                    name,
                    status: "copied".into(),
                    target_path: Some(dst_str),
                    size,
                    message: if renamed {
                        format!(
                            "已复制进项目（重名自动存为「{}」）",
                            final_dst.file_name().unwrap_or_default().to_string_lossy()
                        )
                    } else {
                        "已复制进项目".into()
                    },
                });
            }
            Err(e) => {
                receipts.push(MaterialImportItemReceiptDto {
                    source_path: raw.clone(),
                    name,
                    status: "failed".into(),
                    target_path: None,
                    size,
                    message: e,
                });
            }
        }
    }

    let mut updated_config: Option<ProjectConfigDto> = None;
    if !to_link.is_empty() {
        let cfg = update_config_at(&root_pb, |cfg| {
            let mut changed = false;
            for item in &to_link {
                if let Some(existing) = cfg
                    .resources
                    .iter_mut()
                    .find(|r| crate::paths::same_path(&r.path, &item.path))
                {
                    if !existing.readonly {
                        existing.readonly = true;
                        changed = true;
                    }
                } else {
                    cfg.resources.push(item.clone());
                    changed = true;
                }
            }
            Ok((changed, cfg.clone()))
        })?;
        updated_config = Some(cfg);
    }

    let succeeded_count = receipts
        .iter()
        .filter(|r| r.status == "copied" || r.status == "linked")
        .count();
    let skipped_count = receipts
        .iter()
        .filter(|r| r.status.starts_with("skipped_"))
        .count();
    let failed_count = receipts.iter().filter(|r| r.status == "failed").count();

    Ok(MaterialImportBatchResultDto {
        mode: normalized_mode.into(),
        items: receipts,
        succeeded_count,
        skipped_count,
        failed_count,
        config: updated_config,
    })
}

// ===== 外部引用可达性巡检、断链重定位与安全解除引用 =====

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalLinkStatusDto {
    pub path: String,
    pub name: String,
    pub title: String,
    pub kind: String,
    pub is_zotero: bool,
    pub exists: bool,
    pub size: u64,
    pub modified: Option<String>,
    pub broken_reason: Option<String>,
}

pub(crate) fn inspect_external_links_sync(
    project_root: &str,
) -> Result<Vec<ExternalLinkStatusDto>, String> {
    let root_exp = expand_tilde(project_root);
    let root_pb = PathBuf::from(&root_exp);
    // 严格遵守 R06「仅打开」零写盘：没有 .ccode/project.toml 时直接返回空列表，绝不建目录
    if !root_pb.join(".ccode").join("project.toml").is_file() {
        return Ok(Vec::new());
    }
    let cfg = read_config_at(&root_pb).config;
    let mut seen: Vec<String> = Vec::new();
    let mut out = Vec::new();

    for res in &cfg.resources {
        let raw = res.path.trim();
        if !is_abs_external_path(raw, &root_pb) {
            continue;
        }
        if seen.iter().any(|s| crate::paths::same_path(s, raw)) {
            continue;
        }
        seen.push(raw.to_string());

        let pb = PathBuf::from(raw);
        let file_name = pb
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| raw.to_string());
        let clean_title = res.name.trim();
        let title = if clean_title.is_empty() {
            file_name.clone()
        } else {
            clean_title.to_string()
        };
        let is_zotero = is_zotero_resource(raw, &res.note);

        match fs::metadata(&pb) {
            Ok(md) if md.is_file() => {
                crate::attach_grants::grant([&pb]);
                let modified = md
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| crate::util::iso_from_unix(d.as_secs()));
                out.push(ExternalLinkStatusDto {
                    path: raw.to_string(),
                    name: file_name,
                    title,
                    kind: res.kind.clone(),
                    is_zotero,
                    exists: true,
                    size: md.len(),
                    modified,
                    broken_reason: None,
                });
            }
            Ok(md) if md.is_dir() => {
                out.push(ExternalLinkStatusDto {
                    path: raw.to_string(),
                    name: file_name,
                    title,
                    kind: res.kind.clone(),
                    is_zotero,
                    exists: false,
                    size: 0,
                    modified: None,
                    broken_reason: Some("引用目标已变为文件夹而非文件".into()),
                });
            }
            Ok(_) => {
                out.push(ExternalLinkStatusDto {
                    path: raw.to_string(),
                    name: file_name,
                    title,
                    kind: res.kind.clone(),
                    is_zotero,
                    exists: false,
                    size: 0,
                    modified: None,
                    broken_reason: Some("引用目标不是普通文件".into()),
                });
            }
            Err(e) => {
                let reason = if e.kind() == std::io::ErrorKind::NotFound {
                    "原文件不存在、已被移走或所在磁盘离线".to_string()
                } else if e.kind() == std::io::ErrorKind::PermissionDenied {
                    "无权读取原文件（权限不足）".to_string()
                } else {
                    format!("无法访问原文件：{e}")
                };
                out.push(ExternalLinkStatusDto {
                    path: raw.to_string(),
                    name: file_name,
                    title,
                    kind: res.kind.clone(),
                    is_zotero,
                    exists: false,
                    size: 0,
                    modified: None,
                    broken_reason: Some(reason),
                });
            }
        }
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(out)
}

/// 解除外部只读引用：仅从 `.ccode/project.toml` 的 `[[resources]]` 移除该记录，**绝不触碰或修改原文件**。
pub(crate) fn unlink_external_resource_sync(
    project_root: &str,
    resource_path: &str,
) -> Result<bool, String> {
    let root_exp = expand_tilde(project_root);
    let root_pb = PathBuf::from(&root_exp);
    if !root_pb.join(".ccode").join("project.toml").is_file() {
        return Ok(false);
    }
    let target = resource_path.trim();
    if target.is_empty() {
        return Err("未指定要解除引用的路径".into());
    }
    update_config_at(&root_pb, |cfg| {
        let before = cfg.resources.len();
        cfg.resources
            .retain(|r| !crate::paths::same_path(r.path.trim(), target));
        let removed = cfg.resources.len() != before;
        Ok((removed, removed))
    })
}

/// 重新定位断开的外部引用：核验新文件存在且可读，仅更新 `.ccode/project.toml` 里的引用路径，不改动新旧原文件。
pub(crate) fn relocate_external_resource_sync(
    project_root: &str,
    old_path: &str,
    new_path: &str,
    require_grant: bool,
) -> Result<ExternalLinkStatusDto, String> {
    let root_exp = expand_tilde(project_root);
    let root_pb = PathBuf::from(&root_exp);
    if !root_pb.join(".ccode").join("project.toml").is_file() {
        return Err("当前目录没有项目配置文件（.ccode/project.toml），无法更新引用".into());
    }
    let old_trimmed = old_path.trim();
    let new_exp = expand_tilde(new_path.trim());
    let new_pb = PathBuf::from(&new_exp);
    let md = fs::metadata(&new_pb).map_err(|e| format!("无法访问新选择的原文件：{e}"))?;
    if !md.is_file() {
        return Err("所选新位置不是普通文件".into());
    }
    if require_grant
        && !lexical_in_root(&new_exp, project_root)
        && !crate::attach_grants::user_supplied(&new_pb)
    {
        return Err("所选新文件未经文件选择器授权，拒绝绑定".into());
    }
    let canon = crate::paths::canonicalize_plain(&new_pb)
        .map_err(|e| format!("解析新文件规范路径失败：{e}"))?;
    let canon_str = canon.to_string_lossy().into_owned();
    crate::attach_grants::grant([&canon]);

    update_config_at(&root_pb, |cfg| {
        if cfg
            .resources
            .iter()
            .any(|r| !crate::paths::same_path(&r.path, old_trimmed) && crate::paths::same_path(&r.path, &canon_str))
        {
            // 已存在指向同一新文件的引用：合并去重，移除旧断链
            let before = cfg.resources.len();
            cfg.resources
                .retain(|r| !crate::paths::same_path(&r.path, old_trimmed));
            return Ok((cfg.resources.len() != before, ()));
        }
        let Some(hit) = cfg
            .resources
            .iter_mut()
            .find(|r| crate::paths::same_path(&r.path, old_trimmed))
        else {
            return Err("项目配置中找不到要重新定位的原引用记录".into());
        };
        hit.path = canon_str.clone();
        hit.readonly = true;
        Ok((true, ()))
    })?;

    let all = inspect_external_links_sync(project_root)?;
    all.into_iter()
        .find(|item| crate::paths::same_path(&item.path, &canon_str))
        .ok_or_else(|| "新位置位于项目目录内部，已转为项目本地文件".into())
}

// ===== Tauri Commands =====

#[tauri::command]
pub async fn fs_create_file_with_content(
    root: String,
    dest_dir: String,
    name: String,
    content: String,
    conflict_policy: Option<String>,
) -> Result<String, String> {
    let policy = conflict_policy.unwrap_or_else(|| "reject".into());
    tauri::async_runtime::spawn_blocking(move || {
        create_file_with_content_sync(&root, &dest_dir, &name, &content, &policy)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fs_save_as_file(
    src_path: String,
    dest_dir: String,
    new_name: String,
    root: String,
    text_override: Option<String>,
    conflict_policy: Option<String>,
) -> Result<String, String> {
    let policy = conflict_policy.unwrap_or_else(|| "reject".into());
    tauri::async_runtime::spawn_blocking(move || {
        save_as_file_sync(
            &src_path,
            &dest_dir,
            &new_name,
            &root,
            text_override.as_deref(),
            &policy,
            true,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fs_inspect_import_sources(
    paths: Vec<String>,
    dest_dir: String,
    root: String,
) -> Result<Vec<MaterialImportPreviewItemDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        inspect_import_sources_sync(&paths, &dest_dir, &root, true)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fs_execute_material_import(
    paths: Vec<String>,
    mode: String,
    dest_dir: String,
    root: String,
    conflict_policy: Option<String>,
) -> Result<MaterialImportBatchResultDto, String> {
    let policy = conflict_policy.unwrap_or_else(|| "keep_both".into());
    tauri::async_runtime::spawn_blocking(move || {
        execute_material_import_sync(&paths, &mode, &dest_dir, &root, &policy, true)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fs_inspect_external_links(
    project_root: String,
) -> Result<Vec<ExternalLinkStatusDto>, String> {
    tauri::async_runtime::spawn_blocking(move || inspect_external_links_sync(&project_root))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn project_unlink_resource(
    project_root: String,
    resource_path: String,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        unlink_external_resource_sync(&project_root, &resource_path)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn project_relocate_resource(
    project_root: String,
    old_path: String,
    new_path: String,
) -> Result<ExternalLinkStatusDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        relocate_external_resource_sync(&project_root, &old_path, &new_path, true)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("ccode-r07-{tag}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn init_project_toml(root: &Path) {
        fs::create_dir_all(root.join(".ccode")).unwrap();
        fs::write(
            root.join(".ccode/project.toml"),
            format!("id = \"{}\"\n", uuid::Uuid::new_v4()),
        )
        .unwrap();
    }

    #[test]
    fn r07_v07a_create_md_csv_link_one_copy_one_and_reopen_consistent() {
        let proj = temp_dir("proj-v07a");
        let ext_dir = temp_dir("ext-v07a");
        init_project_toml(&proj);

        // 1. 从对话创建真实 Markdown 与 CSV
        let md_path = create_file_with_content_sync(
            proj.to_str().unwrap(),
            proj.join("notes").to_str().unwrap(),
            "discussion-summary.md",
            "# 表 2 条件核对\n\n- 催化剂负载不同\n",
            "reject",
        )
        .unwrap();
        let csv_path = create_file_with_content_sync(
            proj.to_str().unwrap(),
            proj.join("tables").to_str().unwrap(),
            "table-2.csv",
            "paper,catalyst,overpotential_mv\nPaperA,Co2B,128\nPaperB,NiMo,94\n",
            "reject",
        )
        .unwrap();
        assert!(Path::new(&md_path).is_file());
        assert!(Path::new(&csv_path).is_file());
        assert!(fs::read_to_string(&csv_path).unwrap().contains("PaperA,Co2B,128"));

        // 2. 准备两篇外部文献 PDF：引用一篇（paper-a.pdf），复制另一篇（paper-b.pdf）
        let paper_a = ext_dir.join("paper-a.pdf");
        let paper_b = ext_dir.join("paper-b.pdf");
        fs::write(&paper_a, b"%PDF-1.7\npaper-a-original-bytes\n%%EOF\n").unwrap();
        fs::write(&paper_b, b"%PDF-1.7\npaper-b-original-bytes\n%%EOF\n").unwrap();
        crate::attach_grants::grant([&paper_a, &paper_b]);

        let link_res = execute_material_import_sync(
            &[paper_a.to_string_lossy().into_owned()],
            "link",
            proj.to_str().unwrap(),
            proj.to_str().unwrap(),
            "skip",
            true,
        )
        .unwrap();
        assert_eq!(link_res.succeeded_count, 1);
        assert_eq!(link_res.items[0].status, "linked");
        assert!(!proj.join("paper-a.pdf").exists(), "只读引用不得在项目内复制文件");

        let copy_res = execute_material_import_sync(
            &[paper_b.to_string_lossy().into_owned()],
            "copy",
            proj.join("papers").to_str().unwrap(),
            proj.to_str().unwrap(),
            "keep_both",
            true,
        )
        .unwrap();
        assert_eq!(copy_res.succeeded_count, 1);
        assert_eq!(copy_res.items[0].status, "copied");
        assert!(proj.join("papers/paper-b.pdf").is_file(), "复制进项目必须在目标目录落盘副本");

        // 3. 模拟重开项目：重读本地目录与外部引用巡检，来源与计数完全一致
        let links_after_reopen = inspect_external_links_sync(proj.to_str().unwrap()).unwrap();
        assert_eq!(links_after_reopen.len(), 1);
        assert_eq!(links_after_reopen[0].name, "paper-a.pdf");
        assert!(links_after_reopen[0].exists);
        assert!(links_after_reopen[0].broken_reason.is_none());

        let local_papers: Vec<_> = fs::read_dir(proj.join("papers"))
            .unwrap()
            .flatten()
            .collect();
        assert_eq!(local_papers.len(), 1);
        assert_eq!(local_papers[0].file_name().to_string_lossy(), "paper-b.pdf");

        let _ = fs::remove_dir_all(&proj);
        let _ = fs::remove_dir_all(&ext_dir);
    }

    #[test]
    fn r07_v07b_rejects_fake_binary_handles_conflicts_partial_failures_broken_links_and_preserves_originals() {
        let proj = temp_dir("proj-v07b");
        let open_only = temp_dir("open-only-v07b");
        let ext_dir = temp_dir("ext-v07b");
        init_project_toml(&proj);

        // 1. 严禁创建伪二进制空文件，也严禁把纯文本另存为 .docx / .xlsx / .pdf
        for fake in ["draft.docx", "sheet.xlsx", "slides.pptx", "paper.pdf", "archive.zip"] {
            let err = create_file_with_content_sync(
                proj.to_str().unwrap(),
                proj.to_str().unwrap(),
                fake,
                "",
                "reject",
            )
            .unwrap_err();
            assert!(err.contains("二进制"), "必须拦截伪二进制 {fake}: {err}");
            assert!(!proj.join(fake).exists(), "拦截后磁盘不得残留空文件 {fake}");
        }

        let note_file = create_file_with_content_sync(
            proj.to_str().unwrap(),
            proj.to_str().unwrap(),
            "real-note.md",
            "# 真实笔记\n",
            "reject",
        )
        .unwrap();
        let fake_save_as_err = save_as_file_sync(
            &note_file,
            proj.to_str().unwrap(),
            "converted.docx",
            proj.to_str().unwrap(),
            Some("# 试图把纯文本塞进 docx"),
            "reject",
            true,
        )
        .unwrap_err();
        assert!(fake_save_as_err.contains("二进制"));
        assert!(!proj.join("converted.docx").exists());

        // 真实同后缀二进制模板另存允许字节级复制
        let real_pdf = ext_dir.join("template.pdf");
        let original_bytes = b"%PDF-1.7\nauthentic-bytes-never-mutated\n%%EOF\n";
        fs::write(&real_pdf, original_bytes).unwrap();
        crate::attach_grants::grant([&real_pdf]);
        let saved_pdf = save_as_file_sync(
            real_pdf.to_str().unwrap(),
            proj.to_str().unwrap(),
            "copied-from-template.pdf",
            proj.to_str().unwrap(),
            None,
            "reject",
            true,
        )
        .unwrap();
        assert_eq!(fs::read(&saved_pdf).unwrap(), original_bytes);

        // 2. 同名冲突与相同内容识别（skip / keep_both / same_content）
        let dup_same = ext_dir.join("copied-from-template.pdf");
        fs::write(&dup_same, original_bytes).unwrap();
        crate::attach_grants::grant([&dup_same]);
        let preview = inspect_import_sources_sync(
            &[dup_same.to_string_lossy().into_owned()],
            proj.to_str().unwrap(),
            proj.to_str().unwrap(),
            true,
        )
        .unwrap();
        assert_eq!(preview[0].conflict_kind, "same_content");

        let same_skip = execute_material_import_sync(
            &[dup_same.to_string_lossy().into_owned()],
            "copy",
            proj.to_str().unwrap(),
            proj.to_str().unwrap(),
            "skip",
            true,
        )
        .unwrap();
        assert_eq!(same_skip.items[0].status, "skipped_identical");

        // 不同内容同名：skip 不覆盖原目标；keep_both 产出带序号新副本
        fs::write(&dup_same, b"%PDF-1.7\ndifferent-version\n%%EOF\n").unwrap();
        let diff_skip = execute_material_import_sync(
            &[dup_same.to_string_lossy().into_owned()],
            "copy",
            proj.to_str().unwrap(),
            proj.to_str().unwrap(),
            "skip",
            true,
        )
        .unwrap();
        assert_eq!(diff_skip.items[0].status, "skipped_conflict");
        assert_eq!(fs::read(&saved_pdf).unwrap(), original_bytes, "跳过同名绝不改既有文件");

        let diff_keep = execute_material_import_sync(
            &[dup_same.to_string_lossy().into_owned()],
            "copy",
            proj.to_str().unwrap(),
            proj.to_str().unwrap(),
            "keep_both",
            true,
        )
        .unwrap();
        assert_eq!(diff_keep.items[0].status, "copied");
        assert!(proj.join("copied-from-template (1).pdf").is_file());
        assert_eq!(fs::read(&saved_pdf).unwrap(), original_bytes);

        // 3. 部分导入失败：1 个成功 + 1 个缺失文件 + 1 个未授权路径，返回逐项回执
        let ok_csv = ext_dir.join("batch-ok.csv");
        let ungranted_csv = ext_dir.join("ungranted.csv");
        let missing_csv = ext_dir.join("missing-file.csv");
        fs::write(&ok_csv, "a,b\n1,2\n").unwrap();
        fs::write(&ungranted_csv, "x,y\n3,4\n").unwrap();
        crate::attach_grants::grant([&ok_csv]);

        let batch = execute_material_import_sync(
            &[
                ok_csv.to_string_lossy().into_owned(),
                missing_csv.to_string_lossy().into_owned(),
                ungranted_csv.to_string_lossy().into_owned(),
            ],
            "copy",
            proj.to_str().unwrap(),
            proj.to_str().unwrap(),
            "keep_both",
            true,
        )
        .unwrap();
        assert_eq!(batch.succeeded_count, 1);
        assert_eq!(batch.failed_count, 2);
        assert_eq!(batch.items[0].status, "copied");
        assert_eq!(batch.items[1].status, "failed");
        assert_eq!(batch.items[2].status, "failed");

        // 4. 仅打开目录零写盘保护：inspect_external_links 不建 .ccode，link 明确拦截
        let empty_links = inspect_external_links_sync(open_only.to_str().unwrap()).unwrap();
        assert!(empty_links.is_empty());
        assert!(!open_only.join(".ccode").exists());
        let link_open_only_err = execute_material_import_sync(
            &[real_pdf.to_string_lossy().into_owned()],
            "link",
            open_only.to_str().unwrap(),
            open_only.to_str().unwrap(),
            "skip",
            true,
        )
        .unwrap_err();
        assert!(link_open_only_err.contains("仅打开"));
        assert!(!open_only.join(".ccode").exists());

        // 5. 断开的外链检测、重新定位与解除引用（全程绝不改动原件）
        let linked_orig = ext_dir.join("movable-ref.pdf");
        fs::write(&linked_orig, original_bytes).unwrap();
        crate::attach_grants::grant([&linked_orig]);
        execute_material_import_sync(
            &[linked_orig.to_string_lossy().into_owned()],
            "link",
            proj.to_str().unwrap(),
            proj.to_str().unwrap(),
            "skip",
            true,
        )
        .unwrap();

        // 模拟外部原文件移走 -> 巡检标为 broken
        let relocated_orig = ext_dir.join("moved-subdir").join("movable-ref-v2.pdf");
        fs::create_dir_all(relocated_orig.parent().unwrap()).unwrap();
        fs::rename(&linked_orig, &relocated_orig).unwrap();

        let broken_list = inspect_external_links_sync(proj.to_str().unwrap()).unwrap();
        assert_eq!(broken_list.len(), 1);
        assert!(!broken_list[0].exists);
        assert!(broken_list[0].broken_reason.as_deref().unwrap().contains("不存在"));

        // 重新定位到新位置
        crate::attach_grants::grant([&relocated_orig]);
        let fixed = relocate_external_resource_sync(
            proj.to_str().unwrap(),
            &broken_list[0].path,
            relocated_orig.to_str().unwrap(),
            true,
        )
        .unwrap();
        assert!(fixed.exists);
        assert!(fixed.broken_reason.is_none());
        assert_eq!(fs::read(&relocated_orig).unwrap(), original_bytes);

        // 解除引用：只移除 project.toml 条目，磁盘原件字节分毫不改
        let removed =
            unlink_external_resource_sync(proj.to_str().unwrap(), &fixed.path).unwrap();
        assert!(removed);
        assert!(
            inspect_external_links_sync(proj.to_str().unwrap())
                .unwrap()
                .is_empty()
        );
        assert!(relocated_orig.is_file(), "解除引用绝不能删除磁盘原文件");
        assert_eq!(
            fs::read(&relocated_orig).unwrap(),
            original_bytes,
            "解除引用绝不能修改磁盘原文件"
        );

        let _ = fs::remove_dir_all(&proj);
        let _ = fs::remove_dir_all(&open_only);
        let _ = fs::remove_dir_all(&ext_dir);
    }

    #[test]
    fn material_ops_blocks_symlink_or_junction_escape_out_of_project() {
        let base = std::env::temp_dir().join(format!("mesa-mat-sym-{}", uuid::Uuid::new_v4()));
        let proj = base.join("proj");
        let outside = base.join("outside");
        fs::create_dir_all(&proj).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret.txt"), "do-not-touch").unwrap();

        let escape_link = proj.join("escape-dir");
        let linked_ok = {
            #[cfg(windows)]
            {
                std::process::Command::new("cmd")
                    .args(["/C", "mklink", "/J"])
                    .arg(&escape_link)
                    .arg(&outside)
                    .output()
                    .is_ok_and(|o| o.status.success())
            }
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(&outside, &escape_link).is_ok()
            }
        };
        assert!(linked_ok, "应能在临时目录创建目录联结或符号链接");

        let err_create = create_file_with_content_sync(
            proj.to_str().unwrap(),
            escape_link.to_str().unwrap(),
            "pwn.md",
            "boom",
            "overwrite",
        )
        .unwrap_err();
        assert!(
            err_create.contains("符号链接") || err_create.contains("项目根目录"),
            "unexpected err: {err_create}"
        );
        assert!(!outside.join("pwn.md").exists());

        let src = proj.join("local.md");
        fs::write(&src, "safe").unwrap();
        let err_save = save_as_file_sync(
            src.to_str().unwrap(),
            escape_link.to_str().unwrap(),
            "secret.txt",
            proj.to_str().unwrap(),
            None,
            "overwrite",
            false,
        )
        .unwrap_err();
        assert!(
            err_save.contains("符号链接") || err_save.contains("项目根目录"),
            "unexpected err: {err_save}"
        );
        assert_eq!(fs::read_to_string(outside.join("secret.txt")).unwrap(), "do-not-touch");

        let _ = fs::remove_dir_all(&base);
    }
}
