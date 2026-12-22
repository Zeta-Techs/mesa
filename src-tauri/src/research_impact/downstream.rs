//! 补料采纳后的下游影响清单只读推算（精读笔记 / 大纲 / 稿件，T17a，自 `research_impact.rs` 拆出）。

use std::collections::HashSet;
use std::fs;
use std::path::Path;

use crate::projects::{AcceptanceLogEntry, StepDto};

use super::figures::{figures_group_at, ChangedRecord};
use super::version_diff::{
    compute_version_diff_at, find_note_index_row, parse_notes_index_at, resolve_literature_step,
};
use super::{
    normalize_bare_doi, redact, ImpactFollowupOptionDto, ImpactGroupDto, ImpactItemDto,
    ImpactLocationDto, ResearchImpactReportDto, ResearchRecordBriefDto,
};

#[derive(Debug, Clone)]
struct BibEntryRow {
    key: String,
    doi: String,
    line: usize,
}

fn parse_bibtex_entries(raw_bib: &str) -> Vec<BibEntryRow> {
    let mut entries = Vec::new();
    let mut current_key: Option<(String, usize)> = None;
    let mut current_doi = String::new();

    for (idx, line) in raw_bib.lines().enumerate() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix('@') {
            if let Some((k, start_line)) = current_key.take() {
                entries.push(BibEntryRow {
                    key: k,
                    doi: current_doi.clone(),
                    line: start_line,
                });
                current_doi.clear();
            }
            if let Some(brace_pos) = rest.find('{') {
                let kind_word = rest[..brace_pos].trim().to_ascii_lowercase();
                if !matches!(kind_word.as_str(), "comment" | "preamble" | "string") {
                    let after_brace = &rest[brace_pos + 1..];
                    let key_part = after_brace.split(',').next().unwrap_or("").trim();
                    if !key_part.is_empty() {
                        current_key = Some((key_part.to_string(), idx + 1));
                    }
                }
            }
        }
        if current_key.is_some() && current_doi.is_empty() {
            let lower = trimmed.to_ascii_lowercase();
            if lower.starts_with("doi") && lower.contains('=') {
                current_doi = normalize_bare_doi(trimmed);
            }
        }
    }
    if let Some((k, start_line)) = current_key.take() {
        entries.push(BibEntryRow {
            key: k,
            doi: current_doi,
            line: start_line,
        });
    }
    entries
}

fn is_bib_key_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b':' | b'-' | b'.')
}

/// 精确匹配行内引用键（支持 Pandoc `[@Key]` / `@Key` 与 LaTeX `\cite{Key}`），防止前缀误命中（如 `@Li2024` 不命中 `@Li2024a`）。
pub(super) fn line_mentions_bib_key(line: &str, bib_key: &str) -> bool {
    if bib_key.is_empty() {
        return false;
    }
    let bytes = line.as_bytes();
    let key_bytes = bib_key.as_bytes();
    let mut pos = 0;
    while let Some(rel) = line[pos..].find('@') {
        let at = pos + rel;
        let prev_ok = at == 0 || !bytes[at - 1].is_ascii_alphanumeric();
        let after = at + 1;
        if prev_ok
            && after + key_bytes.len() <= bytes.len()
            && &bytes[after..after + key_bytes.len()] == key_bytes
        {
            let end = after + key_bytes.len();
            // 允许句末标点 `.`（如 `@Key.`），仅当 `.` 后紧跟键字符才视作更长键名的一部分
            let next_is_key_cont = if end < bytes.len() {
                if bytes[end] == b'.' {
                    end + 1 < bytes.len() && is_bib_key_char(bytes[end + 1])
                } else {
                    is_bib_key_char(bytes[end])
                }
            } else {
                false
            };
            if !next_is_key_cont {
                return true;
            }
        }
        pos = after;
    }

    // LaTeX \cite / \citep / \citet{A, Key}
    let mut cpos = 0;
    while let Some(rel) = line[cpos..].find("\\cite") {
        let start = cpos + rel + 5;
        let rest = &line[start..];
        if let Some(open) = rest.find('{') {
            if rest[..open]
                .chars()
                .all(|c| c.is_ascii_alphabetic() || c == '*')
            {
                let inner = &rest[open + 1..];
                if let Some(close) = inner.find('}') {
                    if inner[..close].split(',').any(|k| k.trim() == bib_key) {
                        return true;
                    }
                }
            }
        }
        cpos = start;
    }
    false
}

fn trim_snippet(line: &str) -> String {
    let collapsed = line.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut out = String::new();
    for (i, ch) in collapsed.chars().enumerate() {
        if i >= 120 {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    redact(&out)
}

fn scan_file_for_keys(
    root: &Path,
    rel_path: &str,
    keys: &[String],
    doi: &str,
) -> Vec<ImpactLocationDto> {
    let full = root.join(rel_path);
    let Ok(text) = fs::read_to_string(&full) else {
        return Vec::new();
    };
    let mut hits = Vec::new();
    let doi_norm = normalize_bare_doi(doi);
    for (idx, line) in text.lines().enumerate() {
        let hit_key = keys.iter().any(|k| line_mentions_bib_key(line, k));
        let hit_doi = !doi_norm.is_empty() && line.to_ascii_lowercase().contains(&doi_norm);
        if hit_key || hit_doi {
            hits.push(ImpactLocationDto {
                file: rel_path.replace('\\', "/"),
                line: Some(idx + 1),
                exists: true,
                snippet: Some(trim_snippet(line)),
            });
        }
    }
    hits
}

fn is_text_manuscript_rel(rel: &str) -> bool {
    let lower = rel.to_ascii_lowercase();
    (lower.ends_with(".md")
        || lower.ends_with(".qmd")
        || lower.ends_with(".tex")
        || lower.ends_with(".rmd"))
        && !lower.contains('*')
}

fn collect_downstream_targets(
    root: &Path,
    steps: &[StepDto],
    lit_step_idx: Option<usize>,
    saved_entries: &[AcceptanceLogEntry],
) -> (
    Vec<String>,
    Vec<String>,
    Option<String>,
    Option<String>,
    Option<String>,
) {
    let start_idx = lit_step_idx.map(|i| i + 1).unwrap_or(0);
    let mut outline_files: Vec<String> = Vec::new();
    let mut manuscript_files: Vec<String> = Vec::new();
    let mut notes_step_name: Option<String> = None;
    let mut outline_step_name: Option<String> = None;
    let mut draft_step_name: Option<String> = None;

    let push_unique = |vec: &mut Vec<String>, raw: &str| {
        let clean = raw.trim().replace('\\', "/");
        if !clean.is_empty()
            && !clean.starts_with('.')
            && !clean.contains("..")
            && !clean.contains('*')
            && !vec.iter().any(|x| x == &clean)
        {
            vec.push(clean);
        }
    };

    for step in steps.iter().skip(start_idx) {
        let is_notes = step.skills.iter().any(|s| s == "lit-notes")
            || step
                .expected_artifacts
                .iter()
                .any(|a| a.replace('\\', "/").starts_with("notes/"));
        let is_outline = step
            .skills
            .iter()
            .any(|s| s == "review-framework" || s == "proposal-writer")
            || step
                .expected_artifacts
                .iter()
                .any(|a| matches!(a.replace('\\', "/").as_str(), "outline.md" | "design.md"));
        let is_manuscript = step
            .skills
            .iter()
            .any(|s| s == "review-writing" || s == "research-writing" || s == "bib-check")
            || step
                .expected_artifacts
                .iter()
                .any(|a| a.replace('\\', "/").starts_with("manuscript/"));

        if is_notes && notes_step_name.is_none() {
            notes_step_name = Some(step.name.clone());
        }
        if is_outline {
            if outline_step_name.is_none() {
                outline_step_name = Some(step.name.clone());
            }
            for art in &step.expected_artifacts {
                let norm = art.replace('\\', "/");
                if is_text_manuscript_rel(&norm) && !norm.starts_with("manuscript/") {
                    push_unique(&mut outline_files, &norm);
                }
            }
        }
        if is_manuscript {
            if draft_step_name.is_none() {
                draft_step_name = Some(step.name.clone());
            }
            for path in step
                .expected_artifacts
                .iter()
                .chain(step.inputs.iter())
                .chain(step.optional_inputs.iter())
                .chain(step.any_of_inputs.iter().flatten())
            {
                let norm = path.replace('\\', "/");
                if norm.starts_with("manuscript/") && is_text_manuscript_rel(&norm) {
                    push_unique(&mut manuscript_files, &norm);
                } else if norm == "outline.md" {
                    push_unique(&mut outline_files, &norm);
                }
            }
        }
    }

    if root.join("outline.md").is_file() {
        push_unique(&mut outline_files, "outline.md");
    }
    if let Ok(entries) = fs::read_dir(root.join("manuscript")) {
        let mut dir_files: Vec<String> = entries
            .flatten()
            .filter(|e| e.path().is_file())
            .filter_map(|e| e.file_name().into_string().ok())
            .map(|name| format!("manuscript/{name}"))
            .filter(|rel| is_text_manuscript_rel(rel))
            .collect();
        dir_files.sort();
        for f in dir_files {
            push_unique(&mut manuscript_files, &f);
        }
    }

    // 把曾经在验收账本中正式保存过、但如今可能被改名或移除的大纲/稿件路径也纳入检查，避免静默漏报
    for entry in saved_entries {
        if entry.kind != crate::review_contract::KIND_PIPELINE_MERGE {
            continue;
        }
        for p in &entry.paths {
            let norm = p.replace('\\', "/");
            if norm == "outline.md" {
                push_unique(&mut outline_files, &norm);
            } else if norm.starts_with("manuscript/") && is_text_manuscript_rel(&norm) {
                push_unique(&mut manuscript_files, &norm);
            }
        }
    }

    (
        outline_files,
        manuscript_files,
        notes_step_name,
        outline_step_name,
        draft_step_name,
    )
}

fn list_note_markdown_files(root: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(root.join("notes")) else {
        return Vec::new();
    };
    let mut files: Vec<String> = entries
        .flatten()
        .filter(|e| e.path().is_file())
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|name| name.to_ascii_lowercase().ends_with(".md") && name != "inbox.md")
        .map(|name| format!("notes/{name}"))
        .collect();
    files.sort();
    files
}

fn check_downstream_artifacts_present(
    root: &Path,
    outline_files: &[String],
    manuscript_files: &[String],
) -> bool {
    if root.join("notes").join("index.json").is_file() || root.join("references.bib").is_file() {
        return true;
    }
    if !list_note_markdown_files(root).is_empty() {
        return true;
    }
    if outline_files.iter().any(|f| root.join(f).is_file()) {
        return true;
    }
    manuscript_files.iter().any(|f| root.join(f).is_file())
}

pub(crate) fn compute_downstream_impact_at(
    root: &Path,
    requested_step: Option<&str>,
    explicit_candidate_worktree: Option<&str>,
) -> Result<ResearchImpactReportDto, String> {
    let diff = compute_version_diff_at(root, requested_step, explicit_candidate_worktree)?;
    let cfg = crate::projects::read_config_at(root).config;
    let lit_step_idx = resolve_literature_step(&cfg.steps, requested_step).map(|(idx, _)| idx);
    let saved_entries = crate::projects::read_acceptance_log_at(root);
    let (outline_files, manuscript_files, notes_step_name, outline_step_name, draft_step_name) =
        collect_downstream_targets(root, &cfg.steps, lit_step_idx, &saved_entries);

    let has_downstream_artifacts =
        check_downstream_artifacts_present(root, &outline_files, &manuscript_files);

    // 采纳前或无上一正式版对比结果时，只返回差异与新鲜度状态，不提前生成采纳后跟进清单
    if diff.mode != "formal_vs_previous" || diff.freshness != "compared" {
        let state_delta_summary = match diff.mode.as_str() {
            "candidate_vs_formal" => redact(&format!(
                "正式清单仍为 {} 篇；{}（采纳前下游步骤继续使用正式版本）",
                diff.formal_count, diff.headline
            )),
            "formal_vs_previous" if diff.freshness == "unknown" => redact(&format!(
                "无法判断是否最新：{}",
                diff.freshness_reason
                    .as_deref()
                    .unwrap_or("缺少上一版正式清单记录")
            )),
            _ => String::new(),
        };
        return Ok(ResearchImpactReportDto {
            diff,
            has_downstream_artifacts,
            reuse_unchanged_note: None,
            groups: Vec::new(),
            followup_options: Vec::new(),
            state_delta_summary,
        });
    }

    let (_, note_rows) = parse_notes_index_at(root);
    let note_md_files = list_note_markdown_files(root);
    let bib_entries = fs::read_to_string(root.join("references.bib"))
        .ok()
        .map(|raw| parse_bibtex_entries(&raw))
        .unwrap_or_default();

    let saved_path_set: HashSet<String> = saved_entries
        .iter()
        .filter(|e| e.kind == crate::review_contract::KIND_PIPELINE_MERGE)
        .flat_map(|e| e.paths.iter().map(|p| p.replace('\\', "/")))
        .collect();

    // ===== 1. 精读笔记影响组 =====
    let mut notes_items: Vec<ImpactItemDto> = Vec::new();

    for (idx, added) in diff.added.iter().enumerate() {
        let line_note = added
            .source_line
            .map(|ln| format!("第 {ln} 行"))
            .unwrap_or_else(|| "已纳入条目".into());
        let label_title = if added.title.is_empty() {
            added.record_key.clone()
        } else {
            format!("《{}》", added.title)
        };
        notes_items.push(ImpactItemDto {
            id: format!("notes:added:{}:{idx}", added.record_key),
            category: "notes".into(),
            change_kind: "added_need_read".into(),
            record_key: Some(added.record_key.clone()),
            bib_key: (!added.bib_key.is_empty()).then(|| added.bib_key.clone()),
            title: redact(&format!("新增待补读：{label_title}")),
            basis: redact(&format!(
                "记录 {} 为本轮新纳入文献（papers/included.json {line_note}），尚未建立精读笔记或速读索引",
                added.record_key
            )),
            advisory_only: false,
            locations: vec![ImpactLocationDto {
                file: "papers/included.json".into(),
                line: added.source_line,
                exists: true,
                snippet: Some(redact(&added.title)),
            }],
        });
    }

    // 跟踪补齐记录的关联引用键，供大纲与稿件复核定位复用
    let mut completed_keys_map: Vec<(String, Vec<String>, String)> = Vec::new();
    for (idx, comp) in diff.completed.iter().enumerate() {
        let rec = &comp.target;
        let idx_row = find_note_index_row(&note_rows, &rec.id, &rec.bib_key)
            .or_else(|| find_note_index_row(&note_rows, &comp.base.id, &comp.base.bib_key));
        let mut known_keys: Vec<String> = Vec::new();
        for k in [&rec.bib_key, &comp.base.bib_key] {
            if !k.is_empty() && !known_keys.contains(k) {
                known_keys.push(k.clone());
            }
        }
        if let Some(row) = idx_row {
            if !row.bib_key.is_empty() && !known_keys.contains(&row.bib_key) {
                known_keys.push(row.bib_key.clone());
            }
        }
        let primary_bib = known_keys.first().cloned();
        let mut locs = Vec::new();
        let mut basis_parts = vec![format!(
            "记录 {} 原为仅摘要，现已补齐全文（{}，按 {} 匹配）",
            rec.record_key,
            if rec.pdf.is_empty() {
                "papers/ 已匹配 PDF"
            } else {
                &rec.pdf
            },
            comp.matched_by
        )];

        if let Some(row) = idx_row {
            locs.push(ImpactLocationDto {
                file: "notes/index.json".into(),
                line: row.line,
                exists: true,
                snippet: Some(redact(&format!(
                    "id={} fulltextStatus={}",
                    row.id,
                    if row.fulltext_status.is_empty() {
                        "abstract-only"
                    } else {
                        &row.fulltext_status
                    }
                ))),
            });
            if !row.note_path.is_empty() {
                let note_exists = root.join(&row.note_path).is_file();
                locs.push(ImpactLocationDto {
                    file: row.note_path.clone(),
                    line: note_exists.then_some(1),
                    exists: note_exists,
                    snippet: if note_exists {
                        None
                    } else {
                        Some("原笔记文件不存在（可能已被改名或移除）".into())
                    },
                });
                if note_exists {
                    basis_parts.push(format!(
                        "需在原笔记 {} 上按全文补读并复核原摘要级证据",
                        row.note_path
                    ));
                } else {
                    basis_parts.push(format!(
                        "notes/index.json 指向的原笔记 {} 当前不存在（可能已被改名或移除），需人工核对后补读",
                        row.note_path
                    ));
                }
            }
        } else {
            locs.push(ImpactLocationDto {
                file: "papers/included.json".into(),
                line: rec.source_line,
                exists: true,
                snippet: Some(redact(&rec.title)),
            });
            basis_parts.push("当前尚无精读索引记录，需按新到全文补读并复核证据".into());
        }

        // 检查写作约束 / 可写点清单中该篇的摘要级条目位置
        for aux in ["notes/handoff.md", "notes/angles.md", "notes/skim.md"] {
            if root.join(aux).is_file() && (!known_keys.is_empty() || !rec.doi.is_empty()) {
                for hit in scan_file_for_keys(root, aux, &known_keys, &rec.doi) {
                    locs.push(hit);
                }
            }
        }

        let label_title = if rec.title.is_empty() {
            rec.record_key.clone()
        } else {
            format!("《{}》", rec.title)
        };
        notes_items.push(ImpactItemDto {
            id: format!("notes:completed:{}:{idx}", rec.record_key),
            category: "notes".into(),
            change_kind: "completed_need_reread".into(),
            record_key: Some(rec.record_key.clone()),
            bib_key: primary_bib,
            title: redact(&format!("补齐全文待补读复核：{label_title}")),
            basis: redact(&basis_parts.join("；")),
            advisory_only: false,
            locations: locs,
        });
        completed_keys_map.push((rec.record_key.clone(), known_keys, rec.doi.clone()));
    }

    // 跟踪已删除记录的全部可用引用键（从 included.json + notes/index.json + references.bib 联合汇总）
    let mut removed_lookup: Vec<(&ResearchRecordBriefDto, Vec<String>)> = Vec::new();
    for (idx, rem) in diff.removed.iter().enumerate() {
        let mut known_keys: Vec<String> = Vec::new();
        if !rem.bib_key.is_empty() {
            known_keys.push(rem.bib_key.clone());
        }
        let idx_row = find_note_index_row(&note_rows, &rem.id, &rem.bib_key);
        if let Some(row) = idx_row {
            if !row.bib_key.is_empty() && !known_keys.contains(&row.bib_key) {
                known_keys.push(row.bib_key.clone());
            }
        }
        let matching_bibs: Vec<&BibEntryRow> = bib_entries
            .iter()
            .filter(|b| {
                (!b.key.is_empty() && known_keys.iter().any(|k| k == &b.key))
                    || (!rem.doi.is_empty() && !b.doi.is_empty() && b.doi == rem.doi)
            })
            .collect();
        for b in &matching_bibs {
            if !b.key.is_empty() && !known_keys.contains(&b.key) {
                known_keys.push(b.key.clone());
            }
        }

        let mut locs: Vec<ImpactLocationDto> = Vec::new();
        let mut residual_notes: Vec<String> = Vec::new();

        if let Some(row) = idx_row {
            locs.push(ImpactLocationDto {
                file: "notes/index.json".into(),
                line: row.line,
                exists: true,
                snippet: Some(redact(&format!("id={} bibKey={}", row.id, row.bib_key))),
            });
            residual_notes.push(format!(
                "notes/index.json{}",
                row.line.map(|l| format!(" 第 {l} 行")).unwrap_or_default()
            ));
            if !row.note_path.is_empty() {
                let exists = root.join(&row.note_path).is_file();
                locs.push(ImpactLocationDto {
                    file: row.note_path.clone(),
                    line: exists.then_some(1),
                    exists,
                    snippet: if exists {
                        None
                    } else {
                        Some("索引指向的笔记文件已不存在（可能被改名或移除）".into())
                    },
                });
                if exists {
                    residual_notes.push(format!("笔记文件 {}", row.note_path));
                } else {
                    residual_notes.push(format!(
                        "索引登记的原笔记 {} 已不存在（可能被改名或移除）",
                        row.note_path
                    ));
                }
            }
        }

        for b in &matching_bibs {
            locs.push(ImpactLocationDto {
                file: "references.bib".into(),
                line: Some(b.line),
                exists: true,
                snippet: Some(redact(&format!("@{} (第 {} 行)", b.key, b.line))),
            });
            residual_notes.push(format!("references.bib 第 {} 行（@{}）", b.line, b.key));
        }

        for note_rel in &note_md_files {
            if locs.iter().any(|l| l.file == *note_rel) {
                continue;
            }
            if !known_keys.is_empty() || !rem.doi.is_empty() {
                let hits = scan_file_for_keys(root, note_rel, &known_keys, &rem.doi);
                if let Some(first_hit) = hits.first() {
                    residual_notes.push(format!(
                        "{}{}",
                        note_rel,
                        first_hit
                            .line
                            .map(|l| format!(" 第 {l} 行"))
                            .unwrap_or_default()
                    ));
                }
                locs.extend(hits);
            }
        }

        if !locs.is_empty() {
            let label_title = if rem.title.is_empty() {
                rem.record_key.clone()
            } else {
                format!("《{}》", rem.title)
            };
            notes_items.push(ImpactItemDto {
                id: format!("notes:removed:{}:{idx}", rem.record_key),
                category: "notes".into(),
                change_kind: "removed_residual".into(),
                record_key: Some(rem.record_key.clone()),
                bib_key: known_keys.first().cloned(),
                title: redact(&format!("已删除记录残留笔记与引文：{label_title}")),
                basis: redact(&format!(
                    "记录 {} 已从正式清单移出，但仍在以下位置保留：{}",
                    rem.record_key,
                    residual_notes.join("、")
                )),
                advisory_only: false,
                locations: locs,
            });
        }

        removed_lookup.push((rem, known_keys));
    }

    // ===== 2. 大纲影响组 =====
    let mut outline_items: Vec<ImpactItemDto> = Vec::new();
    for rel in &outline_files {
        if !root.join(rel).is_file() && saved_path_set.contains(rel) {
            outline_items.push(ImpactItemDto {
                id: format!("outline:missing:{rel}"),
                category: "outline".into(),
                change_kind: "missing_file".into(),
                record_key: None,
                bib_key: None,
                title: redact(&format!("大纲文件缺失或已改名：{rel}")),
                basis: redact(&format!(
                    "验收记录曾保存过 {rel}，但当前项目目录中未找到该文件（可能已被改名或移除），无法自动核对其中引用行号"
                )),
                advisory_only: false,
                locations: vec![ImpactLocationDto {
                    file: rel.clone(),
                    line: None,
                    exists: false,
                    snippet: None,
                }],
            });
            continue;
        }
        if !root.join(rel).is_file() {
            continue;
        }

        for (rem, keys) in &removed_lookup {
            if keys.is_empty() && rem.doi.is_empty() {
                outline_items.push(ImpactItemDto {
                    id: format!("outline:insufficient:{}:{rel}", rem.record_key),
                    category: "outline".into(),
                    change_kind: "insufficient_evidence".into(),
                    record_key: Some(rem.record_key.clone()),
                    bib_key: None,
                    title: redact(&format!(
                        "已删除记录缺少引用键，需人工核对大纲：{}",
                        rem.record_key
                    )),
                    basis: redact(&format!(
                        "已删除记录 {}（《{}》）在清单、笔记索引与 references.bib 中均无可用引用键或 DOI，证据不足，无法自动定位 {rel} 中的引用位置",
                        rem.record_key, rem.title
                    )),
                    advisory_only: true,
                    locations: vec![ImpactLocationDto {
                        file: rel.clone(),
                        line: Some(1),
                        exists: true,
                        snippet: None,
                    }],
                });
                continue;
            }
            let hits = scan_file_for_keys(root, rel, keys, &rem.doi);
            if !hits.is_empty() {
                let line_list = hits
                    .iter()
                    .filter_map(|h| h.line.map(|l| format!("第 {l} 行")))
                    .collect::<Vec<_>>()
                    .join("、");
                let key_tag = keys
                    .first()
                    .map(|k| format!("@{k}"))
                    .unwrap_or_else(|| rem.record_key.clone());
                outline_items.push(ImpactItemDto {
                    id: format!("outline:removed:{}:{rel}", rem.record_key),
                    category: "outline".into(),
                    change_kind: "removed_citation".into(),
                    record_key: Some(rem.record_key.clone()),
                    bib_key: keys.first().cloned(),
                    title: redact(&format!("大纲仍引用已删除记录 {key_tag}（{rel}）")),
                    basis: redact(&format!(
                        "已从正式清单移出的记录 {}（{key_tag}）在 {rel} {line_list} 出现引用，需人工核对并调整章节论据",
                        rem.record_key
                    )),
                    advisory_only: false,
                    locations: hits,
                });
            }
        }

        for (rec_key, keys, doi) in &completed_keys_map {
            if keys.is_empty() && doi.is_empty() {
                continue;
            }
            let hits = scan_file_for_keys(root, rel, keys, doi);
            if !hits.is_empty() {
                let line_list = hits
                    .iter()
                    .filter_map(|h| h.line.map(|l| format!("第 {l} 行")))
                    .collect::<Vec<_>>()
                    .join("、");
                let key_tag = keys
                    .first()
                    .map(|k| format!("@{k}"))
                    .unwrap_or_else(|| rec_key.clone());
                outline_items.push(ImpactItemDto {
                    id: format!("outline:completed:{rec_key}:{rel}"),
                    category: "outline".into(),
                    change_kind: "completed_citation_review".into(),
                    record_key: Some(rec_key.clone()),
                    bib_key: keys.first().cloned(),
                    title: redact(&format!("补齐全文文献在大纲中的引用复核：{key_tag}")),
                    basis: redact(&format!(
                        "补齐全文的记录 {rec_key}（{key_tag}）在 {rel} {line_list} 已有引用（此前可能按仅线索/仅摘要列支），补读后建议人工复核证据等级"
                    )),
                    advisory_only: true,
                    locations: hits,
                });
            }
        }

        if !diff.added.is_empty() || !diff.completed.is_empty() {
            let coverage_line = fs::read_to_string(root.join(rel)).ok().and_then(|t| {
                t.lines()
                    .enumerate()
                    .find(|(_, l)| l.contains("覆盖检查"))
                    .map(|(i, _)| i + 1)
            });
            outline_items.push(ImpactItemDto {
                id: format!("outline:advisory:{rel}"),
                category: "outline".into(),
                change_kind: "manual_review_advisory".into(),
                record_key: None,
                bib_key: None,
                title: redact(&format!("建议人工复核大纲章节覆盖（{rel}）")),
                basis: redact(
                    "新增或补齐文献读完后可能改变相关小节的证据分布，建议人工复核大纲（系统不对文字结论的科学影响做机械判定）",
                ),
                advisory_only: true,
                locations: vec![ImpactLocationDto {
                    file: rel.clone(),
                    line: Some(coverage_line.unwrap_or(1)),
                    exists: true,
                    snippet: None,
                }],
            });
        }
    }

    // ===== 3. 稿件影响组 =====
    let mut manuscript_items: Vec<ImpactItemDto> = Vec::new();
    for rel in &manuscript_files {
        if !root.join(rel).is_file() && saved_path_set.contains(rel) {
            manuscript_items.push(ImpactItemDto {
                id: format!("manuscript:missing:{rel}"),
                category: "manuscript".into(),
                change_kind: "missing_file".into(),
                record_key: None,
                bib_key: None,
                title: redact(&format!("稿件文件缺失或已改名：{rel}")),
                basis: redact(&format!(
                    "验收记录曾保存过 {rel}，但当前项目目录中未找到该文件（可能已被改名或移除），无法自动核对引用位置"
                )),
                advisory_only: false,
                locations: vec![ImpactLocationDto {
                    file: rel.clone(),
                    line: None,
                    exists: false,
                    snippet: None,
                }],
            });
            continue;
        }
        if !root.join(rel).is_file() {
            continue;
        }

        for (rem, keys) in &removed_lookup {
            if keys.is_empty() && rem.doi.is_empty() {
                manuscript_items.push(ImpactItemDto {
                    id: format!("manuscript:insufficient:{}:{rel}", rem.record_key),
                    category: "manuscript".into(),
                    change_kind: "insufficient_evidence".into(),
                    record_key: Some(rem.record_key.clone()),
                    bib_key: None,
                    title: redact(&format!(
                        "已删除记录缺少引用键，需人工核对稿件：{}",
                        rem.record_key
                    )),
                    basis: redact(&format!(
                        "已删除记录 {}（《{}》）缺少可用引用键或 DOI，证据不足，无法自动定位 {rel} 中的引用位置",
                        rem.record_key, rem.title
                    )),
                    advisory_only: true,
                    locations: vec![ImpactLocationDto {
                        file: rel.clone(),
                        line: Some(1),
                        exists: true,
                        snippet: None,
                    }],
                });
                continue;
            }
            let hits = scan_file_for_keys(root, rel, keys, &rem.doi);
            if !hits.is_empty() {
                let line_list = hits
                    .iter()
                    .filter_map(|h| h.line.map(|l| format!("第 {l} 行")))
                    .collect::<Vec<_>>()
                    .join("、");
                let key_tag = keys
                    .first()
                    .map(|k| format!("@{k}"))
                    .unwrap_or_else(|| rem.record_key.clone());
                manuscript_items.push(ImpactItemDto {
                    id: format!("manuscript:removed:{}:{rel}", rem.record_key),
                    category: "manuscript".into(),
                    change_kind: "removed_citation".into(),
                    record_key: Some(rem.record_key.clone()),
                    bib_key: keys.first().cloned(),
                    title: redact(&format!("稿件仍引用已删除记录 {key_tag}（{rel}）")),
                    basis: redact(&format!(
                        "已从正式清单移出的记录 {}（{key_tag}）在 {rel} {line_list} 出现引用；系统不会静默改稿，请核对后处理",
                        rem.record_key
                    )),
                    advisory_only: false,
                    locations: hits,
                });
            }
        }

        for (rec_key, keys, doi) in &completed_keys_map {
            if keys.is_empty() && doi.is_empty() {
                continue;
            }
            let hits = scan_file_for_keys(root, rel, keys, doi);
            if !hits.is_empty() {
                let line_list = hits
                    .iter()
                    .filter_map(|h| h.line.map(|l| format!("第 {l} 行")))
                    .collect::<Vec<_>>()
                    .join("、");
                let key_tag = keys
                    .first()
                    .map(|k| format!("@{k}"))
                    .unwrap_or_else(|| rec_key.clone());
                manuscript_items.push(ImpactItemDto {
                    id: format!("manuscript:completed:{rec_key}:{rel}"),
                    category: "manuscript".into(),
                    change_kind: "completed_citation_review".into(),
                    record_key: Some(rec_key.clone()),
                    bib_key: keys.first().cloned(),
                    title: redact(&format!("补齐全文文献在稿件中的引用复核：{key_tag}")),
                    basis: redact(&format!(
                        "补齐全文的记录 {rec_key}（{key_tag}）在 {rel} {line_list} 已有引用（原可能按仅摘要限定或标 [待核实]），建议补读后人工复核表述（系统不自动改稿）"
                    )),
                    advisory_only: true,
                    locations: hits,
                });
            }
        }
    }

    if manuscript_files.iter().any(|f| root.join(f).is_file())
        && (!diff.added.is_empty() || !diff.completed.is_empty())
    {
        let first_ms = manuscript_files
            .iter()
            .find(|f| root.join(f).is_file())
            .cloned()
            .unwrap_or_else(|| "manuscript/draft.md".into());
        manuscript_items.push(ImpactItemDto {
            id: format!("manuscript:advisory:{first_ms}"),
            category: "manuscript".into(),
            change_kind: "manual_review_advisory".into(),
            record_key: None,
            bib_key: None,
            title: redact(&format!("建议人工复核稿件结论与引用（{first_ms}）")),
            basis: redact(
                "新笔记可能涉及的稿件结论仅建议人工复核；系统不对文字结论的科学影响做机械判定，也不会未经授权改写初稿",
            ),
            advisory_only: true,
            locations: vec![ImpactLocationDto {
                file: first_ms,
                line: Some(1),
                exists: true,
                snippet: None,
            }],
        });
    }

    let reuse_unchanged_note = (diff.unchanged_count > 0).then(|| {
        format!(
            "其余 {} 篇未变文献直接复用既有笔记，无需重读",
            diff.unchanged_count
        )
    });

    let notes_summary = {
        let mut s = Vec::new();
        if !diff.added.is_empty() {
            s.push(format!("新增 {} 篇待补读", diff.added.len()));
        }
        if !diff.completed.is_empty() {
            s.push(format!("补齐全文 {} 篇待补读并复核证据", diff.completed.len()));
        }
        let rem_res = notes_items
            .iter()
            .filter(|i| i.change_kind == "removed_residual")
            .count();
        if rem_res > 0 {
            s.push(format!("已删除 {} 篇仍留有笔记或引文记录", rem_res));
        }
        if diff.unchanged_count > 0 {
            s.push(format!("其余 {} 篇复用既有笔记", diff.unchanged_count));
        }
        if s.is_empty() {
            "当前无受影响的精读笔记项".into()
        } else {
            s.join("；")
        }
    };

    let outline_summary = {
        let hard = outline_items.iter().filter(|i| !i.advisory_only).count();
        if hard > 0 {
            format!("定位到 {hard} 处已删除记录引用或缺失文件，另附章节人工复核建议")
        } else if !outline_items.is_empty() {
            "无失效引用键；建议补读后人工复核大纲章节覆盖".into()
        } else {
            "当前项目尚无大纲产物受直接影响".into()
        }
    };

    let manuscript_summary = {
        let hard = manuscript_items.iter().filter(|i| !i.advisory_only).count();
        if hard > 0 {
            format!("定位到 {hard} 处已删除记录引用或缺失稿件，不自动改稿")
        } else if !manuscript_items.is_empty() {
            "无失效引用键；新笔记可能涉及的结论建议人工复核".into()
        } else {
            "当前项目尚无稿件产物受直接影响".into()
        }
    };

    let label_of = |keys: &[String], fallback: &str| {
        keys.first().map_or_else(|| fallback.to_string(), |k| format!("@{k}"))
    };
    let changed_records: Vec<ChangedRecord> = removed_lookup
        .iter()
        .map(|(rem, keys)| (label_of(keys, &rem.record_key), keys, true))
        .chain(completed_keys_map.iter().map(|(rec, keys, _)| (label_of(keys, rec), keys, false)))
        .map(|(label, keys, removed)| ChangedRecord { label, keys: keys.clone(), removed })
        .collect();

    let groups = vec![
        ImpactGroupDto {
            key: "notes".into(),
            label: "精读笔记".into(),
            summary: notes_summary,
            items: notes_items,
        },
        ImpactGroupDto {
            key: "outline".into(),
            label: "大纲".into(),
            summary: outline_summary,
            items: outline_items,
        },
        ImpactGroupDto {
            key: "manuscript".into(),
            label: "稿件".into(),
            summary: manuscript_summary,
            items: manuscript_items,
        },
        figures_group_at(root, &manuscript_files, &changed_records),
    ];

    // ===== 4. 建议跟进项（默认只勾「精读新增」与「补读并复核」） =====
    let mut followup_options = Vec::new();
    if !diff.added.is_empty() {
        followup_options.push(ImpactFollowupOptionDto {
            id: "read_added".into(),
            label: format!("精读新增 {} 篇", diff.added.len()),
            description: if diff.unchanged_count > 0 {
                format!(
                    "仅补读新纳入的 {} 篇，其余 {} 篇未变文献复用既有笔记",
                    diff.added.len(),
                    diff.unchanged_count
                )
            } else {
                format!("仅补读新纳入的 {} 篇文献", diff.added.len())
            },
            default_checked: true,
            target_step_name: notes_step_name.clone(),
        });
    }
    if !diff.completed.is_empty() {
        followup_options.push(ImpactFollowupOptionDto {
            id: "reread_completed".into(),
            label: format!("补读并复核 {} 篇", diff.completed.len()),
            description: "对原本仅摘要、现已补到全文的文献补读正文并复核既有证据".into(),
            default_checked: true,
            target_step_name: notes_step_name.clone(),
        });
    }
    if outline_step_name.is_some() || !outline_files.is_empty() {
        followup_options.push(ImpactFollowupOptionDto {
            id: "check_outline".into(),
            label: "检查大纲".into(),
            description: "核对大纲中受影响的引用键与章节覆盖（默认不自动勾选）".into(),
            default_checked: false,
            target_step_name: outline_step_name,
        });
    }
    if draft_step_name.is_some() || !manuscript_files.is_empty() {
        followup_options.push(ImpactFollowupOptionDto {
            id: "check_draft_citations".into(),
            label: "检查初稿引用".into(),
            description: "核对初稿中的受影响引用键与待复核段落（默认不自动勾选，绝不静默改稿）"
                .into(),
            default_checked: false,
            target_step_name: draft_step_name.clone(),
        });
    }
    let passages = super::affected_passages(root, &groups);
    if !passages.is_empty() {
        followup_options.push(ImpactFollowupOptionDto {
            id: "revise_affected_passages".into(),
            label: format!("只改受影响的 {} 段", passages.len()),
            description: "在单独的工作区里只改清单列出的段落，改到别处会标出来；改完由你审阅，不会自动保存"
                .into(),
            default_checked: false,
            target_step_name: draft_step_name,
        });
    }

    let state_delta_summary = redact(&format!(
        "{}{}",
        diff.headline,
        reuse_unchanged_note
            .as_deref()
            .map(|n| format!("（{n}）"))
            .unwrap_or_default()
    ));

    Ok(ResearchImpactReportDto {
        diff,
        has_downstream_artifacts,
        reuse_unchanged_note,
        groups,
        followup_options,
        state_delta_summary,
    })
}
