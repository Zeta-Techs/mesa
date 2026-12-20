use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
};

use crate::{paths, projects, sessions, storage, task_drafts::ensure_no_symlink_along};

const LEDGER: &str = ".ccode/local/outline-claim-decisions.json";
const OUTLINE: &str = "outline.md";
const NOTES: &str = "notes/index.json";
const INCLUDED: &str = "papers/included.json";
const MAX_BYTES: u64 = 1024 * 1024;
const MAX_LEDGER_BYTES: u64 = 16 * MAX_BYTES;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutlineDecisionAction {
    PreserveDisagreement,
    NarrowClaim,
    RequestFulltext,
    RewriteManually,
    Approve,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutlineDecisionDto {
    pub action: OutlineDecisionAction,
    pub decided_at: String,
    /// 确认论断时核验过的配对 PDF 磁盘摘要（读盘时复验，防止仅替换/删除 PDF 而沿用旧裁决）
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub pdf_digests: BTreeMap<String, String>,
}

type OutlineDecisions = BTreeMap<String, OutlineDecisionDto>;

fn scope(project_root: &str, outline_root: &str) -> Result<(PathBuf, PathBuf), String> {
    let project =
        projects::ensure_task_project_root(Path::new(&sessions::expand_tilde(project_root)))?;
    let outline = paths::canonicalize_plain(Path::new(&sessions::expand_tilde(outline_root)))
        .map_err(|_| "大纲来源文件夹无法读取")?;
    let project_path = project.to_string_lossy();
    let outline_path = outline.to_string_lossy();
    if !paths::same_path(&project_path, &outline_path) {
        let conn = crate::workspaces::db()?;
        let registered = crate::workspaces::query_workspaces(&conn)?
            .iter()
            .any(|workspace| {
                workspace.status == "active"
                    && paths::same_path_canonical(&workspace.worktree_path, &outline_path)
                    && paths::same_path_canonical(
                        &crate::workspaces::live_repo_in(Some(&conn), workspace).to_string_lossy(),
                        &project_path,
                    )
            });
        if !registered {
            return Err("大纲来源不属于本项目的活跃工作副本".into());
        }
        crate::workspaces::gitdir_matches_repo(&outline, &project)?;
    }
    Ok((project, outline))
}

fn is_digest(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn verify_outline(root: &Path, revision: &str) -> Result<String, String> {
    ensure_no_symlink_along(root, OUTLINE)?;
    let file = fs::File::open(root.join(OUTLINE)).map_err(|_| "大纲无法读取")?;
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "大纲读取失败")?;
    if bytes.len() as u64 > MAX_BYTES
        || !crate::util::sha256_hex(&bytes).eq_ignore_ascii_case(revision)
    {
        return Err("大纲版本已变化或超出读取上限，请重新核对后裁决".into());
    }
    String::from_utf8(bytes).map_err(|_| "大纲不是可核对的 UTF-8 文本".into())
}

fn statement_text(mut text: &str) -> String {
    let mut plain = String::new();
    while let Some((before, tail)) = text.split_once('[') {
        plain.push_str(before);
        let Some((contents, after)) = tail.split_once(']') else {
            plain.push('[');
            text = tail;
            break;
        };
        if !contents.contains('@') {
            plain.push('[');
            plain.push_str(contents);
            plain.push(']');
        }
        text = after;
    }
    plain.push_str(text);
    plain
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn claim_label(text: &str) -> &str {
    text.split(|ch: char| !ch.is_ascii_alphanumeric() && ch != '_')
        .find(|word| {
            word.get(..1)
                .is_some_and(|first| first.eq_ignore_ascii_case("c"))
                && word.len() > 1
                && word.as_bytes()[1..].iter().all(u8::is_ascii_digit)
        })
        .unwrap_or_default()
}

fn claim_definition(line: &str) -> Option<(&str, &str)> {
    let line = line.trim_start();
    let line = line
        .strip_prefix('-')
        .or_else(|| line.strip_prefix('*').filter(|tail| !tail.starts_with('*')))
        .map(str::trim_start)
        .unwrap_or(line);
    let line = line.strip_prefix("**").unwrap_or(line);
    let line = line
        .strip_prefix("论断")
        .map(str::trim_start)
        .unwrap_or(line);
    let (label, statement) = line.split_once([':', '：', '.', '、'])?;
    let label = label.strip_suffix("**").unwrap_or(label);
    (!label.is_empty() && claim_label(label) == label).then_some((label, statement.trim()))
}

fn includes_any(text: &str, values: &[&str]) -> bool {
    let text = text.to_lowercase();
    values.iter().any(|value| text.contains(value))
}

#[derive(Clone, Copy, Default)]
struct EvidenceRow<'a> {
    relation: &'a str,
    condition: &'a str,
    location: &'a str,
    dataset: &'a str,
}

fn claim_citations<'a>(
    text: &'a str,
    line: usize,
    statement: &str,
) -> BTreeMap<String, EvidenceRow<'a>> {
    let mut fenced = false;
    let lines: Vec<_> = text
        .lines()
        .enumerate()
        .filter_map(|(index, line)| {
            let clean = line.trim_start().as_bytes();
            if clean.starts_with(&[96; 3]) || clean.starts_with(b"~~~") {
                fenced = !fenced;
                return None;
            }
            (!fenced).then_some((index + 1, line))
        })
        .collect();
    let Some((_, selected)) = lines.iter().find(|(number, _)| *number == line) else {
        return BTreeMap::new();
    };
    let definition = claim_definition(selected).filter(|(_, raw)| statement_text(raw) == statement);
    let citations_by_line = crate::sci_diff::markdown_citation_lines(text);
    let citations_at = |number: usize, raw: &str| {
        let mut keys = crate::citation::extract_cite_keys(raw);
        keys.extend(
            citations_by_line
                .range((number, String::new())..(number + 1, String::new()))
                .filter(|(_, key)| {
                    key.as_bytes().windows(4).any(|digits| {
                        matches!(&digits[..2], b"18" | b"19" | b"20")
                            && digits[2..].iter().all(u8::is_ascii_digit)
                    })
                })
                .map(|(_, key)| key.clone()),
        );
        keys
    };
    let mut matching_rows = BTreeMap::new();
    let mut header: Vec<&str> = Vec::new();
    let mut matrix_section = false;
    let mut rows = Vec::new();
    for &(number, raw) in &lines {
        let raw = raw.trim();
        if raw.starts_with('#') && raw.trim_start_matches('#').starts_with(char::is_whitespace) {
            matrix_section = includes_any(raw, &["证据综合", "证据矩阵", "evidence"]);
        }
        if !raw.starts_with('|') {
            header.clear();
            continue;
        }
        let body = raw.strip_prefix('|').unwrap_or(raw);
        let body = body.strip_suffix('|').unwrap_or(body);
        let mut start = 0;
        let mut row = Vec::new();
        for (index, _) in body.match_indices('|') {
            if index == 0 || body.as_bytes()[index - 1] != b'\\' {
                row.push(body[start..index].trim());
                start = index + 1;
            }
        }
        row.push(body[start..].trim());
        if row.iter().all(|cell| {
            let dashes = cell.trim_matches(':');
            dashes.len() >= 2 && dashes.bytes().all(|byte| byte == b'-')
        }) {
            continue;
        }
        if header.is_empty() {
            header = row;
            continue;
        }
        if !matrix_section
            && !header
                .iter()
                .any(|cell| includes_any(cell, &["原文位置", "分歧", "支持强度", "证据关系"]))
        {
            continue;
        }
        let pick = |predicate: fn(&str) -> bool| {
            header
                .iter()
                .position(|cell| predicate(cell))
                .and_then(|index| row.get(index))
                .copied()
                .unwrap_or_default()
        };
        let label = claim_label(pick(|cell| {
            includes_any(cell, &["论断编号", "论断id", "主张编号", "claim id"]) || cell == "论断"
        }));
        let raw_statement = pick(|cell| {
            matches!(cell, "主张" | "拟写主张")
                || includes_any(cell, &["论断文本", "论断内容", "statement"])
        });
        let question = pick(|cell| {
            cell == "问题" || includes_any(cell, &["研究问题", "核心问题", "question"])
        });
        let evidence = EvidenceRow {
            relation: pick(|cell| includes_any(cell, &["关系", "分歧", "支持强度", "relation"])),
            condition: pick(|cell| {
                cell == "设计" || includes_any(cell, &["条件", "研究对象", "实验设计"])
            }),
            location: pick(|cell| includes_any(cell, &["原文位置", "页码", "定位"])),
            dataset: pick(|cell| includes_any(cell, &["数据集", "dataset"])),
        };
        rows.push((number, raw, label, raw_statement, question, evidence));
    }
    let selected_questions: BTreeSet<_> = rows
        .iter()
        .filter_map(|(number, _, label, raw, question, _)| {
            if let Some((defined_label, defined_statement)) = definition {
                if label.eq_ignore_ascii_case(defined_label)
                    && (raw.is_empty() || *raw == defined_statement)
                {
                    return Some((*label, *question));
                }
            } else if *number == line && !raw.is_empty() && statement_text(raw) == statement {
                return Some((*label, *question));
            }
            None
        })
        .collect();
    // 一个定位行不能替多组问题签字。正文论断或证据表存在歧义时，需先整理大纲。
    if selected_questions.len() > 1 {
        return BTreeMap::new();
    }
    for (number, raw, label, row_statement, question, evidence) in rows {
        let matches = selected_questions
            .iter()
            .any(|(id, topic)| id.eq_ignore_ascii_case(label) && *topic == question)
            && if let Some((_, defined_statement)) = definition {
                row_statement.is_empty() || row_statement == defined_statement
            } else {
                row_statement.is_empty() || statement_text(row_statement) == statement
            };
        if matches {
            for key in citations_at(number, raw) {
                matching_rows.entry(key).or_insert(evidence);
            }
        }
    }
    if matching_rows.is_empty() && definition.is_some() {
        for key in citations_at(line, selected) {
            matching_rows.insert(key, EvidenceRow::default());
        }
    }
    matching_rows
}

fn read_rows(root: &Path, rel: &str) -> Result<Option<Vec<Value>>, String> {
    ensure_no_symlink_along(root, rel)?;
    let path = root.join(rel);
    match fs::symlink_metadata(&path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Ok(meta) if meta.is_file() && meta.len() <= MAX_LEDGER_BYTES => {}
        _ => return Err(format!("无法核对证据台账 {rel}")),
    }
    let invalid = || format!("无法核对证据台账 {rel}");
    let mut bytes = Vec::new();
    fs::File::open(path)
        .map_err(|_| invalid())?
        .take(MAX_LEDGER_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| invalid())?;
    if bytes.len() as u64 > MAX_LEDGER_BYTES {
        return Err(invalid());
    }
    let value: Value =
        serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))
            .map_err(|_| invalid())?;
    let rows = value
        .as_array()
        .or_else(|| {
            ["records", "items", "notes", "papers", "entries"]
                .iter()
                .find_map(|key| value.get(key)?.as_array())
        })
        .ok_or_else(invalid)?;
    Ok(Some(
        rows.iter().filter(|row| row.is_object()).cloned().collect(),
    ))
}

fn field(row: &Value, keys: &[&str]) -> String {
    keys.iter()
        .find_map(|key| match row.get(key)? {
            Value::String(text) if !text.trim().is_empty() => Some(text.trim().to_string()),
            Value::Number(num) => Some(num.to_string()),
            _ => None,
        })
        .unwrap_or_default()
}

fn flagged(row: &Value, keys: &[&str]) -> bool {
    keys.iter()
        .any(|key| row.get(key).and_then(Value::as_bool) == Some(true))
}

#[derive(Deserialize, PartialEq)]
struct EvidenceBinding(
    String,
    String,
    String,
    String,
    String,
    String,
    bool,
    Vec<(String, Value)>,
);

fn verify_claim(
    project: &Path,
    outline: &Path,
    text: &str,
    line: usize,
    fingerprint: &str,
    identity: &str,
    action: OutlineDecisionAction,
) -> Result<BTreeMap<String, String>, String> {
    let invalid = || "论断或证据绑定与当前大纲不符，请刷新后重新核对".to_string();
    if identity.len() > MAX_BYTES as usize
        || crate::util::sha256_hex(identity) != fingerprint.to_ascii_lowercase()
    {
        return Err(invalid());
    }
    let (statement, bindings): (String, Vec<String>) =
        serde_json::from_str(identity).map_err(|_| invalid())?;
    if statement.trim().is_empty() || bindings.is_empty() {
        return Err(invalid());
    }
    let mut actual = BTreeMap::new();
    for binding in bindings {
        let mut binding: EvidenceBinding = serde_json::from_str(&binding).map_err(|_| invalid())?;
        binding.7.sort_by(|(left, _), (right, _)| left.cmp(right));
        if actual.insert(binding.0.clone(), binding).is_some() {
            return Err(invalid());
        }
    }
    let mut note_rows = read_rows(outline, NOTES)?
        .unwrap_or_default()
        .into_iter()
        .map(|row| (outline, row))
        .collect::<Vec<_>>();
    if project != outline {
        note_rows.extend(
            read_rows(project, NOTES)?
                .unwrap_or_default()
                .into_iter()
                .map(|row| (project, row)),
        );
    }
    let mut notes = BTreeMap::new();
    for (root, row) in &note_rows {
        notes
            .entry(field(row, &["bibKey", "key"]).to_lowercase())
            .or_insert((*root, row));
    }
    notes.remove("");
    let included = match read_rows(project, INCLUDED)? {
        Some(rows) => rows,
        None if project != outline => read_rows(outline, INCLUDED)?.unwrap_or_default(),
        None => Vec::new(),
    };
    let mut refs = BTreeMap::new();
    for row in &included {
        for key in [field(row, &["id"]), field(row, &["bibKey", "key"])] {
            if !key.is_empty() {
                refs.insert(key.to_lowercase(), row);
            }
        }
    }
    let mut approved_pdfs = BTreeMap::new();
    for (key, row) in claim_citations(text, line, &statement) {
        let key_lower = key.to_lowercase();
        let (root, note) = notes
            .get(&key_lower)
            .copied()
            .unwrap_or((outline, &Value::Null));
        let source_id = field(note, &["id"]);
        let reference = refs
            .get(&source_id.to_lowercase())
            .or_else(|| refs.get(&key_lower))
            .copied()
            .unwrap_or(&Value::Null);
        if includes_any(
            &field(reference, &["manualDecision", "decision"]),
            &["exclud", "排除"],
        ) || [note, reference].iter().any(|source| {
            includes_any(
                &field(source, &["publicationStatus", "status"]),
                &["retract", "withdraw", "撤回", "撤稿"],
            ) || flagged(source, &["retracted", "withdrawn", "isRetracted"])
        }) {
            continue;
        }
        let actual_binding = actual.remove(&key).ok_or_else(invalid)?;
        let review_kinds = [
            "review",
            "综述",
            "meta-analysis",
            "meta analysis",
            "meta_analysis",
        ];
        let review = includes_any(
            &field(note, &["evidenceKind", "kind", "noteType", "articleType"]),
            &review_kinds,
        ) || includes_any(
            &field(reference, &["kind", "publicationType"]),
            &review_kinds,
        ) || flagged(note, &["isReview"])
            || flagged(reference, &["isReview"]);
        let fulltext_status = field(note, &["fulltextStatus"]).to_lowercase();
        let has_fulltext = matches!(fulltext_status.as_str(), "fulltext" | "full-text")
            && matches!(
                field(note, &["reviewStatus"]).to_lowercase().as_str(),
                "reviewed" | "done" | "read" | "complete" | "completed" | "已读" | "已完成"
            );
        let strength = if has_fulltext {
            "fulltext"
        } else if includes_any(&fulltext_status, &["abstract", "摘要"]) {
            "abstract"
        } else {
            "unverified"
        };
        let relation = if !has_fulltext
            || review
            || includes_any(row.relation, &["insufficient", "不足", "缺全文"])
        {
            "insufficient"
        } else if includes_any(
            row.relation,
            &[
                "not-comparable",
                "not comparable",
                "not_comparable",
                "不可比",
                "仅并列",
            ],
        ) {
            "not-comparable"
        } else if includes_any(
            row.relation,
            &["counterexample", "反例", "反驳", "反对", "相反"],
        ) {
            "counterexample"
        } else if includes_any(row.relation, &["support", "支持"]) {
            "supports"
        } else {
            "insufficient"
        };
        let version = field(
            note,
            &[
                "sourceVersion",
                "sourceSha256",
                "pdfSha256",
                "version",
                "revision",
            ],
        );
        let location = [
            field(note, &["sourceLocation", "location", "pages"]),
            row.location.to_string(),
        ]
        .into_iter()
        .find(|value| !value.is_empty())
        .unwrap_or_default();
        let dataset = [
            field(note, &["datasetId", "supplementOf", "sourceId"]),
            field(reference, &["datasetId", "supplementOf", "sourceId"]),
            row.dataset.to_string(),
        ]
        .into_iter()
        .find(|value| !value.is_empty())
        .unwrap_or_default();
        let mut conditions: BTreeMap<_, _> = note
            .get("conditions")
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
            .filter(|(_, value)| value.is_null() || value.is_number() || value.is_string())
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        if conditions.is_empty() && !row.condition.is_empty() {
            conditions.insert(
                "研究条件".to_string(),
                Value::String(row.condition.to_string()),
            );
        }
        if actual_binding
            != EvidenceBinding(
                key,
                version.clone(),
                strength.into(),
                relation.into(),
                location,
                dataset,
                review,
                conditions.into_iter().collect(),
            )
        {
            return Err(invalid());
        }
        if action == OutlineDecisionAction::Approve {
            let no_source = || "论断缺少可核对的一手全文、版本或原文笔记，暂不能确认".to_string();
            if !has_fulltext || review || version.is_empty() || relation == "insufficient" {
                return Err(no_source());
            }
            let note_path = field(note, &["notePath"]);
            let item = crate::reader::spot_check_item_at(
                project,
                root,
                root != project,
                &note_path,
                Some(&source_id),
            )
            .map_err(|_| no_source())?;
            if item.pdf_path.is_none()
                || item.source_version.is_none()
                || item.source_version_changed
                || (is_digest(&version)
                    && !item
                        .source_version
                        .as_deref()
                        .is_some_and(|hash| hash.eq_ignore_ascii_case(&version)))
            {
                return Err(no_source());
            }
            if let (Some(pdf_path), Some(disk_sha)) = (item.pdf_path, item.source_version) {
                approved_pdfs.insert(pdf_path, disk_sha);
            }
        }
    }
    if !actual.is_empty() {
        return Err(invalid());
    }
    Ok(approved_pdfs)
}

fn read_at(project: &Path) -> Result<OutlineDecisions, String> {
    ensure_no_symlink_along(project, LEDGER)?;
    let mut map: OutlineDecisions = match fs::read(project.join(LEDGER)) {
        Ok(data) => serde_json::from_slice(&data)
            .map_err(|_| "大纲作者裁决记录格式损坏".to_string())?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
        Err(e) => return Err(format!("读取大纲作者裁决失败：{e}")),
    };
    // 读盘时对已保存的确认裁决复核配对 PDF 是否仍在且磁盘 SHA-256 未变，防止替换/删除 PDF 后继续沿用旧裁决（R44）
    map.retain(|_, dto| {
        if dto.action != OutlineDecisionAction::Approve || dto.pdf_digests.is_empty() {
            return true;
        }
        dto.pdf_digests.iter().all(|(pdf_path, expected_sha)| {
            let p = Path::new(pdf_path);
            p.is_file()
                && crate::project_memory::hash_file(p)
                    .ok()
                    .is_some_and(|actual_sha| actual_sha.eq_ignore_ascii_case(expected_sha))
        })
    });
    Ok(map)
}

fn save_at(
    project: &Path,
    outline: &Path,
    revision: &str,
    fingerprint: &str,
    identity: &str,
    line: usize,
    action: OutlineDecisionAction,
) -> Result<OutlineDecisions, String> {
    if !is_digest(fingerprint) || !is_digest(revision) {
        return Err("大纲或论断版本签名无效".into());
    }
    let mut state = read_at(project)?;
    let pdf_digests = verify_claim(
        project,
        outline,
        &verify_outline(outline, revision)?,
        line,
        fingerprint,
        identity,
        action,
    )?;
    state.insert(
        fingerprint.to_ascii_lowercase(),
        OutlineDecisionDto {
            action,
            decided_at: sessions::now_iso(),
            pdf_digests,
        },
    );
    verify_outline(outline, revision)?;
    ensure_no_symlink_along(project, LEDGER)?;
    storage::atomic_write(
        &project.join(LEDGER),
        &serde_json::to_vec_pretty(&state).map_err(|e| e.to_string())?,
        true,
    )?;
    Ok(state)
}

#[tauri::command]
pub async fn outline_claim_decisions_read(
    project_root: String,
    outline_root: String,
    outline_revision: String,
) -> Result<OutlineDecisions, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (project, outline) = scope(&project_root, &outline_root)?;
        verify_outline(&outline, &outline_revision)?;
        read_at(&project)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn outline_claim_decision_save(
    project_root: String,
    outline_root: String,
    outline_revision: String,
    fingerprint: String,
    claim_identity: String,
    line: usize,
    action: OutlineDecisionAction,
) -> Result<OutlineDecisions, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (project, outline) = scope(&project_root, &outline_root)?;
        let _guard = projects::project_config_lock(&project)?;
        save_at(
            &project,
            &outline,
            &outline_revision,
            &fingerprint,
            &claim_identity,
            line,
            action,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct TestRoot(PathBuf);
    impl Drop for TestRoot {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn test_root() -> TestRoot {
        let root =
            TestRoot(std::env::temp_dir().join(format!("mesa-outline-{}", uuid::Uuid::new_v4())));
        fs::create_dir_all(root.0.join("notes")).unwrap();
        fs::create_dir_all(root.0.join("papers")).unwrap();
        root
    }

    fn identity(statement: &str, rows: &[Value]) -> String {
        let mut bindings: Vec<_> = rows.iter().map(Value::to_string).collect();
        bindings.sort();
        serde_json::to_string(&(statement, bindings)).unwrap()
    }

    #[test]
    fn outline_claim_decisions_bind_current_disk_and_retain_only_matching_fingerprints() {
        let temporary = test_root();
        let root = &temporary.0;
        let old = "C2：观察到 A 条件下的差异。\n\n## 证据矩阵\n| 论断 | 来源 | 证据关系 | 页码 |\n| --- | --- | --- | --- |\n| C2 | [@A2024] | 支持 | p.8 |\n| C3 | [@B2025] | 反例 | p.10 |\nC3：观察到 B 条件。";
        let replacement = "C2：B 条件下的结果。[@B2025]";
        fs::write(
            root.join("notes/a.md"),
            "# A 研究\n> 来源 PDF：papers/a.pdf\n\n观察到差异。\n",
        )
        .unwrap();
        let pdf = b"%PDF-1.7\nA document\n%%EOF\n";
        let version = crate::util::sha256_hex(pdf);
        fs::write(root.join("papers/a.pdf"), pdf).unwrap();
        fs::write(root.join(NOTES), json!([{
            "bibKey": "A2024", "id": "a", "notePath": "notes/a.md", "sourceVersion": version,
            "fulltextStatus": "fulltext", "reviewStatus": "reviewed", "conditions": {"负载": "10 mA", "时长": 0},
        }]).to_string()).unwrap();
        fs::write(
            root.join(INCLUDED),
            r#"[{"id":"a","decision":"included","pdf":"papers/a.pdf"}]"#,
        )
        .unwrap();
        let binding = json!([
            "A2024",
            version,
            "fulltext",
            "supports",
            "p.8",
            "",
            false,
            [["负载", "10 mA"], ["时长", 0]]
        ]);
        let identity = identity("观察到 a 条件下的差异。", &[binding]);
        let signature = crate::util::sha256_hex(&identity);
        fs::write(root.join(OUTLINE), old).unwrap();
        let old_revision = crate::util::sha256_hex(old);
        save_at(
            root,
            root,
            &old_revision,
            &signature,
            &identity,
            1,
            OutlineDecisionAction::Approve,
        )
        .unwrap();
        let persisted = fs::read(root.join(LEDGER)).unwrap();
        assert_eq!(
            read_at(root).unwrap()[&signature].action,
            OutlineDecisionAction::Approve
        );
        let unrelated = identity.replace("A2024", "B2025");
        assert!(save_at(
            root,
            root,
            &old_revision,
            &crate::util::sha256_hex(&unrelated),
            &unrelated,
            1,
            OutlineDecisionAction::NarrowClaim
        )
        .is_err());
        let stale = identity.replace(&version, "v0");
        assert!(save_at(
            root,
            root,
            &old_revision,
            &crate::util::sha256_hex(&stale),
            &stale,
            1,
            OutlineDecisionAction::NarrowClaim
        )
        .is_err());
        fs::write(
            root.join("papers/a.pdf"),
            b"%PDF-1.7\nChanged document\n%%EOF\n",
        )
        .unwrap();
        assert!(save_at(
            root,
            root,
            &old_revision,
            &signature,
            &identity,
            1,
            OutlineDecisionAction::Approve
        )
        .is_err());
        fs::write(root.join(OUTLINE), replacement).unwrap();
        assert!(save_at(
            root,
            root,
            &old_revision,
            &signature,
            &identity,
            1,
            OutlineDecisionAction::NarrowClaim
        )
        .is_err());
        assert!(save_at(
            root,
            root,
            &crate::util::sha256_hex(replacement),
            &signature,
            &identity,
            1,
            OutlineDecisionAction::Approve
        )
        .is_err());
        assert_eq!(fs::read(root.join(LEDGER)).unwrap(), persisted);
        // papers/a.pdf 已被替换为不同内容，读盘时不得再放行旧的 Approve 裁决（R44）
        let signatures = read_at(root).unwrap();
        assert!(!signatures.contains_key(&signature));
        assert!(!signatures.contains_key(&crate::util::sha256_hex("B 条件下的结果。[@B]@v2")));
        // 恢复原版 PDF 后重新校验通过，删除 PDF 后再次失效
        fs::write(root.join("papers/a.pdf"), pdf).unwrap();
        assert_eq!(
            read_at(root).unwrap()[&signature].action,
            OutlineDecisionAction::Approve
        );
        fs::remove_file(root.join("papers/a.pdf")).unwrap();
        assert!(!read_at(root).unwrap().contains_key(&signature));
    }

    #[test]
    fn outline_claim_decisions_allow_reporting_missing_fulltext_without_approval() {
        let temporary = test_root();
        let root = &temporary.0;
        let outline = "C1：边界尚待核对。[ @B2025 ]";
        fs::write(root.join(OUTLINE), outline).unwrap();
        let identity = identity(
            "边界尚待核对。",
            &[json!([
                "B2025",
                "",
                "unverified",
                "insufficient",
                "",
                "",
                false,
                []
            ])],
        );
        let revision = crate::util::sha256_hex(outline);
        let signature = crate::util::sha256_hex(&identity);
        assert!(save_at(
            root,
            root,
            &revision,
            &signature,
            &identity,
            1,
            OutlineDecisionAction::Approve
        )
        .is_err());
        assert_eq!(
            save_at(
                root,
                root,
                &revision,
                &signature,
                &identity,
                1,
                OutlineDecisionAction::RequestFulltext
            )
            .unwrap()[&signature]
                .action,
            OutlineDecisionAction::RequestFulltext
        );
    }
}
