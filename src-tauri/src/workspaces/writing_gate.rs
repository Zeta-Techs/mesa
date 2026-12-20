//! 综述写作候选的作者裁决和保存进项目二次校验。

use super::{db, get_workspace, gitdir_matches_repo, live_repo_in, WorkspaceDto};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const DRAFT: &str = "manuscript/draft.md";
const PLAN: &str = "manuscript/sections.json";
const OUTLINE: &str = "outline.md";
const BIB: &str = "references.bib";
const INCLUSION: &str = "papers/included.json";
const NOTE_INDEX: &str = "notes/index.json";
const TEXT_LIMIT: u64 = 32 * 1024 * 1024;
const MAX_SOURCE_COUNT: usize = 4096;
static WRITE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Default, Copy, Clone, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WritingDraftMode {
    #[default]
    Section,
    Batch,
}

#[derive(Debug, Copy, Clone, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WritingDraftFeedback {
    Claim,
    Evidence,
    Expression,
    Style,
}

impl WritingDraftFeedback {
    fn approves_claim(self) -> bool {
        matches!(self, Self::Expression | Self::Style)
    }
}

#[derive(Debug, Copy, Clone, Eq, PartialEq, Ord, PartialOrd, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WritingSourceRoot {
    Project,
    Worktree,
}

#[derive(Debug, Clone, Eq, PartialEq, Ord, PartialOrd, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WritingSourceStamp {
    root: WritingSourceRoot,
    path: String,
    revision: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WritingSectionVersion {
    section_id: String,
    fingerprint: String,
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum WritingDraftGateAction {
    Mode {
        mode: WritingDraftMode,
    },
    Feedback {
        section_id: String,
        fingerprint: String,
        feedback: WritingDraftFeedback,
        sources: Vec<WritingSourceStamp>,
    },
    Seal {
        sections: Vec<WritingSectionVersion>,
        sources: Vec<WritingSourceStamp>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FeedbackRecord {
    fingerprint: String,
    feedback: WritingDraftFeedback,
    section_digest: String,
    sources: Vec<WritingSourceStamp>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FeedbackView {
    fingerprint: String,
    feedback: WritingDraftFeedback,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WritingDraftGate {
    mode: WritingDraftMode,
    feedback: BTreeMap<String, FeedbackRecord>,
    sealed_sources: Option<Vec<WritingSourceStamp>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WritingDraftGateDto {
    mode: WritingDraftMode,
    feedback: BTreeMap<String, FeedbackView>,
}

impl From<WritingDraftGate> for WritingDraftGateDto {
    fn from(gate: WritingDraftGate) -> Self {
        Self {
            mode: gate.mode,
            feedback: gate
                .feedback
                .into_iter()
                .map(|(id, entry)| {
                    (
                        id,
                        FeedbackView {
                            fingerprint: entry.fingerprint,
                            feedback: entry.feedback,
                        },
                    )
                })
                .collect(),
        }
    }
}

struct WritingRoots {
    project: PathBuf,
    worktree: PathBuf,
}

impl WritingRoots {
    fn new(project: &Path, worktree: &Path) -> Result<Self, String> {
        Ok(Self {
            project: crate::paths::canonicalize_plain(project).map_err(|_| "项目目录不可用")?,
            worktree: crate::paths::canonicalize_plain(worktree)
                .map_err(|_| "写作工作区目录不可用")?,
        })
    }

    fn root(&self, root: WritingSourceRoot) -> &Path {
        match root {
            WritingSourceRoot::Project => &self.project,
            WritingSourceRoot::Worktree => &self.worktree,
        }
    }

    fn resolve(&self, relative: &str, first: WritingSourceRoot) -> WritingSourceRoot {
        if self.root(first).join(relative).exists() {
            return first;
        }
        match first {
            WritingSourceRoot::Project => WritingSourceRoot::Worktree,
            WritingSourceRoot::Worktree => WritingSourceRoot::Project,
        }
    }

    fn source_path(&self, source: &WritingSourceStamp) -> Result<PathBuf, String> {
        let root = self.root(source.root);
        let relative = &source.path;
        // 放行项目 project.toml 登记的 Zotero 等外链只读 PDF（与 reader::readable_project_pdf 同口径）
        let raw_path = Path::new(relative);
        if raw_path.is_absolute() && relative.len() <= 2048 {
            if let Ok(canon) = crate::paths::canonicalize_plain(raw_path) {
                if crate::reader::readable_project_pdf(&self.project, &canon) {
                    return Ok(canon);
                }
            }
            return Err("写作材料路径不在允许的范围内".into());
        }
        let valid_path = relative.len() <= 1024
            && !relative.contains(['\\', ':'])
            && relative
                .split('/')
                .all(|part| !matches!(part, "" | "." | ".."))
            && (matches!(relative.as_str(), DRAFT | PLAN | OUTLINE | BIB)
                || relative.starts_with("papers/")
                || relative.starts_with("notes/"));
        if !valid_path {
            return Err("写作材料路径不在允许的范围内".into());
        }
        crate::task_drafts::ensure_no_symlink_along(root, relative)
            .map_err(|_| format!("写作材料路径经过符号链接：{relative}"))?;
        let path = crate::paths::canonicalize_plain(&root.join(relative))
            .map_err(|_| format!("写作材料缺失：{relative}"))?;
        if !path.is_file() || !crate::paths::path_within_path(&path, root) {
            return Err(format!("写作材料不在其声明的目录中：{relative}"));
        }
        Ok(path)
    }
}

fn is_revision(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn validate_section(id: &str, fingerprint: &str) -> Result<(), String> {
    if !valid_section_id(id) || fingerprint.is_empty() || fingerprint.len() > 256 {
        return Err("写作章节或候选版本无效".into());
    }
    Ok(())
}

fn valid_section_id(id: &str) -> bool {
    id.len() > 1
        && id.len() <= 32
        && id.starts_with('S')
        && id[1..].bytes().all(|b| b.is_ascii_digit())
}

fn verify_sources(roots: &WritingRoots, sources: &[WritingSourceStamp]) -> Result<(), String> {
    if sources.len() > MAX_SOURCE_COUNT {
        return Err("写作材料数量超出可核对范围".into());
    }
    let mut seen = BTreeSet::new();
    for source in sources {
        if !is_revision(&source.revision) || !seen.insert((source.root, source.path.as_str())) {
            return Err("写作材料的版本缺失或路径重复".into());
        }
        let path = roots.source_path(source)?;
        let mut file =
            fs::File::open(path).map_err(|_| format!("读取写作材料失败：{}", source.path))?;
        let mut hash = Sha256::new();
        let mut buf = [0; 32 * 1024];
        loop {
            let len = file
                .read(&mut buf)
                .map_err(|_| format!("读取写作材料失败：{}", source.path))?;
            if len == 0 {
                break;
            }
            hash.update(&buf[..len]);
        }
        if !format!("{:x}", hash.finalize()).eq_ignore_ascii_case(&source.revision) {
            return Err(format!(
                "写作材料已换版：{}，请重新核对受影响章节",
                source.path
            ));
        }
    }
    Ok(())
}

fn required_source<'a>(
    sources: &'a [WritingSourceStamp],
    path: &str,
    root: WritingSourceRoot,
) -> Result<&'a WritingSourceStamp, String> {
    sources
        .iter()
        .find(|source| source.path == path && source.root == root)
        .ok_or_else(|| format!("写作核对缺少当前版本：{path}"))
}

fn read_text_at(roots: &WritingRoots, stamp: &WritingSourceStamp) -> Result<String, String> {
    let file = fs::File::open(roots.source_path(stamp)?)
        .map_err(|_| format!("读取写作材料失败：{}", stamp.path))?;
    let mut bytes = Vec::new();
    file.take(TEXT_LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| format!("读取写作材料失败：{}", stamp.path))?;
    if bytes.len() as u64 > TEXT_LIMIT
        || (!stamp.revision.is_empty()
            && !format!("{:x}", Sha256::digest(&bytes)).eq_ignore_ascii_case(&stamp.revision))
    {
        return Err(format!("写作材料超限或版本已变化：{}", stamp.path));
    }
    let text = match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(error) => crate::fs_tree::decode_legacy(error.as_bytes())
            .map(|(text, _)| text)
            .ok_or_else(|| format!("写作材料编码无法识别：{}", stamp.path))?,
    };
    Ok(text.trim_start_matches('\u{feff}').into())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlannedSection {
    id: String,
    title: String,
    min_words: Option<usize>,
}

fn planned_sections(
    roots: &WritingRoots,
    stamp: &WritingSourceStamp,
) -> Result<BTreeMap<String, PlannedSection>, String> {
    let plan: Vec<PlannedSection> =
        serde_json::from_str(read_text_at(roots, stamp)?.trim_start_matches('\u{feff}'))
            .map_err(|_| "写作章节清单无法解析")?;
    let mut sections = BTreeMap::new();
    for row in plan {
        let id = row.id.to_ascii_uppercase();
        if row.title.trim().is_empty()
            || !valid_section_id(&id)
            || sections.insert(id, row).is_some()
        {
            return Err("写作章节清单含空标题、无效编号或重复章节".into());
        }
    }
    if sections.is_empty() {
        return Err("请先在大纲定好正文写作章节".into());
    }
    Ok(sections)
}

fn strip_chapter_number(title: &str) -> &str {
    let trimmed = title.trim_start_matches(|c: char| c.is_whitespace() || c == '§');
    if !trimmed.starts_with(|c: char| c.is_ascii_digit()) {
        return title;
    }
    trimmed
        .trim_start_matches(|c: char| c.is_ascii_digit() || c == '.')
        .trim_start()
}

fn explicit_section_id(title: &str) -> Option<String> {
    if let Some((_, attribute)) = title.rsplit_once(" {#") {
        let anchor = attribute.strip_suffix('}')?.split_whitespace().next()?;
        if anchor
            .get(..4)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("sec-"))
        {
            let id = anchor[4..].to_ascii_uppercase();
            return valid_section_id(&id).then_some(id);
        }
    }
    let title = title.strip_prefix('[').unwrap_or(title);
    let rest = title.strip_prefix(['S', 's'])?;
    let count = rest.bytes().take_while(u8::is_ascii_digit).count();
    if count == 0
        || !rest[count..].starts_with(|c: char| {
            c.is_whitespace() || matches!(c, ']' | '.' | '：' | ':' | '—' | '-')
        })
    {
        return None;
    }
    Some(format!("S{}", &rest[..count]))
}

fn normalized_title(title: &str) -> String {
    let title: String = title
        .chars()
        .map(|c| match c {
            '！'..='～' => char::from_u32(c as u32 - 0xfee0).unwrap_or(c),
            '　' => ' ',
            _ => c,
        })
        .collect();
    strip_chapter_number(&title)
        .chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn body_word_count(body: &str) -> usize {
    let mut prose = String::new();
    let mut remainder = body;
    while let Some((text, comment)) = remainder.split_once("<!--") {
        prose.push_str(text);
        prose.push(' ');
        remainder = comment.split_once("-->").map_or("", |(_, tail)| tail);
    }
    prose.push_str(remainder);
    let mut count = 0;
    let mut fenced = false;
    for line in prose.lines() {
        let line = line.trim_start();
        if line.starts_with("```") || line.starts_with("~~~") {
            fenced = !fenced;
            continue;
        }
        let entry = line.trim_start_matches(['-', '*']).trim_start();
        if fenced
            || entry.to_ascii_uppercase().starts_with("TODO")
            || entry.to_ascii_uppercase().starts_with("TBD")
        {
            continue;
        }
        for text in line.split_inclusive(']') {
            let text = match text.rsplit_once('[') {
                Some((text, tag))
                    if tag.ends_with(']')
                        && (tag.contains('@') || matches!(tag, "待写]" | "待补]" | "待核实]")) =>
                {
                    text
                }
                _ => text,
            };
            let mut word = false;
            for c in text.chars() {
                let han = matches!(c, '\u{3400}'..='\u{9fff}' | '\u{f900}'..='\u{faff}' | '\u{20000}'..='\u{323af}');
                if han || (c.is_alphanumeric() && !word) {
                    count += 1;
                }
                word = !han && (c.is_alphanumeric() || (word && matches!(c, '-' | '\'' | '’')));
            }
        }
    }
    count
}

struct DraftHeading<'a> {
    level: usize,
    title: &'a str,
    body_start: usize,
    line_start: usize,
}

fn draft_headings(draft: &str) -> Vec<DraftHeading<'_>> {
    let mut headings = Vec::new();
    let mut position = draft
        .strip_prefix("---\n")
        .or_else(|| draft.strip_prefix("---\r\n"))
        .and_then(|tail| {
            tail.find("\n---")
                .map(|end| draft.len() - tail.len() + end + 4)
        })
        .unwrap_or(0);
    let mut fenced = false;
    for line in draft[position..].split_inclusive('\n') {
        let start = position;
        position += line.len();
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            fenced = !fenced;
            continue;
        }
        let level = line.bytes().take_while(|byte| *byte == b'#').count();
        if fenced || !(1..=6).contains(&level) || !line[level..].starts_with(char::is_whitespace) {
            continue;
        }
        let title = line[level..].trim();
        let title = if title.ends_with('}') && explicit_section_id(title).is_none() {
            title
                .rsplit_once(" {#")
                .or_else(|| title.rsplit_once(" {."))
                .map_or(title, |(prefix, _)| prefix.trim())
        } else {
            title
        };
        headings.push(DraftHeading {
            level,
            title,
            body_start: position,
            line_start: start,
        });
    }
    headings
}

fn identified_section<'a>(
    plan: &'a BTreeMap<String, PlannedSection>,
    title: &str,
) -> Option<&'a String> {
    if let Some(id) = explicit_section_id(title) {
        return plan.get_key_value(&id).map(|(id, _)| id);
    }
    let title = normalized_title(title);
    let mut matches = plan
        .iter()
        .filter(|(_, row)| normalized_title(&row.title) == title);
    let matched = matches.next().map(|(id, _)| id);
    matched.filter(|_| matches.next().is_none())
}

fn manuscript_sections<'a>(
    plan: &BTreeMap<String, PlannedSection>,
    draft: &'a str,
    require_all: bool,
) -> Result<BTreeMap<String, &'a str>, String> {
    let headings = draft_headings(draft);
    let identify = |title| identified_section(plan, title);
    let Some(top) = headings.iter().map(|heading| heading.level).min() else {
        return Err("写作候选缺少正文标题".into());
    };
    let mut top_headings = headings.iter().filter(|heading| heading.level == top);
    let chapter_level = if top_headings
        .clone()
        .any(|heading| identify(heading.title).is_some())
        || top_headings.nth(1).is_some()
    {
        top
    } else {
        headings
            .iter()
            .filter_map(|heading| (heading.level > top).then_some(heading.level))
            .min()
            .unwrap_or(top)
    };
    let mut sections = BTreeMap::new();
    for (index, heading) in headings
        .iter()
        .enumerate()
        .filter(|(_, heading)| heading.level == chapter_level)
    {
        let Some(id) = identify(heading.title) else {
            let title = strip_chapter_number(heading.title).to_lowercase();
            let first = title
                .split(|c: char| c.is_whitespace() || matches!(c, ':' | '：'))
                .next()
                .unwrap_or("");
            if require_all
                && !matches!(
                    first,
                    "摘要"
                        | "引言"
                        | "前言"
                        | "参考文献"
                        | "结论"
                        | "总结"
                        | "展望"
                        | "致谢"
                        | "abstract"
                        | "introduction"
                        | "bibliography"
                        | "reference"
                        | "references"
                        | "conclusion"
                        | "conclusions"
                        | "summary"
                        | "outlook"
                        | "acknowledgment"
                        | "acknowledgments"
                        | "acknowledgement"
                        | "acknowledgements"
                )
            {
                return Err(format!("写作候选含大纲范围外的章节：{}", heading.title));
            }
            continue;
        };
        let end = headings[index + 1..]
            .iter()
            .find(|next| next.level <= heading.level)
            .map_or(draft.len(), |next| next.line_start);
        let body = &draft[heading.body_start..end];
        let min_words = plan[id].min_words.unwrap_or(1).max(1);
        if require_all && body_word_count(body) < min_words {
            return Err(format!("{id} 字数不足，请补齐证据后继续试写"));
        }
        if sections
            .insert(id.clone(), draft[heading.line_start..end].trim_end())
            .is_some()
        {
            return Err(format!("写作候选出现重复章节：{id}"));
        }
    }
    Ok(sections)
}

fn writing_citations(text: &str) -> BTreeSet<String> {
    let mut citations =
        crate::sci_diff::extract_citations(Path::new(DRAFT), &text.replace("\\@", ""));
    citations.extend(crate::citation::extract_cite_keys(text));
    citations
}

fn claim_ids(text: &str) -> BTreeSet<String> {
    text.split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .filter_map(|word| {
            let number = word.strip_prefix(['C', 'c'])?;
            (!number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit()))
                .then(|| word.to_ascii_uppercase())
        })
        .collect()
}

fn writable_citations(scope: &str) -> BTreeSet<String> {
    scope
        .lines()
        .filter_map(|line| {
            let (_, tiers) = line.split_once("拟引用")?;
            let (_, writable) = tiers.split_once("可写")?;
            let (_, cites) = writable.split_once([':', '：'])?;
            Some(cites.split_once("线索").map_or(cites, |(before, _)| before))
        })
        .flat_map(writing_citations)
        .collect()
}

fn verify_outline_scope(
    plan: &BTreeMap<String, PlannedSection>,
    outline: &str,
    draft: &str,
) -> Result<BTreeMap<String, BTreeSet<String>>, String> {
    let headings = draft_headings(outline);
    let mut approved = BTreeMap::new();
    for (index, heading) in headings.iter().enumerate() {
        let Some(id) = identified_section(plan, heading.title) else {
            continue;
        };
        let end = headings[index + 1..]
            .iter()
            .find(|next| {
                next.level <= heading.level || identified_section(plan, next.title).is_some()
            })
            .map_or(outline.len(), |next| next.line_start);
        let scope = outline[heading.body_start..end].trim();
        if scope.is_empty() || approved.insert(id, scope).is_some() {
            return Err(format!("{id} 与已批准的大纲范围不能唯一对应"));
        }
    }
    let mut used = BTreeMap::new();
    for (id, section) in manuscript_sections(plan, draft, true)? {
        let scope = approved
            .get(&id)
            .ok_or_else(|| format!("{id} 缺少已批准的大纲范围"))?;
        let body = section.split_once('\n').map_or("", |(_, rest)| rest);
        if !claim_ids(body).is_subset(&claim_ids(scope)) {
            return Err(format!("{id} 含批准范围外的学术论断"));
        }
        let citations = writing_citations(body);
        let allowed = writable_citations(scope);
        if !citations.is_subset(&allowed) || (!allowed.is_empty() && citations.is_empty()) {
            return Err(format!("{id} 缺少已批准的引用或引用超出大纲范围"));
        }
        used.insert(id, citations);
    }
    Ok(used)
}

fn ledger_items(data: &serde_json::Value) -> &[serde_json::Value] {
    data.as_array()
        .or_else(|| {
            ["records", "items", "entries", "notes", "papers"]
                .iter()
                .find_map(|key| data.get(*key)?.as_array())
        })
        .map(Vec::as_slice)
        .unwrap_or_default()
}

fn ledger_field<'a>(row: &'a serde_json::Value, name: &str) -> &'a str {
    row.get(name)
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .trim()
}

fn verify_reference_sources<'a>(
    roots: &WritingRoots,
    sources: &'a [WritingSourceStamp],
    citations: &BTreeSet<String>,
) -> Result<BTreeMap<String, [&'a WritingSourceStamp; 2]>, String> {
    use WritingSourceRoot::{Project, Worktree};
    let included = required_source(sources, INCLUSION, roots.resolve(INCLUSION, Project))?;
    let included: serde_json::Value =
        serde_json::from_str(&read_text_at(roots, included)?).map_err(|_| "纳入清单不可核实")?;
    let indexes = [Project, Worktree]
        .into_iter()
        .filter_map(|root| {
            let stamp = required_source(sources, NOTE_INDEX, root).ok()?;
            Some(
                read_text_at(roots, stamp)
                    .and_then(|text| {
                        serde_json::from_str::<serde_json::Value>(&text)
                            .map_err(|_| "笔记索引不可核实".to_string())
                    })
                    .map(|data| (root, data)),
            )
        })
        .collect::<Result<Vec<_>, _>>()?;
    let mut notes = BTreeMap::new();
    for (root, index) in &indexes {
        for row in ledger_items(index) {
            let key = ["bibKey", "key"]
                .into_iter()
                .map(|name| ledger_field(row, name))
                .find(|key| !key.is_empty());
            if let Some(key) = key {
                notes.entry(key).or_insert((*root, row));
            }
        }
    }
    let mut by_id: BTreeMap<String, Vec<_>> = BTreeMap::new();
    for row in ledger_items(&included) {
        by_id
            .entry(ledger_field(row, "id").to_lowercase())
            .or_default()
            .push(row);
    }
    let paths = sources
        .iter()
        .filter(|source| matches!(source.path.split_once('/'), Some(("notes" | "papers", _))))
        .map(|source| roots.source_path(source).map(|path| (path, source)))
        .collect::<Result<BTreeMap<_, _>, _>>()?;
    let mut bindings = BTreeMap::new();
    for citation in citations {
        let missing = || format!("引用 @{citation} 缺少已纳入的全文精读或原文版本");
        let &(root, note) = notes.get(citation.as_str()).ok_or_else(missing)?;
        let id = ledger_field(note, "id");
        let accepted = by_id.get(&id.to_lowercase()).is_some_and(|rows| {
            !id.is_empty()
                && rows.iter().all(|row| {
                    let manual = ledger_field(row, "manualDecision");
                    let decision = if manual.is_empty() {
                        ledger_field(row, "decision")
                    } else {
                        manual
                    };
                    matches!(
                        decision.to_ascii_lowercase().as_str(),
                        "include" | "included"
                    ) && !["retracted", "withdrawn", "isRetracted"]
                        .iter()
                        .any(|key| row.get(*key).and_then(serde_json::Value::as_bool) == Some(true))
                        && !["kind", "publicationStatus", "status"].iter().any(|key| {
                            matches!(
                                ledger_field(row, key).to_ascii_lowercase().as_str(),
                                "other" | "retracted" | "withdrawn" | "已撤回" | "已撤稿"
                            )
                        })
                })
        });
        if !accepted
            || !ledger_field(note, "fulltextStatus").eq_ignore_ascii_case("fulltext")
            || !matches!(
                ledger_field(note, "reviewStatus")
                    .to_ascii_lowercase()
                    .as_str(),
                "reviewed" | "done" | "read" | "complete" | "completed" | "已读" | "已完成"
            )
        {
            return Err(missing());
        }
        let item = crate::reader::spot_check_item_at(
            &roots.project,
            roots.root(root),
            root == Worktree,
            ledger_field(note, "notePath"),
            Some(id),
        )
        .map_err(|_| missing())?;
        let note_path = Path::new(&item.note_path);
        let pdf_path = item
            .pdf_path
            .as_deref()
            .map(Path::new)
            .ok_or_else(missing)?;
        let path_stamp = |path: &Path| {
            paths.get(path).copied().or_else(|| {
                paths
                    .iter()
                    .find(|(known, _)| {
                        crate::paths::same_path(&known.to_string_lossy(), &path.to_string_lossy())
                    })
                    .map(|(_, stamp)| *stamp)
            })
        };
        let note_stamp = path_stamp(note_path).ok_or_else(missing)?;
        let pdf_stamp = path_stamp(pdf_path)
            .filter(|stamp| item.source_version.as_deref() == Some(stamp.revision.as_str()))
            .ok_or_else(missing)?;
        bindings.insert(citation.clone(), [note_stamp, pdf_stamp]);
    }
    Ok(bindings)
}

fn verify_final_sources<'a>(
    roots: &WritingRoots,
    sources: &'a [WritingSourceStamp],
) -> Result<BTreeMap<String, BTreeSet<&'a WritingSourceStamp>>, String> {
    use WritingSourceRoot::{Project, Worktree};
    verify_sources(roots, sources)?;
    let draft = required_source(sources, DRAFT, Worktree)?;
    for (path, first) in [
        (OUTLINE, Project),
        (PLAN, Project),
        (BIB, Project),
        (INCLUSION, Project),
        (NOTE_INDEX, Project),
    ] {
        required_source(sources, path, roots.resolve(path, first))?;
    }
    let bib = required_source(sources, BIB, roots.resolve(BIB, Project))?;
    let (keys, duplicates) = crate::candidate_checks::parse_bibtex_keys(&read_text_at(roots, bib)?);
    let draft_text = read_text_at(roots, draft)?;
    let citations = writing_citations(&draft_text);
    let missing: Vec<_> = citations.difference(&keys).cloned().collect();
    if !missing.is_empty() {
        return Err(format!("稿件有无法核实的引用：{}", missing.join("、")));
    }
    if duplicates.iter().any(|key| citations.contains(key)) {
        return Err("稿件引用了重复的文献键，请先核对引文库".into());
    }
    let outline = required_source(sources, OUTLINE, roots.resolve(OUTLINE, Project))?;
    let plan = required_source(sources, PLAN, roots.resolve(PLAN, Project))?;
    let sections = verify_outline_scope(
        &planned_sections(roots, plan)?,
        &read_text_at(roots, outline)?,
        &draft_text,
    )?;
    let refs = verify_reference_sources(roots, sources, &citations)?;
    Ok(sections
        .into_iter()
        .map(|(id, keys)| {
            let bound = keys
                .iter()
                .filter_map(|key| refs.get(key))
                .flatten()
                .copied()
                .collect();
            (id, bound)
        })
        .collect())
}

fn current_sections(
    roots: &WritingRoots,
    sources: &[WritingSourceStamp],
    require_all: bool,
) -> Result<(BTreeMap<String, PlannedSection>, BTreeMap<String, String>), String> {
    let draft_fallback = WritingSourceStamp {
        root: WritingSourceRoot::Worktree,
        path: DRAFT.into(),
        revision: String::new(),
    };
    let plan_fallback = WritingSourceStamp {
        root: roots.resolve(PLAN, WritingSourceRoot::Project),
        path: PLAN.into(),
        revision: String::new(),
    };
    let draft_stamp =
        required_source(sources, DRAFT, draft_fallback.root).unwrap_or(&draft_fallback);
    let plan_stamp = required_source(sources, PLAN, plan_fallback.root).unwrap_or(&plan_fallback);
    let draft = read_text_at(roots, draft_stamp)?;
    let plan = planned_sections(roots, plan_stamp)?;
    let digests = manuscript_sections(&plan, &draft, require_all)?
        .into_iter()
        .map(|(id, text)| (id, format!("{:x}", Sha256::digest(text.as_bytes()))))
        .collect();
    Ok((plan, digests))
}

impl WritingDraftGate {
    fn apply(
        &mut self,
        roots: &WritingRoots,
        action: WritingDraftGateAction,
    ) -> Result<(), String> {
        match action {
            WritingDraftGateAction::Mode { mode } => {
                if mode == WritingDraftMode::Batch {
                    let (_, sections) = current_sections(roots, &[], false)?;
                    if !self.feedback.iter().any(|(id, entry)| {
                        entry.feedback == WritingDraftFeedback::Style
                            && sections.get(id) == Some(&entry.section_digest)
                            && verify_sources(roots, &entry.sources).is_ok()
                    }) {
                        return Err("请先通过一节试写的写法校准，再切换为批量起草".into());
                    }
                }
                self.mode = mode;
            }
            WritingDraftGateAction::Feedback {
                section_id,
                fingerprint,
                feedback,
                mut sources,
            } => {
                validate_section(&section_id, &fingerprint)?;
                required_source(&sources, DRAFT, WritingSourceRoot::Worktree)?;
                verify_sources(roots, &sources)?;
                let (_, mut sections) = current_sections(roots, &sources, false)?;
                let section_digest = sections
                    .remove(&section_id)
                    .ok_or("当前试写候选不含所选正文节")?;
                sources.retain(|source| source.path != DRAFT);
                self.feedback.insert(
                    section_id,
                    FeedbackRecord {
                        fingerprint,
                        feedback,
                        section_digest,
                        sources,
                    },
                );
                self.sealed_sources = None;
            }
            WritingDraftGateAction::Seal { sections, sources } => {
                let bindings = verify_final_sources(roots, &sources)?;
                let (plan, candidates) = current_sections(roots, &sources, true)?;
                let ids: BTreeSet<_> = plan.into_keys().collect();
                let supplied: BTreeSet<_> =
                    sections.iter().map(|row| row.section_id.clone()).collect();
                if ids != supplied || sections.len() != ids.len() {
                    return Err("统稿候选没有逐节覆盖大纲批准的正文范围".into());
                }
                let stamps: BTreeSet<_> = sources.iter().collect();
                let mut has_style_calibration = false;
                for row in sections {
                    validate_section(&row.section_id, &row.fingerprint)?;
                    let entry = self
                        .feedback
                        .get(&row.section_id)
                        .filter(|entry| {
                            entry.fingerprint == row.fingerprint
                                && entry.feedback.approves_claim()
                                && candidates.get(&row.section_id) == Some(&entry.section_digest)
                        })
                        .ok_or_else(|| format!("{} 缺少当前版本的论断确认", row.section_id))?;
                    has_style_calibration |= entry.feedback == WritingDraftFeedback::Style;
                    if !entry.sources.iter().all(|source| stamps.contains(source))
                        || !bindings[&row.section_id]
                            .iter()
                            .all(|source| entry.sources.contains(source))
                    {
                        return Err(format!("{} 的证据已换版，请重新核对", row.section_id));
                    }
                }
                if self.mode == WritingDraftMode::Batch && !has_style_calibration {
                    return Err("请先确认试写节的写法，再锁定统稿候选".into());
                }
                self.sealed_sources = Some(sources);
            }
        }
        Ok(())
    }
}

fn is_review_writing(project: &Path, name: &str) -> bool {
    crate::projects::read_config_at(project)
        .config
        .steps
        .iter()
        .any(|step| {
            step.workspace_name == name
                && step.skills.iter().any(|skill| skill == "review-writing")
                && step
                    .expected_artifacts
                    .iter()
                    .any(|path| path.replace('\\', "/").trim_start_matches("./") == DRAFT)
        })
}

fn state_path(id: &str) -> Result<PathBuf, String> {
    let id = uuid::Uuid::parse_str(id).map_err(|_| "写作工作区编号无效")?;
    Ok(crate::review_contract::pending_dir()?
        .join("writing-gates")
        .join(format!("{id}.json")))
}

fn read_gate(path: &Path) -> Result<WritingDraftGate, String> {
    match fs::read(path) {
        Ok(bytes) => {
            serde_json::from_slice(&bytes).map_err(|e| format!("写作裁决记录无法解析：{e}"))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(WritingDraftGate::default()),
        Err(e) => Err(format!("写作裁决记录无法读取：{e}")),
    }
}

fn workspace_roots(id: &str) -> Result<WritingRoots, String> {
    let conn = db()?;
    let w = get_workspace(&conn, id)?;
    let repo = live_repo_in(Some(&conn), &w);
    let worktree = Path::new(&w.worktree_path);
    if w.status != "active" || !is_review_writing(&repo, &w.name) {
        return Err("写作裁决仅适用于已登记的活跃综述写作工作区".into());
    }
    gitdir_matches_repo(worktree, &repo)?;
    WritingRoots::new(&repo, worktree)
}

#[tauri::command]
pub async fn writing_draft_gate_read(id: String) -> Result<WritingDraftGateDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        workspace_roots(&id)?;
        read_gate(&state_path(&id)?).map(Into::into)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn writing_draft_gate_save(
    id: String,
    action: WritingDraftGateAction,
) -> Result<WritingDraftGateDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let roots = workspace_roots(&id)?;
        let _apply = crate::review_contract::apply_lock(&roots.project)?;
        let _process = WRITE_LOCK.lock().map_err(|_| "写作裁决记录锁异常")?;
        let path = state_path(&id)?;
        let mut gate = read_gate(&path)?;
        gate.apply(&roots, action)?;
        let bytes = serde_json::to_vec(&gate).map_err(|e| e.to_string())?;
        crate::storage::atomic_write(&path, &bytes, true)?;
        Ok(gate.into())
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(super) fn verify_merge(
    w: &WorkspaceDto,
    repo: &Path,
    touched: &[String],
    copied: &[String],
) -> Result<(), String> {
    let has_draft = touched.iter().chain(copied).any(|path| path == DRAFT);
    if !has_draft || !is_review_writing(repo, &w.name) {
        return Ok(());
    }
    let gate = read_gate(&state_path(&w.id)?)?;
    let sources = gate
        .sealed_sources
        .ok_or("请先在写作试写与统稿门禁内完成作者裁决，并锁定当前统稿候选")?;
    let roots = WritingRoots::new(repo, Path::new(&w.worktree_path))?;
    verify_final_sources(&roots, &sources).map(|_| ())
}

#[cfg(test)]
mod tests;
