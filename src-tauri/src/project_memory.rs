//! 项目知识仍是 Markdown；结构化块只记录人工确认、来源与替代关系，不自动采纳 Agent 结论。
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{fs, io::Read, path::Path};

pub mod lifecycle;
pub mod rule_usage;

const OPEN: &str = "<!-- mesa-memory:";
const CLOSE: &str = "<!-- /mesa-memory -->";
const LIMIT: u64 = 2 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryMeta {
    pub id: String,
    pub created_at: String,
    pub source_version: Option<String>,
    pub goal_name: String,
    pub state: String,
    pub replaces: Option<String>,
    pub reason: String,
    #[serde(default)]
    pub files: Vec<crate::projects::ContentFingerprint>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEntry {
    pub meta: MemoryMeta,
    pub text: String,
    pub stale_paths: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryDocument {
    pub revision: String,
    pub legacy_text: String,
    pub entries: Vec<MemoryEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default)]
    pub project_root: String,
    #[serde(default)]
    pub candidates: Vec<lifecycle::MemoryCandidate>,
    #[serde(default)]
    pub history_backups_count: usize,
    #[serde(default)]
    pub affected_artifacts: Vec<String>,
    #[serde(default)]
    pub affected_artifacts_truncated: bool,
    /// 最近一次保存时用的还是旧规则的成果（见 rule_usage）
    #[serde(default)]
    pub outdated_saves: Vec<rule_usage::OutdatedSaveDto>,
    #[serde(default)]
    pub outdated_saves_truncated: bool,
    /// 保存时没有记规则的成果数
    #[serde(default)]
    pub unrecorded_saves: usize,
}

pub(crate) fn revision(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

pub(crate) fn read_raw(root: &Path) -> Result<String, String> {
    let path = crate::projects::memory_path(root);
    if path.exists() {
        let actual = crate::paths::canonicalize_plain(&path).map_err(|e| e.to_string())?;
        let canonical_root = crate::paths::canonicalize_plain(root).map_err(|e| e.to_string())?;
        if !crate::paths::path_within_path(&actual, &canonical_root) {
            return Err("项目知识不能指向项目外".into());
        }
    }
    let mut file = match fs::File::open(&path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(String::new()),
        Err(e) => return Err(format!("读取项目知识失败：{e}")),
    };
    let mut bytes = Vec::new();
    (&mut file)
        .take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > LIMIT {
        return Err("项目知识超过 2 MB，请先拆分归档，不会按空知识继续".into());
    }
    String::from_utf8(bytes).map_err(|_| "项目知识不是 UTF-8 文本".into())
}

pub(crate) fn parse(text: &str) -> Result<MemoryDocument, String> {
    let mut entries = Vec::new();
    let mut legacy = String::new();
    let mut rest = text;
    while let Some(start) = rest.find(OPEN) {
        legacy.push_str(&rest[..start]);
        let block = &rest[start + OPEN.len()..];
        let end_meta = block.find(" -->").ok_or("项目知识条目头损坏")?;
        let meta: MemoryMeta = serde_json::from_str(&block[..end_meta])
            .map_err(|e| format!("项目知识条目损坏：{e}"))?;
        let body = &block[end_meta + 4..];
        let end = body.find(CLOSE).ok_or("项目知识条目未闭合")?;
        if !matches!(meta.state.as_str(), "active" | "superseded" | "revoked") {
            return Err("未知项目知识状态".into());
        }
        if entries
            .iter()
            .any(|entry: &MemoryEntry| entry.meta.id == meta.id)
        {
            return Err("项目知识存在重复身份".into());
        }
        entries.push(MemoryEntry {
            meta,
            text: body[..end].trim().into(),
            stale_paths: Vec::new(),
        });
        rest = &body[end + CLOSE.len()..];
    }
    legacy.push_str(rest);
    Ok(MemoryDocument {
        revision: revision(text),
        legacy_text: legacy.trim().into(),
        entries,
        ..Default::default()
    })
}

pub(crate) fn render(doc: &MemoryDocument) -> Result<String, String> {
    let mut text = doc.legacy_text.trim().to_string();
    for entry in &doc.entries {
        text.push_str(&format!(
            "\n\n{OPEN}{} -->\n{}\n{CLOSE}",
            serde_json::to_string(&entry.meta)
                .map_err(|e| e.to_string())?
                .replace("-->", "\\u002d\\u002d\\u003e"),
            entry.text
        ));
    }
    text.push('\n');
    if text.len() as u64 > LIMIT {
        return Err("项目知识超过 2 MB，未写入".into());
    }
    Ok(text)
}

pub(crate) fn validate_text(text: &str) -> Result<&str, String> {
    let text = text.trim();
    if text.is_empty() || text.len() > 32 * 1024 {
        return Err("知识内容不能为空且不得超过 32 KB".into());
    }
    if text.contains(OPEN) || text.contains(CLOSE) || text.contains("-->") {
        return Err("知识正文不能包含内部记录标记".into());
    }
    Ok(text)
}

pub(crate) fn hash_file(path: &Path) -> Result<String, String> {
    let mut input = fs::File::open(path).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = input.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    Ok(format!("{:x}", hash.finalize()))
}

pub(crate) fn read_at(root: &Path) -> Result<MemoryDocument, String> {
    let canonical =
        crate::paths::canonicalize_plain(root).map_err(|e| format!("项目知识目录无效：{e}"))?;
    let root = canonical.as_path();
    let mut doc = parse(&read_raw(root)?)?;
    let mut cached = std::collections::HashMap::<String, Option<String>>::new();
    let mut remaining = 64 * 1024 * 1024u64;
    for entry in doc.entries.iter_mut().rev() {
        if entry.meta.state != "active" {
            continue;
        }
        for file in &entry.meta.files {
            let valid = !Path::new(&file.path).is_absolute()
                && !file
                    .path
                    .split(['/', '\\'])
                    .any(|p| matches!(p, ".." | "." | ""));
            let path = root.join(&file.path);
            let within = valid
                && crate::paths::canonicalize_plain(&path)
                    .ok()
                    .is_some_and(|p| crate::paths::path_within_path(&p, root));
            let actual = cached.entry(file.path.clone()).or_insert_with(|| {
                let size = fs::metadata(&path).ok()?.len();
                if !within || size > 8 * 1024 * 1024 || size > remaining {
                    return None;
                }
                remaining -= size;
                hash_file(&path).ok()
            });
            let matches = file.sha256.is_some() && actual.as_ref() == file.sha256.as_ref();
            if !matches {
                entry.stale_paths.push(file.path.clone());
            }
        }
    }
    lifecycle::populate_doc_lifecycle_fields(root, &mut doc);
    Ok(doc)
}

/// 交给 AI 的项目知识一次只算一份（2026-11-08）：任务书、开对话的项目说明、目标冻结、项目助手、项目设置里的预览都用它，
/// 不再各截各的（原来任务书按 30 条、对话按 6000 字、项目助手全带）。只收仍有效、来源没变的条目；
/// 「已定 / 不做」排前（人明确拍过板的规矩最不能丢），其余在后，各自新的在前；按字数上限装，装不下的记 omitted；
/// 来源变了的只汇一句「待重新确认」，内容不给；旧知识原文用剩下的预算、最多 1200 字。
pub(crate) const AI_KNOWLEDGE_CHAR_CAP: usize = 6000;
const AI_LEGACY_CAP: usize = 1200;

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeIncludedItem {
    pub id: String,
    pub goal_name: String,
    pub text: String,
    pub source_version: Option<String>,
    pub reason: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeOmittedItem {
    pub id: String,
    pub goal_name: String,
    pub preview: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeStaleItem {
    pub id: String,
    pub goal_name: String,
    pub preview: String,
    pub stale_paths: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeForAi {
    /// 当前项目长期知识文件修订哈希（空文件也有确定值）
    pub revision: String,
    /// 一行一条，已带「已定：」「不做：」「「目标」验收时记下：」前缀；最后可能是「待重新确认」与旧知识原文两行
    pub lines: Vec<String>,
    /// 装进去的有效条目数
    pub included: usize,
    /// 仍有效、来源没变，但超出字数没带上的条目数
    pub omitted: usize,
    /// 没带上的那几条的 id（项目设置里在条目上标「没交给 AI」）
    pub omitted_ids: Vec<String>,
    /// 来源文件变了、等人重新确认的条目数
    pub stale: usize,
    /// 本次带入条目的结构化来源与版本明细
    pub included_items: Vec<KnowledgeIncludedItem>,
    /// 超出 6000 字上限被省略的具体条目摘要
    pub omitted_items: Vec<KnowledgeOmittedItem>,
    /// 来源变化待重新确认的具体条目摘要
    pub stale_items: Vec<KnowledgeStaleItem>,
}

fn short_preview(text: &str, max_chars: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let count = flat.chars().count();
    if count <= max_chars {
        flat
    } else {
        format!("{}…", flat.chars().take(max_chars).collect::<String>())
    }
}

fn knowledge_label(goal: &str) -> String {
    match goal {
        "已定" | "不做" => format!("{goal}："),
        "" | "人工维护" => String::new(),
        other => format!("「{other}」验收时记下："),
    }
}

pub(crate) fn knowledge_for_ai(doc: &MemoryDocument, cap: usize) -> KnowledgeForAi {
    let active: Vec<&MemoryEntry> = doc.entries.iter().filter(|e| e.meta.state == "active").collect();
    let stale: Vec<&MemoryEntry> = active.iter().copied().filter(|e| !e.stale_paths.is_empty()).collect();
    let mut fresh: Vec<&MemoryEntry> = active.iter().copied().filter(|e| e.stale_paths.is_empty()).collect();
    fresh.reverse(); // 新的在前
    // 稳定排序：已定 / 不做 在前，各组内保持新的在前
    fresh.sort_by_key(|e| !matches!(e.meta.goal_name.as_str(), "已定" | "不做"));
    let mut lines = Vec::new();
    let mut used = 0usize;
    let mut omitted_ids = Vec::new();
    let mut included_items = Vec::new();
    let mut omitted_items = Vec::new();
    for e in fresh {
        let body = e.text.split_whitespace().collect::<Vec<_>>().join(" ");
        if body.trim().is_empty() {
            continue;
        }
        let version_tail = match e.meta.source_version.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(sv) => format!("（来源版本：{sv}）"),
            None => String::new(),
        };
        let line = format!("{}{body}{version_tail}", knowledge_label(&e.meta.goal_name));
        let n = line.chars().count();
        if used + n > cap {
            omitted_ids.push(e.meta.id.clone());
            omitted_items.push(KnowledgeOmittedItem {
                id: e.meta.id.clone(),
                goal_name: e.meta.goal_name.clone(),
                preview: short_preview(&body, 48),
            });
            continue;
        }
        used += n;
        lines.push(line);
        included_items.push(KnowledgeIncludedItem {
            id: e.meta.id.clone(),
            goal_name: e.meta.goal_name.clone(),
            text: e.text.clone(),
            source_version: e.meta.source_version.clone(),
            reason: e.meta.reason.clone(),
            created_at: e.meta.created_at.clone(),
        });
    }
    let included = lines.len();
    let stale_items: Vec<KnowledgeStaleItem> = stale
        .iter()
        .map(|e| KnowledgeStaleItem {
            id: e.meta.id.clone(),
            goal_name: e.meta.goal_name.clone(),
            preview: short_preview(&e.text, 48),
            stale_paths: e.stale_paths.clone(),
        })
        .collect();
    if !stale.is_empty() {
        let ids: Vec<&str> = stale.iter().map(|e| e.meta.id.as_str()).collect();
        lines.push(format!(
            "待重新确认：另有 {} 条知识的来源文件已变化（{}），不得沿用为当前结论；要用先请人在项目设置「项目长期知识」里重新确认。",
            stale.len(),
            ids.join("、")
        ));
    }
    let legacy = doc.legacy_text.split_whitespace().collect::<Vec<_>>().join(" ");
    let room = cap.saturating_sub(used).min(AI_LEGACY_CAP);
    if !legacy.is_empty() && room > 0 {
        let cut: String = legacy.chars().take(room).collect();
        let tail = if legacy.chars().count() > room { "…（较长，已截断）" } else { "" };
        lines.push(format!("旧知识原文（没有逐条确认过，和上面冲突时以上面为准）：{cut}{tail}"));
    }
    KnowledgeForAi {
        revision: doc.revision.clone(),
        lines,
        included,
        omitted: omitted_ids.len(),
        omitted_ids,
        stale: stale.len(),
        included_items,
        omitted_items,
        stale_items,
    }
}

pub(crate) fn context_at(root: &Path) -> Result<String, String> {
    let doc = read_at(root)?;
    Ok(knowledge_for_ai(&doc, AI_KNOWLEDGE_CHAR_CAP)
        .lines
        .iter()
        .map(|l| format!("- {l}"))
        .collect::<Vec<_>>()
        .join("\n"))
}

pub(crate) fn write_at(root: &Path, before: &str, doc: &MemoryDocument) -> Result<(), String> {
    let text = render(doc)?;
    if !before.is_empty() {
        let backup = root
            .join(".ccode/memory-history")
            .join(format!("{}.md", revision(before)));
        if !backup.exists() {
            crate::profiles::atomic_write(&backup, before)?;
        }
    }
    if read_raw(root)? != before {
        return Err("项目知识在保存期间被外部修改，未覆盖，请重新读取".into());
    }
    crate::profiles::atomic_write(&crate::projects::memory_path(root), &text)
}

pub(crate) fn append_confirmed(
    root: &Path,
    goal: &str,
    text: &str,
    version: Option<&str>,
) -> Result<(), String> {
    append_entry(root, goal, text, version, "验收时人工确认")
}

/// 手机工作台等经人点击确认后记入「已定」长期项目知识
pub(crate) fn add_project_rule(root: &Path, text: &str, source_note: &str) -> Result<(), String> {
    append_entry(root, "已定", text, None, source_note)
}

/// 人工请求「以后同类照此办」：同一个问题已经记过（还有效的「已定 / 不做」、正文以「问题 → 」开头）就把旧的标成被替换、新的接上，
/// 不叠两条互相矛盾的（2026-11-03 自查：改答后旧答案还留在任务书「以前定过的事」里）
pub(crate) fn record_human_decision(root: &Path, kind: &str, question: &str, answer: &str) -> Result<(), String> {
    if !matches!(kind, "已定" | "不做") {
        return Err("只能记为「已定」或「不做」".into());
    }
    let prefix = format!("{} → ", question.trim());
    let full = format!("{prefix}{}", answer.trim());
    let text = validate_text(&full)?.to_string();
    fs::create_dir_all(root.join(".ccode")).map_err(|e| e.to_string())?;
    let _lock = crate::storage::lock_at(&root.join(".ccode/memory.lock"))?;
    let before = read_raw(root)?;
    let mut doc = parse(&before)?;
    let mut replaces = None;
    for e in doc.entries.iter_mut() {
        if e.meta.state == "active" && matches!(e.meta.goal_name.as_str(), "已定" | "不做") && e.text.starts_with(&prefix) {
            if e.text == text && e.meta.goal_name == kind {
                return Ok(());
            }
            e.meta.state = "superseded".into();
            replaces = Some(e.meta.id.clone());
        }
    }
    doc.entries.push(MemoryEntry {
        meta: MemoryMeta {
            id: uuid::Uuid::new_v4().to_string(),
            created_at: crate::sessions::now_iso(),
            source_version: None,
            goal_name: kind.into(),
            state: "active".into(),
            replaces,
            reason: "人工请求里由人选定".into(),
            files: Vec::new(),
        },
        text,
        stale_paths: Vec::new(),
    });
    write_at(root, &before, &doc)
}

fn append_entry(
    root: &Path,
    goal: &str,
    text: &str,
    version: Option<&str>,
    reason: &str,
) -> Result<(), String> {
    if text.trim().is_empty() {
        return Ok(());
    }
    let text = validate_text(text)?;
    if goal.contains("-->") || version.is_some_and(|v| v.contains("-->")) {
        return Err("知识来源包含内部结束标记".into());
    }
    fs::create_dir_all(root.join(".ccode")).map_err(|e| e.to_string())?;
    let _lock = crate::storage::lock_at(&root.join(".ccode/memory.lock"))?;
    let before = read_raw(root)?;
    let mut doc = parse(&before)?;
    if let Some(version) = version {
        if doc
            .entries
            .iter()
            .any(|e| e.meta.source_version.as_deref() == Some(version) && e.text == text)
            || before.contains(&format!("<!-- mesa-run:{version} -->"))
        {
            return Ok(());
        }
    }
    let files = crate::projects::read_acceptance_log_at(root)
        .into_iter()
        .rev()
        .find(|e| Some(e.version_id.as_str()) == version && e.note.trim() == text)
        .map(|e| e.content_fingerprints)
        .unwrap_or_default();
    doc.entries.push(MemoryEntry {
        meta: MemoryMeta {
            id: uuid::Uuid::new_v4().to_string(),
            created_at: crate::sessions::now_iso(),
            source_version: version.map(str::to_owned),
            goal_name: goal.into(),
            state: "active".into(),
            replaces: None,
            reason: reason.into(),
            files,
        },
        text: text.into(),
        stale_paths: Vec::new(),
    });
    write_at(root, &before, &doc)
}

pub(crate) fn update_at(
    root: &Path,
    expected: &str,
    id: Option<&str>,
    action: &str,
    text: &str,
    reason: &str,
) -> Result<MemoryDocument, String> {
    fs::create_dir_all(root.join(".ccode")).map_err(|e| e.to_string())?;
    let _lock = crate::storage::lock_at(&root.join(".ccode/memory.lock"))?;
    let before = read_raw(root)?;
    if revision(&before) != expected {
        return Err("项目知识已被修改，请重新读取后再确认".into());
    }
    let mut doc = parse(&before)?;
    if !matches!(action, "add" | "replace" | "revoke" | "archive_legacy") {
        return Err("未知知识操作".into());
    }
    validate_text(reason).map_err(|_| "请填写有效的确认或作废依据（不含内部标记）")?;
    if action == "archive_legacy" {
        if doc.legacy_text.is_empty() {
            return Err("没有旧知识需要停用".into());
        }
        let legacy = std::mem::take(&mut doc.legacy_text);
        doc.entries.push(MemoryEntry {
            meta: MemoryMeta {
                id: uuid::Uuid::new_v4().to_string(),
                created_at: crate::sessions::now_iso(),
                source_version: None,
                goal_name: "旧知识归档".into(),
                state: "revoked".into(),
                replaces: None,
                reason: reason.trim().into(),
                files: Vec::new(),
            },
            text: legacy,
            stale_paths: Vec::new(),
        });
        write_at(root, &before, &doc)?;
        return read_at(root);
    }
    if action != "revoke" {
        validate_text(text)?;
    }
    let mut rebound_files = Vec::new();
    // 修订保留原分类（2026-11-06：改一条「已定」以前会变成「人工维护」，任务书里的分类就丢了）；新加的是人工维护
    let mut goal_name = "人工维护".to_string();
    if action == "replace" {
        let old = doc
            .entries
            .iter()
            .find(|e| Some(e.meta.id.as_str()) == id && e.meta.state == "active")
            .ok_or("知识条目不存在或已失效")?;
        if !old.meta.goal_name.trim().is_empty() {
            goal_name = old.meta.goal_name.clone();
        }
        let root_canon = crate::paths::canonicalize_plain(root).map_err(|e| e.to_string())?;
        for file in &old.meta.files {
            let path = crate::paths::canonicalize_plain(&root.join(&file.path))
                .map_err(|e| format!("来源 {} 无法确认：{e}", file.path))?;
            let size = fs::metadata(&path).map_err(|e| e.to_string())?.len();
            if !crate::paths::path_within_path(&path, &root_canon) || size > 8 * 1024 * 1024 {
                return Err(format!(
                    "来源 {} 不在项目内或超过确认预算，请另建明确注明依据的人工知识",
                    file.path
                ));
            }
            rebound_files.push(crate::projects::ContentFingerprint {
                path: file.path.clone(),
                size,
                sha256: Some(hash_file(&path)?),
            });
        }
    }
    if action != "add" {
        let old = doc
            .entries
            .iter_mut()
            .find(|e| Some(e.meta.id.as_str()) == id && e.meta.state == "active")
            .ok_or("知识条目不存在或已失效")?;
        old.meta.state = if action == "revoke" {
            "revoked"
        } else {
            "superseded"
        }
        .into();
        old.meta.reason = reason.trim().into();
    }
    if action != "revoke" {
        doc.entries.push(MemoryEntry {
            meta: MemoryMeta {
                id: uuid::Uuid::new_v4().to_string(),
                created_at: crate::sessions::now_iso(),
                source_version: None,
                goal_name,
                state: "active".into(),
                replaces: id.map(str::to_owned),
                reason: reason.trim().into(),
                files: rebound_files,
            },
            text: text.trim().into(),
            stale_paths: Vec::new(),
        });
    }
    write_at(root, &before, &doc)?;
    read_at(root)
}

#[tauri::command]
pub async fn project_memory_read(path: String) -> Result<MemoryDocument, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = lifecycle::resolve_memory_project_root(Path::new(
            &crate::sessions::expand_tilde(&path),
        ))?;
        read_at(&root)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 项目知识交给 AI 的那一份（任务书、项目助手、项目设置预览共用，口径同 context_at）
#[tauri::command]
pub async fn project_memory_for_ai(path: String) -> Result<KnowledgeForAi, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = lifecycle::resolve_memory_project_root(Path::new(
            &crate::sessions::expand_tilde(&path),
        ))?;
        Ok(knowledge_for_ai(&read_at(&root)?, AI_KNOWLEDGE_CHAR_CAP))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn project_memory_update(
    path: String,
    expected_revision: String,
    id: Option<String>,
    action: String,
    text: String,
    reason: String,
) -> Result<MemoryDocument, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = lifecycle::resolve_memory_project_root(Path::new(
            &crate::sessions::expand_tilde(&path),
        ))?;
        update_at(
            &root,
            &expected_revision,
            id.as_deref(),
            &action,
            &text,
            &reason,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changed_evidence_excludes_a_previously_confirmed_conclusion() {
        let root =
            std::env::temp_dir().join(format!("mesa-memory-evidence-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("report.md"), "v1").unwrap();
        let fact = crate::projects::AcceptanceLogEntry {
            goal_id: "goal".into(),
            run_id: "run".into(),
            version_id: "run:1".into(),
            note: "结论甲".into(),
            content_fingerprints: vec![crate::projects::ContentFingerprint {
                path: "report.md".into(),
                size: 2,
                sha256: Some(hash_file(&root.join("report.md")).unwrap()),
            }],
            ..Default::default()
        };
        crate::review_contract::commit_fact(&root, &fact).unwrap();
        append_confirmed(&root, "目标", "结论甲", Some("run:1")).unwrap();
        assert!(context_at(&root).unwrap().contains("结论甲"));
        fs::write(root.join("report.md"), "v2").unwrap();
        let context = context_at(&root).unwrap();
        assert!(!context.contains("结论甲"));
        assert!(context.contains("待重新确认"));
        assert_eq!(
            read_at(&root).unwrap().entries[0].stale_paths,
            vec!["report.md"]
        );
        let stale = read_at(&root).unwrap();
        let fresh = update_at(
            &root,
            &stale.revision,
            Some(&stale.entries[0].meta.id),
            "replace",
            "结论乙",
            "依据 v2 重新确认",
        )
        .unwrap();
        assert!(fresh.entries.last().unwrap().stale_paths.is_empty());
        assert!(context_at(&root).unwrap().contains("结论乙"));
        fs::write(root.join("report.md"), "v3").unwrap();
        assert!(
            !context_at(&root).unwrap().contains("结论乙"),
            "重新确认仍须跟踪来源，不能丢掉依据链接"
        );
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn knowledge_for_ai_puts_decisions_first_and_caps_by_chars() {
        let entry = |id: &str, goal: &str, text: &str, stale: bool| MemoryEntry {
            meta: MemoryMeta {
                id: id.into(),
                created_at: String::new(),
                source_version: None,
                goal_name: goal.into(),
                state: "active".into(),
                replaces: None,
                reason: String::new(),
                files: Vec::new(),
            },
            text: text.into(),
            stale_paths: if stale { vec!["a.md".into()] } else { Vec::new() },
        };
        let doc = MemoryDocument {
            revision: String::new(),
            legacy_text: "旧笔记".into(),
            entries: vec![
                entry("m1", "不做", "不用方法 X", false),
                entry("m2", "人工维护", "图上画原始数据点", false),
                entry("m3", "综述", "精读只读开放全文", true),
                entry("m4", "已定", "组会讲 15 分钟", false),
            ],
            ..Default::default()
        };
        let k = knowledge_for_ai(&doc, AI_KNOWLEDGE_CHAR_CAP);
        // 已定 / 不做 在前（各自新的在前），手写的在后；来源变了的只汇一句
        assert_eq!(k.lines[0], "已定：组会讲 15 分钟");
        assert_eq!(k.lines[1], "不做：不用方法 X");
        assert_eq!(k.lines[2], "图上画原始数据点");
        assert!(k.lines[3].starts_with("待重新确认：另有 1 条") && !k.lines[3].contains("开放全文"));
        assert!(k.lines[4].contains("旧笔记"));
        assert_eq!((k.included, k.omitted, k.stale), (3, 0, 1));
        // 上限装不下的记 omitted，最早定下的「不做」不会被挤掉
        let small = knowledge_for_ai(&doc, 21);
        assert_eq!(small.lines[..2], ["已定：组会讲 15 分钟".to_string(), "不做：不用方法 X".to_string()]);
        assert_eq!((small.omitted, small.omitted_ids.as_slice()), (1, ["m2".to_string()].as_slice()));
    }

    #[test]
    fn confirmed_memory_is_versioned_and_never_silently_revived() {
        let root = std::env::temp_dir().join(format!("mesa-memory-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join(".ccode")).unwrap();
        fs::write(crate::projects::memory_path(&root), "旧的手工笔记\n").unwrap();
        append_confirmed(&root, "目标", "旧结论", Some("run:1")).unwrap();
        append_confirmed(&root, "目标", "旧结论", Some("run:1")).unwrap();
        let doc = read_at(&root).unwrap();
        assert_eq!(doc.entries.len(), 1);
        let next = update_at(
            &root,
            &doc.revision,
            Some(&doc.entries[0].meta.id),
            "replace",
            "修正结论",
            "发现新证据",
        )
        .unwrap();
        assert!(update_at(&root, &doc.revision, None, "add", "失配", "旧窗口").is_err());
        let context = context_at(&root).unwrap();
        assert!(
            context.contains("修正结论")
                && !context.contains("旧结论")
                && context.contains("旧的手工笔记")
        );
        let newest = next.entries.last().unwrap();
        update_at(
            &root,
            &next.revision,
            Some(&newest.meta.id),
            "revoke",
            "",
            "不再成立",
        )
        .unwrap();
        assert!(!context_at(&root).unwrap().contains("修正结论"));
        let doc = read_at(&root).unwrap();
        update_at(
            &root,
            &doc.revision,
            None,
            "archive_legacy",
            "",
            "停用旧笔记",
        )
        .unwrap();
        assert!(!context_at(&root).unwrap().contains("旧的手工笔记"));
        assert!(
            read_raw(&root).unwrap().contains("旧的手工笔记"),
            "停用不是删除旧内容"
        );
        assert!(root.join(".ccode/memory-history").is_dir());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn damaged_memory_is_not_treated_as_empty() {
        let root = std::env::temp_dir().join(format!("mesa-memory-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(crate::projects::memory_path(&root)).unwrap();
        assert!(append_confirmed(&root, "目标", "结论", None).is_err());
        assert!(parse("<!-- mesa-memory:broken --> x").is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn record_human_decision_replaces_same_question_instead_of_stacking() {
        let root = std::env::temp_dir().join(format!("mesa-memory-decide-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        record_human_decision(&root, "已定", "年份下限", "A（2021 起）").unwrap();
        record_human_decision(&root, "已定", "年份下限", "A（2021 起）").unwrap();
        let doc = read_at(&root).unwrap();
        assert_eq!(doc.entries.iter().filter(|e| e.meta.state == "active").count(), 1, "同样的答案不重复记");
        // 改答：旧的标成被替换，新的接上
        record_human_decision(&root, "已定", "年份下限", "B（2015 起）").unwrap();
        record_human_decision(&root, "不做", "别的问题", "不扩到综述").unwrap();
        let doc = read_at(&root).unwrap();
        let active: Vec<&str> = doc.entries.iter().filter(|e| e.meta.state == "active").map(|e| e.text.as_str()).collect();
        assert_eq!(active, ["年份下限 → B（2015 起）", "别的问题 → 不扩到综述"]);
        let new = doc.entries.iter().find(|e| e.text.ends_with("B（2015 起）")).unwrap();
        let old = doc.entries.iter().find(|e| e.text.ends_with("A（2021 起）")).unwrap();
        assert_eq!((old.meta.state.as_str(), new.meta.replaces.as_deref()), ("superseded", Some(old.meta.id.as_str())));
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn replacing_an_entry_keeps_its_category() {
        let root = std::env::temp_dir().join(format!("mesa-memory-keep-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        record_human_decision(&root, "不做", "预印本", "不收").unwrap();
        let doc = read_at(&root).unwrap();
        let id = doc.entries[0].meta.id.clone();
        let doc = update_at(&root, &doc.revision, Some(&id), "replace", "预印本 → 不收（含 ChemRxiv）", "补上 ChemRxiv").unwrap();
        let active: Vec<(&str, &str)> = doc
            .entries
            .iter()
            .filter(|e| e.meta.state == "active")
            .map(|e| (e.meta.goal_name.as_str(), e.text.as_str()))
            .collect();
        assert_eq!(active, [("不做", "预印本 → 不收（含 ChemRxiv）")], "改过仍是「不做」");
        let doc = update_at(&root, &doc.revision, None, "add", "课题组电解池用 H 型", "组会确认").unwrap();
        assert!(doc.entries.iter().any(|e| e.meta.goal_name == "人工维护" && e.text == "课题组电解池用 H 型"));
        fs::remove_dir_all(&root).ok();
    }
}
