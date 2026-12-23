//! 科研文档四段归因与科学结构化差异（M1a · 四段哨兵，2026-12-14）：
//! - 四段归因模型：明确人工修改（开工前）/ 主对话关联修改 / 子会话候选修改 / 混合或来源不明（绝不豁免）；
//!   两栏呈现：需要你审阅（含来源不明醒目标签）vs 灰色自己改的（仅证据确凿的开工前人工修改）。
//! - 守住 R02（AI 执行期间用户/外部改稿归入混合/来源不明，绝不自动豁免为人工修改）
//!   与 R03（发送前快照超时或缺失时整轮归入来源不明，绝不豁免）。
//! - 面向 `.md` / `.tex` / `.qmd` 提取数字事实与引用键并做确定性差异比对（零外部正则依赖）。

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

/// 四段归因桶
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttributionBucket {
    /// 明确人工修改（开工前已存在的脏改动，且在 AI 回合中未被再次改动）
    ExplicitHuman,
    /// 主对话关联修改（发送前快照完整，且仅由主对话可写回合改动）
    MainAgent,
    /// 子会话候选修改（独立工作副本/分支的候选改动）
    SubSessionCandidate,
    /// 混合或来源不明（绝不豁免：执行中外部改稿 R02、快照超时 R03、非 Git 缺基线/超限）
    MixedOrUnknown,
}

/// 界面两栏呈现分流
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UiReviewGroup {
    /// 需要你审阅（含 MainAgent / SubSessionCandidate / MixedOrUnknown）
    NeedsReview,
    /// 灰色自己改的（仅限证据确凿的 ExplicitHuman）
    HumanOnlyGray,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnOrigin {
    MainWritableTurn,
    SubSessionCandidate,
}

#[derive(Debug, Clone)]
pub struct FileAttributionInput {
    pub path: String,
    pub origin: TurnOrigin,
    /// 发送前基线快照是否在同步预算内成功完成（false 触发 R03，全部落入 MixedOrUnknown）
    pub snapshot_before_send: bool,
    /// 是否是开工前就已经存在的未提交改动（由发送前快照证明）
    pub dirty_before_turn: bool,
    /// 开工前基线哈希（snapshot_before_send=true 时才有可信值）
    pub pre_turn_hash: Option<String>,
    /// 本轮 AI 完成后观察到的文件哈希（例如工作树当前哈希）
    pub post_turn_hash: Option<String>,
    /// 若本轮已知 AI 写入后的预期哈希，或审计监听检测到执行期间发生了外部修改（R02）
    pub external_edit_during_turn: bool,
    /// 候选/文件是否属于非 Git 超大未覆盖项（R04）
    pub uncovered_by_scan: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttributedFile {
    pub path: String,
    pub bucket: AttributionBucket,
    pub ui_group: UiReviewGroup,
    pub unknown_source_badge: bool,
    pub reason: String,
}

/// 四段归因判定纯函数（核心不变量：无证据即未知，绝不把不明改动豁免为纯人工修改）
pub fn classify_file_attribution(input: &FileAttributionInput) -> AttributedFile {
    let make = |bucket: AttributionBucket, reason: &str| {
        let ui_group = match bucket {
            AttributionBucket::ExplicitHuman => UiReviewGroup::HumanOnlyGray,
            AttributionBucket::MainAgent
            | AttributionBucket::SubSessionCandidate
            | AttributionBucket::MixedOrUnknown => UiReviewGroup::NeedsReview,
        };
        AttributedFile {
            path: input.path.clone(),
            bucket,
            ui_group,
            unknown_source_badge: bucket == AttributionBucket::MixedOrUnknown,
            reason: reason.to_string(),
        }
    };

    if input.uncovered_by_scan {
        return make(
            AttributionBucket::MixedOrUnknown,
            "文件超出非 Git 扫描覆盖上限或无法读取，归入来源不明（绝不豁免）",
        );
    }

    // R03：发送前快照超时/缺失 → 整轮无法证明哪些改动在开工前存在，全部归入来源不明
    if !input.snapshot_before_send {
        return make(
            AttributionBucket::MixedOrUnknown,
            "本轮发送前没有留下可用的存档，分不清哪些改动是开工前就有的，归入来源不明（绝不豁免）",
        );
    }

    // R02：AI 执行期间检测到外部/人工改稿 → 归入混合/来源不明，绝不自动豁免为纯人工修改
    if input.external_edit_during_turn {
        return make(
            AttributionBucket::MixedOrUnknown,
            "AI 执行期间检测到外部修改，归入混合/来源不明（绝不豁免）",
        );
    }

    let changed_during_turn = match (&input.pre_turn_hash, &input.post_turn_hash) {
        (Some(pre), Some(post)) => pre != post,
        (None, None) => false,
        _ => true,
    };

    // 开工前原本就脏，且本轮又发生变动 → 人机混合，绝不豁免
    if input.dirty_before_turn && changed_during_turn {
        return make(
            AttributionBucket::MixedOrUnknown,
            "开工前已有本地改动且本轮继续被修改，归入混合/来源不明（绝不豁免）",
        );
    }

    // 仅当开工前已脏、发送前基线完整、本轮零变动且无外部改稿，才可确认为明确人工修改
    if input.dirty_before_turn && !changed_during_turn {
        return make(
            AttributionBucket::ExplicitHuman,
            "发送前快照证实改动在开工前已存在且本轮未再改动",
        );
    }

    if !changed_during_turn {
        return make(
            AttributionBucket::MixedOrUnknown,
            "缺少有效的轮内变更基线证据，归入来源不明（绝不豁免）",
        );
    }

    match input.origin {
        TurnOrigin::MainWritableTurn => make(
            AttributionBucket::MainAgent,
            "发送前快照完整，改动发生在主对话可写回合内",
        ),
        TurnOrigin::SubSessionCandidate => make(
            AttributionBucket::SubSessionCandidate,
            "改动来自隔离子会话候选分支",
        ),
    }
}

/// 将四段归因列表分流为两栏视图（左/主区「要你看」，灰区「自己改的」）
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TwoColumnAttributionDto {
    #[serde(default)]
    pub snapshot_before_send: bool,
    #[serde(default)]
    pub dirty_before_turn: Option<bool>,
    #[serde(default)]
    pub external_edit_during_turn: Option<bool>,
    pub needs_review: Vec<AttributedFile>,
    pub human_only_gray: Vec<AttributedFile>,
}

pub fn split_two_columns(files: Vec<AttributedFile>) -> TwoColumnAttributionDto {
    let mut out = TwoColumnAttributionDto::default();
    for f in files {
        match f.ui_group {
            UiReviewGroup::NeedsReview => out.needs_review.push(f),
            UiReviewGroup::HumanOnlyGray => out.human_only_gray.push(f),
        }
    }
    out
}

// ===== 科研文档结构化提取与差异（.md / .qmd / .tex） =====

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SciDocKind {
    Markdown,
    Latex,
}

pub fn sci_doc_kind(path: &Path) -> Option<SciDocKind> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "md" | "markdown" | "qmd" => Some(SciDocKind::Markdown),
        "tex" | "ltx" => Some(SciDocKind::Latex),
        _ => None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NumericFact {
    pub line: usize,
    pub raw: String,
    pub category: String,
    pub context: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NumericChange {
    pub line: usize,
    pub before: String,
    pub after: String,
    pub category: String,
    pub context: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSciDiff {
    pub path: String,
    pub citations_added: Vec<String>,
    pub citations_removed: Vec<String>,
    pub numbers_added: Vec<NumericFact>,
    pub numbers_removed: Vec<NumericFact>,
    pub numbers_changed: Vec<NumericChange>,
}

/// 剥离非正文区域（保持行号 1:1 对齐）：
/// - Markdown/Quarto：YAML frontmatter、围栏代码块、行内代码、HTML 注释、链接目标 URL
/// - LaTeX：verbatim/lstlisting 环境、`\verb|...|`、`\url{...}`、行尾 `%` 注释
fn strip_non_prose_preserve_lines(text: &str, kind: SciDocKind) -> Vec<String> {
    let raw_lines: Vec<&str> = text.lines().collect();
    let mut out = Vec::with_capacity(raw_lines.len());
    match kind {
        SciDocKind::Markdown => {
            let mut in_frontmatter = false;
            let mut in_fence: Option<char> = None;
            let mut in_html_comment = false;
            for (idx, &line) in raw_lines.iter().enumerate() {
                let trimmed = line.trim();
                if idx == 0 && trimmed == "---" {
                    in_frontmatter = true;
                    out.push(String::new());
                    continue;
                }
                if in_frontmatter {
                    if trimmed == "---" || trimmed == "..." {
                        in_frontmatter = false;
                    }
                    out.push(String::new());
                    continue;
                }
                if let Some(ch) = in_fence {
                    if trimmed.starts_with(ch) && trimmed.chars().take_while(|c| *c == ch).count() >= 3 {
                        in_fence = None;
                    }
                    out.push(String::new());
                    continue;
                }
                if trimmed.starts_with("```") {
                    in_fence = Some('`');
                    out.push(String::new());
                    continue;
                }
                if trimmed.starts_with("~~~") {
                    in_fence = Some('~');
                    out.push(String::new());
                    continue;
                }
                let cleaned = strip_md_inline(line, &mut in_html_comment);
                out.push(cleaned);
            }
        }
        SciDocKind::Latex => {
            let mut in_verbatim = false;
            for &line in &raw_lines {
                let trimmed = line.trim();
                if !in_verbatim
                    && (trimmed.contains("\\begin{verbatim}")
                        || trimmed.contains("\\begin{lstlisting}")
                        || trimmed.contains("\\begin{minted}"))
                {
                    in_verbatim = true;
                    out.push(String::new());
                    continue;
                }
                if in_verbatim {
                    if trimmed.contains("\\end{verbatim}")
                        || trimmed.contains("\\end{lstlisting}")
                        || trimmed.contains("\\end{minted}")
                    {
                        in_verbatim = false;
                    }
                    out.push(String::new());
                    continue;
                }
                out.push(strip_latex_inline(line));
            }
        }
    }
    out
}

fn strip_md_inline(line: &str, in_html_comment: &mut bool) -> String {
    let mut s = line.to_string();
    // HTML 注释（可跨行）
    loop {
        if *in_html_comment {
            if let Some(end) = s.find("-->") {
                s = s[end + 3..].to_string();
                *in_html_comment = false;
            } else {
                return String::new();
            }
        } else if let Some(start) = s.find("<!--") {
            let before = &s[..start];
            let rest = &s[start + 4..];
            if let Some(end) = rest.find("-->") {
                s = format!("{before} {}", &rest[end + 3..]);
            } else {
                *in_html_comment = true;
                s = before.to_string();
                break;
            }
        } else {
            break;
        }
    }
    // 剥离行内代码 `...`
    let mut no_code = String::with_capacity(s.len());
    let mut in_bt = false;
    for ch in s.chars() {
        if ch == '`' {
            in_bt = !in_bt;
            no_code.push(' ');
        } else if !in_bt {
            no_code.push(ch);
        }
    }
    // 剥离 markdown 链接 URL `](...)` 避免 URL 内版本号/日期混入数值
    let bytes = no_code.as_bytes();
    let mut final_s = String::with_capacity(no_code.len());
    let mut i = 0;
    while i < bytes.len() {
        if i + 1 < bytes.len() && bytes[i] == b']' && bytes[i + 1] == b'(' {
            final_s.push(']');
            i += 2;
            let mut depth = 1usize;
            while i < bytes.len() && depth > 0 {
                if bytes[i] == b'(' {
                    depth += 1;
                } else if bytes[i] == b')' {
                    depth -= 1;
                }
                i += 1;
            }
            continue;
        }
        let ch = no_code[i..].chars().next().unwrap();
        final_s.push(ch);
        i += ch.len_utf8();
    }
    final_s
}

fn strip_latex_inline(line: &str) -> String {
    // 去掉未转义的 % 注释
    let mut no_comment = String::with_capacity(line.len());
    let mut escaped = false;
    for ch in line.chars() {
        if ch == '\\' && !escaped {
            escaped = true;
            no_comment.push(ch);
            continue;
        }
        if ch == '%' && !escaped {
            break;
        }
        escaped = false;
        no_comment.push(ch);
    }
    // 去掉 \verb|...| 与 \url{...}
    let mut s = no_comment;
    for cmd in ["\\url{", "\\href{"] {
        while let Some(pos) = s.find(cmd) {
            let after = &s[pos + cmd.len()..];
            if let Some(end) = after.find('}') {
                s = format!("{} {}", &s[..pos], &after[end + 1..]);
            } else {
                break;
            }
        }
    }
    while let Some(pos) = s.find("\\verb") {
        let rest = &s[pos + 5..];
        let mut chars = rest.chars();
        if let Some(delim) = chars.next() {
            let after_delim = &rest[delim.len_utf8()..];
            if let Some(end) = after_delim.find(delim) {
                s = format!("{} {}", &s[..pos], &after_delim[end + delim.len_utf8()..]);
                continue;
            }
        }
        break;
    }
    s
}

fn is_cross_ref_or_non_cite_key(key: &str) -> bool {
    let low = key.to_ascii_lowercase();
    for prefix in ["fig-", "tbl-", "eq-", "sec-", "lst-", "thm-", "lem-", "cor-", "prp-", "cnj-", "def-", "exm-", "exr-"] {
        if low.starts_with(prefix) {
            return true;
        }
    }
    // 排除纯化学式/短标记（如 @MoS2、@VN：不含 4 位年份且无连字符/下划线）
    let has_four_digits = key
        .as_bytes()
        .windows(4)
        .any(|w| w.iter().all(|b| b.is_ascii_digit()));
    if !has_four_digits && !key.contains('-') && !key.contains('_') && !key.contains(':') && key.len() <= 6 {
        return true;
    }
    false
}

fn valid_cite_key_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | ':' | '.')
}

/// 按原文行号提取 Markdown 引用，跳过代码块与注释。
pub(crate) fn markdown_citation_lines(text: &str) -> BTreeSet<(usize, String)> {
    strip_non_prose_preserve_lines(text, SciDocKind::Markdown).into_iter().enumerate()
        .flat_map(|(index, line)| extract_citations(Path::new("manuscript.md"), &line).into_iter().map(move |key| (index + 1, key)))
        .collect()
}

/// 提取文档中的所有引用键（自动跳过代码块、注释、交叉引用 `@fig-1`、邮箱与无年份化学式）
pub fn extract_citations(path: &Path, text: &str) -> BTreeSet<String> {
    let Some(kind) = sci_doc_kind(path) else {
        return BTreeSet::new();
    };
    let lines = strip_non_prose_preserve_lines(text, kind);
    let mut keys = BTreeSet::new();
    match kind {
        SciDocKind::Markdown => {
            for line in lines {
                let bytes = line.as_bytes();
                let mut i = 0;
                while i < bytes.len() {
                    if bytes[i] == b'@' {
                        // 跳过邮箱（@ 前紧邻字母数字或点）
                        let prev_alnum = i > 0
                            && (bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'.' || bytes[i - 1] == b'_');
                        if !prev_alnum {
                            let start = i + 1;
                            let mut end = start;
                            while end < bytes.len() {
                                let ch = line[end..].chars().next().unwrap();
                                if valid_cite_key_char(ch) {
                                    end += ch.len_utf8();
                                } else {
                                    break;
                                }
                            }
                            let key = line[start..end].trim_end_matches('.');
                            if !key.is_empty()
                                && key.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
                                && !is_cross_ref_or_non_cite_key(key)
                            {
                                keys.insert(key.to_string());
                            }
                            i = end;
                            continue;
                        }
                    }
                    i += 1;
                }
            }
        }
        SciDocKind::Latex => {
            const CITE_CMDS: &[&str] = &[
                "\\cite",
                "\\citep",
                "\\citet",
                "\\citealp",
                "\\citealt",
                "\\citeauthor",
                "\\citeyear",
                "\\parencite",
                "\\textcite",
                "\\autocite",
                "\\footcite",
                "\\nocite",
            ];
            for line in lines {
                let mut pos = 0;
                while let Some(rel) = line[pos..].find('\\') {
                    let abs = pos + rel;
                    let rest = &line[abs..];
                    let matched = CITE_CMDS.iter().find_map(|cmd| {
                        let after = rest.strip_prefix(cmd)?;
                        let after = after.strip_prefix('*').unwrap_or(after);
                        let next = after.chars().next()?;
                        if matches!(next, '[' | '{') {
                            Some(after)
                        } else {
                            None
                        }
                    });
                    if let Some(mut after) = matched {
                        // 跳过最多两个可选方括号参数 [see][p. 4]
                        for _ in 0..2 {
                            let trimmed = after.trim_start();
                            if let Some(in_br) = trimmed.strip_prefix('[') {
                                if let Some(close) = in_br.find(']') {
                                    after = &in_br[close + 1..];
                                    continue;
                                }
                            }
                            break;
                        }
                        if let Some(in_brace) = after.trim_start().strip_prefix('{') {
                            if let Some(close) = in_brace.find('}') {
                                for raw_k in in_brace[..close].split(',') {
                                    let k = raw_k.trim();
                                    if !k.is_empty() && k != "*" {
                                        keys.insert(k.to_string());
                                    }
                                }
                                pos = abs + 1;
                                continue;
                            }
                        }
                    }
                    pos = abs + 1;
                }
            }
        }
    }
    keys
}

fn clean_numeric_probe_line(line: &str, kind: SciDocKind) -> String {
    let mut s = line.trim().to_string();
    // 跳过 Markdown 标题编号（如 `## 2.1 Results`）与有序列表前缀（如 `1. `）
    if kind == SciDocKind::Markdown {
        if s.starts_with('#') {
            let body = s.trim_start_matches('#').trim_start();
            // 剥离开头章节号如 `2.1 `
            let rest = body.trim_start_matches(|c: char| c.is_ascii_digit() || c == '.');
            if rest.len() < body.len() && rest.starts_with(' ') {
                s = rest.trim_start().to_string();
            }
        } else {
            let digits = s.chars().take_while(|c| c.is_ascii_digit()).count();
            if digits > 0 {
                let after = &s[digits..];
                if after.starts_with(". ") || after.starts_with(") ") {
                    s = after[2..].to_string();
                }
            }
        }
        // 剥离 [@Key2024] 引用块以免把引用年份当数值事实
        let mut out = String::with_capacity(s.len());
        let mut i = 0;
        let bytes = s.as_bytes();
        while i < bytes.len() {
            if bytes[i] == b'[' && s[i..].contains('@') {
                if let Some(end) = s[i..].find(']') {
                    let inner = &s[i + 1..i + end];
                    if inner.contains('@') {
                        out.push(' ');
                        i += end + 1;
                        continue;
                    }
                }
            }
            let ch = s[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
        s = out;
    } else {
        // LaTeX：展开简单排版间距与 \text{...} 方便抓带单位数字
        s = s
            .replace("\\,", " ")
            .replace("\\;", " ")
            .replace("~", " ")
            .replace("\\text{", "")
            .replace("\\mathrm{", "")
            .replace("\\times", "×")
            .replace("\\%", "%");
        // 剥离 \cite*{...} 避免年份被当作数值
        while let Some(pos) = s.find("\\cite") {
            if let Some(end) = s[pos..].find('}') {
                s = format!("{} {}", &s[..pos], &s[pos + end + 1..]);
            } else {
                break;
            }
        }
    }
    s
}

const SCI_UNITS: &[&str] = &[
    "ev", "mev", "kev", "kj/mol", "kcal/mol", "nm", "um", "mm", "cm", "pm", "å", "a",
    "ms", "s", "min", "h", "hr", "hz", "khz", "mhz", "ghz", "k", "°c", "pa", "kpa", "mpa", "gpa",
    "mg", "g", "kg", "ml", "l", "mol", "mmol", "m", "v", "mv", "ma", "w", "mw", "mah/g",
    "kb", "mb", "gb", "tb", "tokens", "x",
];

fn is_sci_unit(tok: &str) -> bool {
    let clean = tok
        .trim_matches(|c: char| matches!(c, ',' | '.' | ';' | ':' | ')' | ']' | '}' | '。' | '，' | '；' | '）'))
        .to_ascii_lowercase();
    SCI_UNITS.contains(&clean.as_str())
}

fn parse_number_token(tok: &str) -> Option<(String, &'static str)> {
    let clean = tok.trim_matches(|c: char| matches!(c, ',' | ';' | ':' | '(' | ')' | '[' | ']' | '{' | '}' | '。' | '，' | '；' | '（' | '）' | '$'));
    let clean = clean.trim_end_matches('.');
    if clean.is_empty() {
        return None;
    }
    if let Some(num) = clean.strip_suffix('%') {
        if is_plain_number(num) {
            return Some((clean.to_string(), "percent"));
        }
    }
    if is_plain_number(clean) {
        return Some((clean.to_string(), "number"));
    }
    // 紧贴单位（如 `2.35eV`, `143GB`, `500ms`）
    let num_end = clean
        .char_indices()
        .take_while(|&(idx, c)| {
            c.is_ascii_digit()
                || matches!(c, '.' | 'e' | 'E')
                || (idx == 0 && matches!(c, '+' | '-' | '±'))
        })
        .last()
        .map(|(idx, c)| idx + c.len_utf8())
        .unwrap_or(0);
    if num_end > 0 && num_end < clean.len() {
        let (num_part, unit_part) = clean.split_at(num_end);
        // 处理 `2.35eV` 里 `e` 被吞进 num_part 的情况
        let (num_part, unit_part) = if (num_part.ends_with('e') || num_part.ends_with('E'))
            && unit_part.eq_ignore_ascii_case("v")
        {
            (&clean[..num_end - 1], &clean[num_end - 1..])
        } else {
            (num_part, unit_part)
        };
        if is_plain_number(num_part) && is_sci_unit(unit_part) {
            return Some((format!("{num_part} {unit_part}"), "measurement"));
        }
    }
    None
}

fn is_plain_number(s: &str) -> bool {
    let s = s.trim_start_matches(['+', '-', '±']);
    if s.is_empty() || !s.chars().any(|c| c.is_ascii_digit()) {
        return false;
    }
    s.parse::<f64>().is_ok()
}

fn clip_context(line: &str) -> String {
    let t = line.trim();
    if t.chars().count() <= 96 {
        t.to_string()
    } else {
        format!("{}…", t.chars().take(95).collect::<String>())
    }
}

/// 从科研文档提取数值事实（p 值、样本量 n、置信区间 CI、百分比、带单位测量值与小数）
pub fn extract_numeric_facts(path: &Path, text: &str) -> Vec<NumericFact> {
    let Some(kind) = sci_doc_kind(path) else {
        return Vec::new();
    };
    let lines = strip_non_prose_preserve_lines(text, kind);
    let mut facts = Vec::new();
    for (idx, raw_line) in lines.iter().enumerate() {
        let line_no = idx + 1;
        let probed = clean_numeric_probe_line(raw_line, kind);
        if probed.is_empty() {
            continue;
        }
        let ctx = clip_context(raw_line);
        let tokens: Vec<&str> = probed.split_whitespace().collect();
        let mut i = 0;
        while i < tokens.len() {
            let tok_low = tokens[i]
                .trim_matches(|c: char| matches!(c, '(' | ')' | '[' | ']' | ',' | ';' | '$' | '*'))
                .to_ascii_lowercase();
            // 1. p-value: `p < 0.001` / `p = 0.042` / `p <= 0.05`
            if (tok_low == "p" || tok_low == "p-value")
                && i + 2 < tokens.len()
                && matches!(tokens[i + 1], "<" | "=" | "<=" | ">" | ">=" | "≤" | "≥")
            {
                if let Some((num, _)) = parse_number_token(tokens[i + 2]) {
                    facts.push(NumericFact {
                        line: line_no,
                        raw: format!("p {} {num}", tokens[i + 1]),
                        category: "p_value".into(),
                        context: ctx.clone(),
                    });
                    i += 3;
                    continue;
                }
            }
            // 2. Sample size: `n = 48` / `N = 120`
            if tok_low == "n" && i + 2 < tokens.len() && tokens[i + 1] == "=" {
                if let Some((num, _)) = parse_number_token(tokens[i + 2]) {
                    facts.push(NumericFact {
                        line: line_no,
                        raw: format!("n = {num}"),
                        category: "sample_size".into(),
                        context: ctx.clone(),
                    });
                    i += 3;
                    continue;
                }
            }
            // 3. Confidence interval: `95% CI [1.12, 2.45]`
            if tok_low.ends_with('%') && i + 1 < tokens.len() && tokens[i + 1].eq_ignore_ascii_case("ci") {
                let tail: String = tokens[i + 2..tokens.len().min(i + 5)].join(" ");
                if let Some(open) = tail.find('[') {
                    if let Some(close) = tail[open..].find(']') {
                        let bracket = &tail[open..=open + close];
                        facts.push(NumericFact {
                            line: line_no,
                            raw: format!("{} CI {bracket}", tokens[i].trim_matches(|c: char| matches!(c, '(' | ','))),
                            category: "ci".into(),
                            context: ctx.clone(),
                        });
                        i += 4;
                        continue;
                    }
                }
            }
            // 4. General number / percentage / measurement with trailing unit
            if let Some((num, mut cat)) = parse_number_token(tokens[i]) {
                let mut raw = num;
                if cat == "number" && i + 1 < tokens.len() && is_sci_unit(tokens[i + 1]) {
                    let unit = tokens[i + 1].trim_matches(|c: char| matches!(c, ',' | '.' | ';' | ':' | ')' | ']' | '}' | '。' | '，'));
                    raw = format!("{raw} {unit}");
                    cat = "measurement";
                    i += 1;
                }
                // 跳过孤立的常见年份（1900..=2099）和单位缺失的个位整数，减少非科学数字噪音
                let skip_plain_int = cat == "number"
                    && !raw.contains('.')
                    && !raw.contains('e')
                    && !raw.contains('E')
                    && raw.parse::<i64>().is_ok_and(|v| (1900..=2099).contains(&v) || v.abs() < 10);
                if !skip_plain_int {
                    facts.push(NumericFact {
                        line: line_no,
                        raw,
                        category: cat.into(),
                        context: ctx.clone(),
                    });
                }
            }
            i += 1;
        }
    }
    facts
}

/// 对比同一份科研文档修改前后的引用键与数值事实差异
pub fn compute_sci_diff(path: &Path, before_text: &str, after_text: &str) -> FileSciDiff {
    let before_cites = extract_citations(path, before_text);
    let after_cites = extract_citations(path, after_text);
    let citations_added: Vec<String> = after_cites.difference(&before_cites).cloned().collect();
    let citations_removed: Vec<String> = before_cites.difference(&after_cites).cloned().collect();

    let before_nums = extract_numeric_facts(path, before_text);
    let after_nums = extract_numeric_facts(path, after_text);

    // 多重集合抵消未变数值（按 raw 精确抵消）
    let mut after_counts: BTreeMap<String, usize> = BTreeMap::new();
    for f in &after_nums {
        *after_counts.entry(f.raw.clone()).or_insert(0) += 1;
    }
    let mut unmatched_before = Vec::new();
    for f in before_nums {
        if let Some(c) = after_counts.get_mut(&f.raw).filter(|c| **c > 0) {
            *c -= 1;
        } else {
            unmatched_before.push(f);
        }
    }
    let mut before_counts: BTreeMap<String, usize> = BTreeMap::new();
    for f in &unmatched_before {
        *before_counts.entry(f.raw.clone()).or_insert(0) += 1;
    }
    let mut after_rem_counts: BTreeMap<String, usize> = BTreeMap::new();
    for f in &after_nums {
        *after_rem_counts.entry(f.raw.clone()).or_insert(0) += 1;
    }
    // 重新按 before_nums 精确抵消得出 unmatched_after
    let mut b_orig: BTreeMap<String, usize> = BTreeMap::new();
    for f in extract_numeric_facts(path, before_text) {
        *b_orig.entry(f.raw).or_insert(0) += 1;
    }
    let mut unmatched_after = Vec::new();
    for f in after_nums {
        if let Some(c) = b_orig.get_mut(&f.raw).filter(|c| **c > 0) {
            *c -= 1;
        } else {
            unmatched_after.push(f);
        }
    }

    // 同行同类（如同一行 p_value / sample_size / ci / measurement）优先配对为 Changed
    let mut used_after = vec![false; unmatched_after.len()];
    let mut numbers_changed = Vec::new();
    let mut numbers_removed = Vec::new();
    for bf in unmatched_before {
        let pair_idx = unmatched_after.iter().enumerate().find_map(|(idx, af)| {
            (!used_after[idx] && af.category == bf.category && af.line.abs_diff(bf.line) <= 2)
                .then_some(idx)
        });
        if let Some(idx) = pair_idx {
            used_after[idx] = true;
            let af = &unmatched_after[idx];
            numbers_changed.push(NumericChange {
                line: af.line,
                before: bf.raw,
                after: af.raw.clone(),
                category: af.category.clone(),
                context: af.context.clone(),
            });
        } else {
            numbers_removed.push(bf);
        }
    }
    let numbers_added: Vec<NumericFact> = unmatched_after
        .into_iter()
        .enumerate()
        .filter_map(|(idx, af)| (!used_after[idx]).then_some(af))
        .collect();

    FileSciDiff {
        path: path.to_string_lossy().replace('\\', "/"),
        citations_added,
        citations_removed,
        numbers_added,
        numbers_removed,
        numbers_changed,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn r02_external_human_edit_during_ai_turn_is_never_exempted() {
        let res = classify_file_attribution(&FileAttributionInput {
            path: "manuscript/draft.md".into(),
            origin: TurnOrigin::MainWritableTurn,
            snapshot_before_send: true,
            dirty_before_turn: false,
            pre_turn_hash: Some("h1".into()),
            post_turn_hash: Some("h2".into()),
            external_edit_during_turn: true,
            uncovered_by_scan: false,
        });
        assert_eq!(res.bucket, AttributionBucket::MixedOrUnknown);
        assert_eq!(res.ui_group, UiReviewGroup::NeedsReview);
        assert!(res.unknown_source_badge);

        // 即使开工前本来就脏，若本轮继续变动，也归入混合/来源不明，不得放进灰色人工区
        let mixed = classify_file_attribution(&FileAttributionInput {
            path: "manuscript/draft.md".into(),
            origin: TurnOrigin::MainWritableTurn,
            snapshot_before_send: true,
            dirty_before_turn: true,
            pre_turn_hash: Some("h1".into()),
            post_turn_hash: Some("h2".into()),
            external_edit_during_turn: false,
            uncovered_by_scan: false,
        });
        assert_eq!(mixed.bucket, AttributionBucket::MixedOrUnknown);
        assert_eq!(mixed.ui_group, UiReviewGroup::NeedsReview);
    }

    #[test]
    fn r03_missing_pre_send_snapshot_routes_all_edits_to_unknown_never_exempted() {
        let res = classify_file_attribution(&FileAttributionInput {
            path: "manuscript/results.qmd".into(),
            origin: TurnOrigin::MainWritableTurn,
            snapshot_before_send: false,
            dirty_before_turn: true,
            pre_turn_hash: None,
            post_turn_hash: Some("h2".into()),
            external_edit_during_turn: false,
            uncovered_by_scan: false,
        });
        assert_eq!(res.bucket, AttributionBucket::MixedOrUnknown);
        assert_eq!(res.ui_group, UiReviewGroup::NeedsReview);
        assert!(res.unknown_source_badge);
        assert!(!res.reason.contains("snapshotBeforeSend"), "界面会显示这句，不露内部字段名");
    }

    #[test]
    fn four_segment_model_splits_into_two_clean_ui_columns() {
        let human = classify_file_attribution(&FileAttributionInput {
            path: "notes/idea.md".into(),
            origin: TurnOrigin::MainWritableTurn,
            snapshot_before_send: true,
            dirty_before_turn: true,
            pre_turn_hash: Some("h-pre".into()),
            post_turn_hash: Some("h-pre".into()),
            external_edit_during_turn: false,
            uncovered_by_scan: false,
        });
        let main = classify_file_attribution(&FileAttributionInput {
            path: "manuscript/intro.md".into(),
            origin: TurnOrigin::MainWritableTurn,
            snapshot_before_send: true,
            dirty_before_turn: false,
            pre_turn_hash: Some("h1".into()),
            post_turn_hash: Some("h2".into()),
            external_edit_during_turn: false,
            uncovered_by_scan: false,
        });
        let sub = classify_file_attribution(&FileAttributionInput {
            path: "manuscript/methods.tex".into(),
            origin: TurnOrigin::SubSessionCandidate,
            snapshot_before_send: true,
            dirty_before_turn: false,
            pre_turn_hash: Some("h1".into()),
            post_turn_hash: Some("h3".into()),
            external_edit_during_turn: false,
            uncovered_by_scan: false,
        });
        let unknown = classify_file_attribution(&FileAttributionInput {
            path: "data/raw_xrd.bin".into(),
            origin: TurnOrigin::SubSessionCandidate,
            snapshot_before_send: true,
            dirty_before_turn: false,
            pre_turn_hash: None,
            post_turn_hash: None,
            external_edit_during_turn: false,
            uncovered_by_scan: true,
        });

        assert_eq!(human.bucket, AttributionBucket::ExplicitHuman);
        assert_eq!(main.bucket, AttributionBucket::MainAgent);
        assert_eq!(sub.bucket, AttributionBucket::SubSessionCandidate);
        assert_eq!(unknown.bucket, AttributionBucket::MixedOrUnknown);

        let cols = split_two_columns(vec![human, main, sub, unknown]);
        assert_eq!(cols.human_only_gray.len(), 1);
        assert_eq!(cols.human_only_gray[0].path, "notes/idea.md");
        assert_eq!(cols.needs_review.len(), 3);
        assert!(!cols.needs_review[0].unknown_source_badge);
        assert!(!cols.needs_review[1].unknown_source_badge);
        assert!(cols.needs_review[2].unknown_source_badge);
    }

    #[test]
    fn golden_markdown_diff_tracks_numbers_and_citations_while_ignoring_code_and_crossrefs() {
        let before = "\
## 2.1 Adsorption Results

As shown in @fig-1, adsorption on @MoS2 yielded p = 0.042 (n = 36) with binding energy 2.35 eV [@Old2018; @Keep2024].

```python
# code numbers and cites must be ignored
p = 0.999
key = '[@FakeCode2025]'
```
";
        let after = "\
## 2.1 Adsorption Results

As shown in @fig-1, adsorption on @MoS2 yielded p = 0.003 (n = 48) with binding energy 2.18 eV [@Chen2026; @Keep2024].

```python
p = 0.111
key = '[@FakeCode2026]'
```
";
        let diff = compute_sci_diff(Path::new("manuscript/results.md"), before, after);
        assert_eq!(diff.citations_added, vec!["Chen2026"]);
        assert_eq!(diff.citations_removed, vec!["Old2018"]);
        assert_eq!(diff.numbers_changed.len(), 3, "got: {:?}", diff.numbers_changed);
        assert!(diff.numbers_changed.iter().any(|c| c.before == "p = 0.042" && c.after == "p = 0.003"));
        assert!(diff.numbers_changed.iter().any(|c| c.before == "n = 36" && c.after == "n = 48"));
        assert!(diff.numbers_changed.iter().any(|c| c.before == "2.35 eV" && c.after == "2.18 eV"));
        assert!(diff.numbers_added.is_empty());
        assert!(diff.numbers_removed.is_empty());
    }

    #[test]
    fn golden_latex_diff_handles_cite_variants_units_and_skips_comments_and_verbatim() {
        let before = r#"
\section{Catalytic Performance}
The overpotential dropped to 2.35\,\text{eV} with efficiency 82.5\% \citep[see][p. 4]{Smith2020, Wang2023}.
% \cite{CommentedOut2019} p = 0.500
\begin{verbatim}
efficiency = 99.9% \cite{Verbatim2020}
\end{verbatim}
"#;
        let after = r#"
\section{Catalytic Performance}
The overpotential dropped to 2.18\,\text{eV} with efficiency 88.1\% \citep[see][p. 4]{Smith2020, Zhang2025}.
% \cite{CommentedNew2026} p = 0.001
\begin{verbatim}
efficiency = 12.3% \cite{Verbatim2026}
\end{verbatim}
"#;
        let diff = compute_sci_diff(Path::new("manuscript/main.tex"), before, after);
        assert_eq!(diff.citations_added, vec!["Zhang2025"]);
        assert_eq!(diff.citations_removed, vec!["Wang2023"]);
        assert!(diff.numbers_changed.iter().any(|c| c.before == "2.35 eV" && c.after == "2.18 eV"));
        assert!(diff.numbers_changed.iter().any(|c| c.before == "82.5%" && c.after == "88.1%"));
        assert!(diff.numbers_added.is_empty(), "comments/verbatim must be ignored: {:?}", diff.numbers_added);
    }

    #[test]
    fn golden_quarto_diff_ignores_yaml_frontmatter_and_tracks_ci_and_citations() {
        let before = "\
---
title: \"Review 2026\"
version: 1.0
---

See @tbl-metrics: effect size was 95% CI [1.12, 2.45] [@Kimi2025].
";
        let after = "\
---
title: \"Review 2027\"
version: 2.0
---

See @tbl-metrics: effect size was 95% CI [1.20, 2.60] [@Kimi2025; @Codex2026].
";
        let diff = compute_sci_diff(Path::new("manuscript/paper.qmd"), before, after);
        assert_eq!(diff.citations_added, vec!["Codex2026"]);
        assert!(diff.citations_removed.is_empty());
        assert_eq!(diff.numbers_changed.len(), 1);
        assert_eq!(diff.numbers_changed[0].before, "95% CI [1.12, 2.45]");
        assert_eq!(diff.numbers_changed[0].after, "95% CI [1.20, 2.60]");
    }
}
