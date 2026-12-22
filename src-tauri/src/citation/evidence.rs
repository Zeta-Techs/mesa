//! 稿件里点一处引用：找出登记在 `manuscript/evidence.json` 的原文摘录、原文 PDF 和笔记，只读。
//! 稿件会改、PDF 会换，所以摘录的登记行和 PDF 指纹都要对得上才算「这一处的」；
//! 对不上的照样列出来，但写明对不上，不当成这一处的依据。

use serde::Serialize;
use serde_json::{Map, Value};
use std::fs;
use std::path::{Path, PathBuf};

const EVIDENCE_REL: &str = "manuscript/evidence.json";
const MAX_QUOTES: usize = 6;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CiteQuoteDto {
    pub quote: String,
    pub page: Option<u32>,
    /// 登记的稿件（相对工作目录）与行号
    pub file: String,
    pub line: Option<u32>,
    /// 登记的就是点的这一处：同一份稿件、同一行，且这一行现在还引用着它
    pub here: bool,
    /// 登记的那一行现在已经没有这处引用
    pub stale: bool,
    pub pdf_path: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CiteEvidenceDto {
    /// 有没有原文摘录文件；没有时界面写「没有记录」，不写「没有依据」
    pub recorded: bool,
    pub quotes: Vec<CiteQuoteDto>,
    pub more: usize,
    pub pdf_path: Option<String>,
    /// 精读之后 PDF 换过，登记的页码可能对不上
    pub pdf_changed: bool,
    pub note_path: Option<String>,
    /// PDF 与笔记所在的项目根（预览的读取根）
    pub root: String,
}

fn text_of(row: &Map<String, Value>, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|k| row.get(*k)?.as_str().map(str::trim).filter(|s| !s.is_empty()))
        .map(str::to_string)
}

fn read_capped(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    (meta.is_file() && meta.len() <= super::BIB_MAX_BYTES).then(|| fs::read_to_string(path).ok())?
}

/// 数组或 `{<任一名字>: []}`
fn rows_at(roots: &[&Path], rel: &str, names: &[&str]) -> Option<Vec<Map<String, Value>>> {
    let text = roots.iter().find_map(|r| read_capped(&r.join(rel)))?;
    let parsed: Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()?;
    let rows = parsed.as_array().or_else(|| names.iter().find_map(|n| parsed.get(*n)?.as_array()))?;
    Some(rows.iter().filter_map(|r| r.as_object().cloned()).collect())
}

fn row_for<'a>(rows: &'a [Map<String, Value>], key: &str) -> Option<&'a Map<String, Value>> {
    rows.iter().find(|r| {
        ["bibKey", "citeKey", "key", "id"]
            .iter()
            .any(|k| r.get(*k).and_then(Value::as_str).is_some_and(|v| v.trim().eq_ignore_ascii_case(key)))
    })
}

fn shown(path: &Path) -> String {
    crate::paths::canonicalize_plain(path)
        .unwrap_or_else(|_| path.to_path_buf())
        .to_string_lossy()
        .replace('\\', "/")
}

/// 工作区里的稿件引用的 PDF 通常只在项目根；两边都找，项目外的只认已登记的只读资源
fn pdf_at(work: &Path, project: &Path, raw: &str) -> Option<String> {
    let raw = Path::new(raw);
    let candidates = if raw.is_absolute() {
        vec![raw.to_path_buf()]
    } else {
        vec![work.join(raw), project.join(raw)]
    };
    // 先解开 `..` 和符号链接再判在不在项目里
    candidates
        .iter()
        .filter_map(|p| crate::paths::canonicalize_plain(p).ok())
        .find(|p| {
            crate::reader::readable_project_pdf(project, p) || crate::reader::readable_project_pdf(work, p)
        })
        .map(|p| shown(&p))
}

/// `manuscript/draft.md:12` → 文件与行号
fn split_location(raw: &str) -> (String, Option<u32>) {
    let norm = raw.trim().replace('\\', "/");
    let norm = norm.trim_start_matches("./");
    match norm.rsplit_once(':') {
        Some((file, line)) if line.parse::<u32>().is_ok() => (file.to_string(), line.parse().ok()),
        _ => (norm.to_string(), None),
    }
}

fn line_cites(text: &str, line: u32, key: &str) -> bool {
    text.lines()
        .nth(line.saturating_sub(1) as usize)
        .is_some_and(|l| super::extract_cite_keys(l).iter().any(|k| k == key))
}

pub(crate) fn cite_evidence_at(work: &Path, project: &Path, file_rel: &str, line: Option<u32>, key: &str) -> CiteEvidenceDto {
    let plain = |p: &Path| crate::paths::canonicalize_plain(p).unwrap_or_else(|_| p.to_path_buf());
    let (work, project) = (plain(work), plain(project));
    let (work, project) = (work.as_path(), project.as_path());
    let roots = [work, project];
    let notes = rows_at(&roots, "notes/index.json", &["records", "items", "notes", "entries"]).unwrap_or_default();
    let included = rows_at(&roots, "papers/included.json", &["records", "items", "papers", "entries"]).unwrap_or_default();
    let (note, paper) = (row_for(&notes, key), row_for(&included, key));
    let field = |names: &[&str]| {
        note.and_then(|r| text_of(r, names)).or_else(|| paper.and_then(|r| text_of(r, names)))
    };
    let pdf_path = field(&["pdfPath", "pdf", "sourcePdf"]).and_then(|raw| pdf_at(work, project, &raw));
    let read_hash = field(&["pdfSha256", "sourceSha256", "sourceVersion"])
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()));
    let pdf_changed = match (&pdf_path, read_hash) {
        (Some(pdf), Some(old)) => crate::project_memory::hash_file(Path::new(pdf))
            .is_ok_and(|now| !now.eq_ignore_ascii_case(&old)),
        _ => false,
    };
    let note_path = note.and_then(|r| text_of(r, &["notePath"])).and_then(|rel| {
        roots
            .iter()
            .filter_map(|r| crate::paths::canonicalize_plain(&r.join(&rel)).ok())
            .find(|p| p.is_file() && roots.iter().any(|r| crate::paths::path_within_path(p, r)))
            .map(|p| shown(&p))
    });

    let evidence = rows_at(&[work], EVIDENCE_REL, &["quotes"]);
    let recorded = evidence.is_some();
    let mut texts: std::collections::HashMap<String, String> = Default::default();
    let mut quotes: Vec<CiteQuoteDto> = Vec::new();
    for row in evidence.unwrap_or_default() {
        if text_of(&row, &["key"]).is_none_or(|k| k.trim_start_matches('@') != key) {
            continue;
        }
        let Some(quote) = text_of(&row, &["quote"]) else { continue };
        let (file, at) = split_location(&text_of(&row, &["location"]).unwrap_or_default());
        let text = texts.entry(file.clone()).or_insert_with(|| {
            let path = work.join(&file);
            let inside = crate::paths::canonicalize_plain(&path)
                .is_ok_and(|p| crate::paths::path_within_path(&p, work));
            if inside { read_capped(&path).unwrap_or_default() } else { String::new() }
        });
        let cited = at.is_some_and(|n| line_cites(text, n, key));
        quotes.push(CiteQuoteDto {
            quote,
            page: row.get("page").and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok()).filter(|n| *n > 0),
            here: cited && at == line && crate::paths::same_path(&file, file_rel),
            stale: !cited,
            pdf_path: match text_of(&row, &["source"]) {
                Some(raw) => pdf_at(work, project, &raw),
                None => pdf_path.clone(),
            },
            line: at,
            file,
        });
    }
    quotes.sort_by_key(|q| (!q.here, !crate::paths::same_path(&q.file, file_rel), q.stale));
    let more = quotes.len().saturating_sub(MAX_QUOTES);
    quotes.truncate(MAX_QUOTES);
    CiteEvidenceDto { recorded, quotes, more, pdf_path, pdf_changed, note_path, root: shown(project) }
}

/// 稿件所在的工作目录与项目根；不在已登记项目或工作区里返回 None
fn roots_of(file: &Path) -> Option<(PathBuf, PathBuf)> {
    let plain = |p: &str| crate::paths::canonicalize_plain(Path::new(&crate::sessions::expand_tilde(p))).ok();
    for w in crate::workspaces::worktree_rows() {
        let Some(wt) = plain(&w.worktree_path) else { continue };
        if crate::paths::path_within_path(file, &wt) {
            return Some((wt, plain(&w.repo_path)?));
        }
    }
    crate::projects::project_roots_and_resources()
        .0
        .iter()
        .filter_map(|p| plain(&p.to_string_lossy()))
        .filter(|r| crate::paths::path_within_path(file, r))
        .max_by_key(|r| r.as_os_str().len())
        .map(|r| (r.clone(), r))
}

#[tauri::command]
pub async fn cite_evidence(file: String, line: Option<u32>, key: String) -> Result<CiteEvidenceDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let file = crate::paths::canonicalize_plain(Path::new(&crate::sessions::expand_tilde(&file)))
            .map_err(|e| format!("稿件不存在或不可读: {e}"))?;
        let (work, project) = roots_of(&file).ok_or("这份文件不在已登记的项目或工作区里")?;
        let rel = file.strip_prefix(&work).unwrap_or(&file).to_string_lossy().replace('\\', "/");
        Ok(cite_evidence_at(&work, &project, &rel, line, &key))
    })
    .await
    .map_err(|e| format!("读取引用依据失败: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup(name: &str) -> (PathBuf, PathBuf) {
        let base = std::env::temp_dir().join(format!("ccode-cite-ev-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let (work, project) = (base.join("ws"), base.join("proj"));
        for d in [work.join("manuscript"), work.join("notes"), project.join("papers")] {
            fs::create_dir_all(d).unwrap();
        }
        fs::write(project.join("papers/a.pdf"), b"%PDF-1.7\nA").unwrap();
        fs::write(work.join("notes/01-a.md"), "# A\n").unwrap();
        fs::write(work.join("notes/index.json"), r#"[{"bibKey":"a2024","pdfPath":"papers/a.pdf","notePath":"notes/01-a.md"}]"#).unwrap();
        fs::write(
            work.join("manuscript/draft.md"),
            "# 稿\n提升明显 [@a2024]。\n\n| 体系 | 值 |\n|---|---|\n| 甲 [@a2024] | 12 [@a2024] |\n旧句子已改写。\n",
        )
        .unwrap();
        fs::write(
            work.join("manuscript/evidence.json"),
            r#"{"quotes":[
              {"id":"Q1","location":"manuscript/draft.md:2","key":"a2024","quote":"rose sharply","page":3},
              {"id":"Q2","location":"manuscript/draft.md:6","key":"a2024","quote":"sample A","page":4},
              {"id":"Q3","location":"manuscript/draft.md:6","key":"@a2024","quote":"was 12","page":5},
              {"id":"Q4","location":"manuscript/draft.md:7","key":"a2024","quote":"old claim","page":6},
              {"id":"Q5","location":"manuscript/draft.md:2","key":"b2025","quote":"other paper","page":1}
            ]}"#,
        )
        .unwrap();
        (work, project)
    }

    #[test]
    fn quote_must_match_the_clicked_line_and_current_text() {
        let (work, project) = setup("line");
        let at = |line| cite_evidence_at(&work, &project, "manuscript/draft.md", line, "a2024");
        let here = |d: &CiteEvidenceDto| d.quotes.iter().filter(|q| q.here).map(|q| q.quote.clone()).collect::<Vec<_>>();

        let d = at(Some(2));
        assert_eq!(here(&d), ["rose sharply"]);
        assert_eq!(d.quotes[0].page, Some(3));
        assert!(d.quotes[0].pdf_path.as_deref().unwrap().ends_with("proj/papers/a.pdf"), "工作区里没有 PDF 时用项目根的");
        assert!(d.note_path.as_deref().unwrap().ends_with("notes/01-a.md"));

        // 表格同一行两个单元格引用同一篇：两条都给，由人选
        assert_eq!(here(&at(Some(6))), ["sample A", "was 12"]);

        // 登记的行已经改写：列出来，但不算这一处的依据
        let d = at(Some(7));
        assert!(here(&d).is_empty());
        assert!(d.quotes.iter().any(|q| q.quote == "old claim" && q.stale));
        assert!(d.quotes.iter().all(|q| q.quote != "other paper"));
        // 不知道点的是哪一行时，一条都不当成这一处的
        assert!(here(&at(None)).is_empty());
        let _ = fs::remove_dir_all(work.parent().unwrap());
    }

    #[test]
    fn missing_records_and_replaced_pdf_are_reported() {
        let (work, project) = setup("missing");
        fs::remove_file(work.join("manuscript/evidence.json")).unwrap();
        let old = "a".repeat(64);
        fs::write(
            work.join("notes/index.json"),
            format!(r#"[{{"bibKey":"a2024","pdfPath":"papers/a.pdf","pdfSha256":"{old}"}}]"#),
        )
        .unwrap();
        let d = cite_evidence_at(&work, &project, "manuscript/draft.md", Some(2), "a2024");
        assert!(!d.recorded && d.quotes.is_empty());
        assert!(d.pdf_changed && d.pdf_path.is_some());
        assert_eq!(d.note_path, None);
        let d = cite_evidence_at(&work, &project, "manuscript/draft.md", Some(2), "nobody");
        assert!(d.pdf_path.is_none() && !d.pdf_changed);
        let _ = fs::remove_dir_all(work.parent().unwrap());
    }

    #[test]
    fn outside_paths_are_not_returned() {
        let (work, project) = setup("outside");
        let secret = work.parent().unwrap().join("secret.pdf");
        fs::write(&secret, b"%PDF").unwrap();
        fs::write(
            work.join("notes/index.json"),
            r#"[{"bibKey":"a2024","pdfPath":"../secret.pdf","notePath":"../secret.pdf"}]"#,
        )
        .unwrap();
        let d = cite_evidence_at(&work, &project, "manuscript/draft.md", Some(2), "a2024");
        assert_eq!(d.pdf_path, None);
        assert_eq!(d.note_path, None);
        let _ = fs::remove_dir_all(work.parent().unwrap());
    }
}
