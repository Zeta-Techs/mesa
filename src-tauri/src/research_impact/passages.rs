//! 受影响段落：把影响清单里落在稿件上的位置换成整段，并核对改动有没有超出这些段落。
//! 段落按空行分；比对只看文字，不看换行符。

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::Path;

use super::{redact, ImpactGroupDto};

const EXCERPT_CHARS: usize = 60;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AffectedPassageDto {
    pub file: String,
    /// 段首行号（1 起）
    pub line: usize,
    pub excerpt: String,
    pub sha256: String,
}

struct Paragraph {
    line: usize,
    last_line: usize,
    text: String,
}

impl Paragraph {
    fn sha(&self) -> String {
        format!("{:x}", Sha256::digest(self.text.as_bytes()))
    }
}

fn paragraphs(text: &str) -> Vec<Paragraph> {
    let mut out: Vec<Paragraph> = Vec::new();
    let mut open = false;
    for (idx, raw) in text.trim_start_matches('\u{feff}').lines().enumerate() {
        let line = raw.trim_end();
        if line.is_empty() {
            open = false;
        } else if let Some(last) = out.last_mut().filter(|_| open) {
            last.text.push('\n');
            last.text.push_str(line);
            last.last_line = idx + 1;
        } else {
            out.push(Paragraph { line: idx + 1, last_line: idx + 1, text: line.into() });
            open = true;
        }
    }
    out
}

fn is_draft_file(rel: &str) -> bool {
    let lower = rel.to_ascii_lowercase();
    rel.starts_with("manuscript/")
        && !rel.split('/').any(|p| p == "..")
        && [".md", ".qmd", ".tex"].iter().any(|ext| lower.ends_with(ext))
}

/// 清单里有明确依据（不是仅供参考）、落在稿件某一行上的位置，按段去重
pub(crate) fn affected_passages(root: &Path, groups: &[ImpactGroupDto]) -> Vec<AffectedPassageDto> {
    let mut out: Vec<AffectedPassageDto> = Vec::new();
    let places = groups
        .iter()
        .filter(|g| g.key == "manuscript" || g.key == "figures")
        .flat_map(|g| &g.items)
        .filter(|i| !i.advisory_only)
        .flat_map(|i| &i.locations);
    for place in places {
        let Some(line) = place.line.filter(|_| is_draft_file(&place.file)) else { continue };
        let Ok(text) = fs::read_to_string(root.join(&place.file)) else { continue };
        let hit = paragraphs(&text).into_iter().find(|p| p.line <= line && line <= p.last_line);
        let Some(hit) = hit else { continue };
        if out.iter().any(|p| p.file == place.file && p.line == hit.line) {
            continue;
        }
        let flat = redact(&hit.text.replace('\n', " "));
        let mut excerpt: String = flat.chars().take(EXCERPT_CHARS).collect();
        if flat.chars().count() > EXCERPT_CHARS {
            excerpt.push('…');
        }
        out.push(AffectedPassageDto {
            file: place.file.clone(),
            line: hit.line,
            excerpt,
            sha256: hit.sha(),
        });
    }
    out.sort_by(|a, b| (&a.file, a.line).cmp(&(&b.file, b.line)));
    out
}

/// 稿件里已经找不到原样的段落
pub(crate) fn missing_passages<'a>(
    text: &str,
    wanted: impl Iterator<Item = &'a AffectedPassageDto>,
) -> Vec<usize> {
    let have: Vec<String> = paragraphs(text).iter().map(Paragraph::sha).collect();
    wanted.filter(|p| !have.contains(&p.sha256)).map(|p| p.line).collect()
}

/// 选定段落之外有没有动过。有就返回原稿里第一处被动到的行号；
/// 选定的段落可以改写、拆开、合并或删掉，其余段落必须原样、原序保留。
pub(crate) fn first_out_of_scope_change(
    baseline: &str,
    now: &str,
    approved: &[&AffectedPassageDto],
) -> Option<usize> {
    let base = paragraphs(baseline);
    let current = paragraphs(now);
    let allowed: Vec<bool> =
        base.iter().map(|p| approved.iter().any(|a| a.sha256 == p.sha())).collect();
    let (mut pos, mut idx, mut after_open) = (0usize, 0usize, false);
    while idx < base.len() {
        if allowed[idx] {
            after_open = true;
            idx += 1;
            continue;
        }
        let end = (idx..base.len()).find(|&i| allowed[i]).unwrap_or(base.len());
        let run = &base[idx..end];
        let fits = |at: usize| {
            current.len() >= at + run.len()
                && run.iter().zip(&current[at..]).all(|(a, b)| a.text == b.text)
        };
        let last_start = current.len().checked_sub(run.len());
        let found = match (after_open, end == base.len()) {
            (true, true) => last_start.filter(|&at| at >= pos && fits(at)),
            (true, false) => last_start.and_then(|last| (pos..=last).find(|&at| fits(at))),
            (false, _) => fits(pos).then_some(pos),
        };
        let Some(at) = found else {
            let changed = run.iter().find(|p| !current.iter().any(|c| c.text == p.text));
            return Some(changed.unwrap_or(&run[0]).line);
        };
        pos = at + run.len();
        after_open = false;
        idx = end;
    }
    (!after_open && pos < current.len()).then(|| base.last().map_or(1, |p| p.last_line))
}

#[cfg(test)]
mod tests {
    use super::*;

    const DRAFT: &str = "# T\n\nintro one\nintro two\n\nbad claim [@Gone]\n\nkeep\n\nlast\n";

    fn approve(text: &str, line: usize) -> AffectedPassageDto {
        let p = paragraphs(text).into_iter().find(|p| p.line == line).unwrap();
        AffectedPassageDto { file: "manuscript/d.md".into(), line, excerpt: String::new(), sha256: p.sha() }
    }

    #[test]
    fn only_approved_paragraphs_may_change() {
        let pass = approve(DRAFT, 6);
        let check = |now: &str| first_out_of_scope_change(DRAFT, now, &[&pass]);
        assert_eq!(check(DRAFT), None);
        assert_eq!(check(&DRAFT.replace('\n', "\r\n")), None, "换行符不同不算改动");
        assert_eq!(check(&DRAFT.replace("bad claim [@Gone]", "new a\n\nnew b")), None);
        assert_eq!(check(&DRAFT.replace("bad claim [@Gone]\n\n", "")), None);
        assert_eq!(check(&DRAFT.replace("intro two", "intro 2")), Some(3));
        assert_eq!(check(&DRAFT.replace("keep", "kept")), Some(8));
        assert_eq!(check(&DRAFT.replace("keep\n\nlast", "last\n\nkeep")), Some(8));
        assert_eq!(check(&format!("{DRAFT}\nextra\n")), Some(8), "末尾多写一段也算越界");
        assert_eq!(first_out_of_scope_change(DRAFT, &format!("{DRAFT}\nextra\n"), &[]), Some(10));
    }

    #[test]
    fn a_passage_that_moved_on_is_reported_missing() {
        let pass = approve(DRAFT, 6);
        assert!(missing_passages(DRAFT, [&pass].into_iter()).is_empty());
        let edited = DRAFT.replace("bad", "good");
        assert_eq!(missing_passages(&edited, [&pass].into_iter()), [6]);
    }
}
