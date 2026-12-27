//! 裁决清单（审查报告的「决定：」、待核实与清洗规则的「裁决：」）是否逐条拍完板。
//! 与前端 `parseReviewItems`（src/review-decisions.ts）同口径。

use std::fs;
use std::path::Path;

use super::is_text_target;

/// 审查报告的「决定：」或待核实清单的「裁决：」是否已经是人的拍板。
/// 接受/拒绝/修改，以及确认/删除该论断/改正为…，算拍完。待定、待裁决、空着不算。
fn decision_value_cleared(value: &str) -> bool {
    let value = value.split(['|', '｜']).next().unwrap_or(value).trim();
    if value.is_empty() || value.starts_with('（') || value.starts_with('(') {
        return false;
    }
    if value == "接受" || value == "拒绝" || value == "确认" || value == "删除该论断" {
        return true;
    }
    if let Some(note) = value.strip_prefix("修改：").or_else(|| value.strip_prefix("修改:")) {
        return !note.trim().is_empty();
    }
    value.starts_with("改正为") && !value["改正为".len()..].trim().is_empty()
}

/// 审查条目编号：R001 / S001 / V001，可带标题符、列表符或粗体包裹（如 `### R001`、`- **V001**`）。
fn review_item_id(line: &str) -> Option<&str> {
    let mut s = line.trim();
    // 可选标题前缀 `#{1,6} `
    let hashes = s.bytes().take_while(|&b| b == b'#').count();
    if hashes > 0 && hashes <= 6 && s[hashes..].starts_with(char::is_whitespace) {
        s = s[hashes..].trim_start();
    }
    // 可选列表符 `- ` 或 `* `
    if let Some(rest) = s.strip_prefix('-').or_else(|| s.strip_prefix('*')) {
        if rest.starts_with(char::is_whitespace) {
            s = rest.trim_start();
        }
    }
    // 可选粗体包裹 `**R001**`
    if let Some(rest) = s.strip_prefix("**") {
        s = rest;
    }
    let mut chars = s.chars();
    let prefix = chars.next()?;
    if prefix != 'R' && prefix != 'S' && prefix != 'V' {
        return None;
    }
    let digits = chars.clone().take_while(|ch| ch.is_ascii_digit()).count();
    if digits < 3 {
        return None;
    }
    let end = 1 + digits;
    if let Some(boundary) = s[end..].chars().next() {
        if boundary.is_ascii_alphanumeric() {
            return None;
        }
    }
    if lists_another_id(&s[end..]) {
        return None;
    }
    Some(&s[..end])
}

/// 编号后面紧跟着另一个编号（「R001、R002 若补实验……」「R001–R003」）：这一行是在提到前面的条目，不是新条目。
fn lists_another_id(rest: &str) -> bool {
    let unbold = |s: &str| -> String { s.strip_prefix("**").unwrap_or(s).trim_start().to_string() };
    let rest = unbold(rest);
    let Some(sep) = rest.chars().next().filter(|c| "、,，/~～–—-和与及至到".contains(*c)) else {
        return false;
    };
    let next = unbold(rest[sep.len_utf8()..].trim_start());
    next.starts_with(['R', 'S', 'V'])
        && next[1..].bytes().take_while(u8::is_ascii_digit).count() >= 3
}

/// 从待核实管道行提取「裁决：…」字段值（到下一个 `|`/`｜` 或行尾），与前端 `fieldValue(body, "裁决")` 同口径。
fn extract_verify_ruling_field(line: &str) -> Option<&str> {
    if !line.contains('|') && !line.contains('｜') {
        return None;
    }
    let after = line
        .rsplit_once("裁决：")
        .or_else(|| line.rsplit_once("裁决:"))
        .map(|(_, value)| value)?;
    let val = after.split(['|', '｜']).next().unwrap_or(after).trim();
    Some(val)
}

/// `decisions_cleared` 完成判定：文件里每一条编号条目都有明确拍板。
/// 与前端 `parseReviewItems`（src/review-decisions.ts）保持同口径：
/// - 忽略编号条目之前的前言/格式说明与 `##` 小节尾注（不因说明文字里出现「待裁决」或「决定：」误判未完成）；
/// - 审查报告认条目块内的「决定：接受/拒绝/修改：…」（空占位行「决定：」跳过）；
/// - 待核实清单认管道栏里的「裁决：确认/删除该论断/改正为…」。
pub(super) fn decisions_cleared_hit(root: &Path, target: &str) -> bool {
    let rel = target.trim().trim_end_matches(['/', '\\']);
    if rel.is_empty() || rel.contains('*') || rel.contains("..") || Path::new(rel).is_absolute() {
        return false;
    }
    if !is_text_target(rel) {
        return false;
    }
    let Ok(text) = fs::read_to_string(root.join(rel)) else {
        return false;
    };
    let mut items = Vec::<(String, Vec<&str>)>::new();
    let mut current: Option<(String, Vec<&str>)> = None;
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(id) = review_item_id(trimmed) {
            if let Some(prev) = current.take() {
                items.push(prev);
            }
            current = Some((id.to_string(), vec![trimmed]));
            continue;
        }
        // 小节标题（如 ## 一般问题 / ## 总结）结束上一条，不把后续总结粘进上一条末尾
        let hashes = trimmed.bytes().take_while(|&b| b == b'#').count();
        if hashes > 0 && hashes <= 6 && trimmed[hashes..].starts_with(char::is_whitespace) {
            if let Some(prev) = current.take() {
                items.push(prev);
            }
            continue;
        }
        if let Some((_, lines)) = current.as_mut() {
            lines.push(line);
        }
    }
    if let Some(prev) = current.take() {
        items.push(prev);
    }
    if items.is_empty() {
        // 一条都没有要写明才算完成；认不出格式的仍按未完成，免得漏掉没裁决的
        return !text.contains("待裁决")
            && text.lines().any(|l| {
                l.trim_start_matches(|c: char| c.is_whitespace() || matches!(c, '-' | '*' | '>'))
                    .starts_with("没有要裁决的")
            });
    }
    items.iter().all(|(_, lines)| {
        let mut report_verdict: Option<bool> = None;
        for line in lines {
            let trimmed = line.trim();
            let stripped = trimmed
                .strip_prefix('-')
                .or_else(|| trimmed.strip_prefix('*'))
                .filter(|r| r.starts_with(char::is_whitespace))
                .map(str::trim_start)
                .unwrap_or(trimmed);
            let value = stripped
                .strip_prefix("决定：")
                .or_else(|| stripped.strip_prefix("决定:"));
            if let Some(val) = value {
                let val = val.trim();
                // 预留的空「决定：」占位行不覆盖前面/后面已写的决定，只看非空行
                if !val.is_empty() {
                    report_verdict = Some(decision_value_cleared(val));
                }
            }
        }
        if let Some(ok) = report_verdict {
            return ok;
        }
        let mut verify_verdict: Option<bool> = None;
        for line in lines {
            if let Some(val) = extract_verify_ruling_field(line) {
                verify_verdict = Some(decision_value_cleared(val));
            }
        }
        verify_verdict == Some(true)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize)]
    struct Heads {
        cases: Vec<Case>,
    }
    #[derive(serde::Deserialize)]
    struct Case {
        line: String,
        id: Option<String>,
    }

    #[test]
    fn review_item_heads_match_frontend_fixture() {
        let heads: Heads = serde_json::from_str(include_str!(
            "../../../tests/fixtures/review-item-heads.json"
        ))
        .unwrap();
        for c in heads.cases {
            assert_eq!(review_item_id(&c.line), c.id.as_deref(), "{}", c.line);
        }
    }

    #[test]
    fn listing_ids_in_notes_is_not_an_undecided_item() {
        let dir = std::env::temp_dir().join(format!("ccode-decision-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("review-report.md"),
            "## 严重问题\n\nR001 位置：draft.md:3\n决定：接受\n\nR002 位置：draft.md:9\n决定：拒绝\n\n## 给第二轮的说明\n\n- R001、R002 若决定补实验，误差都要重核。\n",
        )
        .unwrap();
        let done = decisions_cleared_hit(&dir, "review-report.md");
        let _ = fs::remove_dir_all(&dir);
        assert!(done);
    }
}
