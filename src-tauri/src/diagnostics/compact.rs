//! 精简诊断预览与导出（R37 / V37B）：
//! - 默认不附带应用原始日志、子进程命令参数与任何研究内容；
//! - 强清洗已存/常见密钥、已登记项目与私密标题、以及三平台本机路径；
//! - 支持按段剔除字段并在本机明文预览，取消时不落盘、不出网。

use super::FrontendDiagnosticsDto;
use crate::sessions::{now_iso, redact_sensitive_text_with};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CompactDiagnosticsSectionDto {
    pub id: String,
    pub label: String,
    pub included: bool,
    pub preview_json: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CompactDiagnosticsPreviewDto {
    pub mode: String,
    pub generated_at: String,
    pub includes_raw_logs: bool,
    pub includes_research_content: bool,
    pub sections: Vec<CompactDiagnosticsSectionDto>,
    pub combined_json: String,
}

fn is_path_hard_stop_char(c: char) -> bool {
    matches!(
        c,
        '\r' | '\n' | '\t' | '"' | '\'' | '`' | ',' | ';' | ')' | '(' | '[' | ']' | '{' | '}' | '<' | '>' | '，' | '。' | '；' | '）' | '（' | '、'
    )
}

/// 扫描至完整路径尾端：允许路径目录/文件名内含空格（如 `C:\Users\Alice\My Research\Secret.pdf`），
/// 遇到换行/引号/括号/中文标点或明显非路径后缀时停止，并回退末尾多余空格。
fn consume_host_path(chars: &[char], mut i: usize) -> usize {
    let n = chars.len();
    let start = i;
    while i < n && !is_path_hard_stop_char(chars[i]) {
        if chars[i] == ' ' {
            // 若空格后紧跟明显英文/中文句子词且不再出现路径分隔符或扩展名点号，则提前截断；
            // 否则继续吞入同一条含空格的本机路径，防止泄露路径后半段（R37）。
            let mut look = i + 1;
            let mut has_path_hint = false;
            while look < n && !is_path_hard_stop_char(chars[look]) {
                let ch = chars[look];
                if ch == '\\' || ch == '/' || ch == '.' {
                    has_path_hint = true;
                    break;
                }
                if ch == ' ' {
                    // 最多向前看两个空格段
                    break;
                }
                look += 1;
            }
            if !has_path_hint {
                // 检查后续是否仍有路径分隔符（处理多段带空格目录如 `My Research Papers/file.pdf`）
                let mut deep = i + 1;
                while deep < n && !is_path_hard_stop_char(chars[deep]) && deep - i <= 64 {
                    if chars[deep] == '\\' || chars[deep] == '/' {
                        has_path_hint = true;
                        break;
                    }
                    deep += 1;
                }
            }
            if !has_path_hint {
                break;
            }
        }
        i += 1;
    }
    while i > start && chars[i - 1] == ' ' {
        i -= 1;
    }
    i
}

fn strip_host_paths(input: &str) -> String {
    let chars: Vec<char> = input.chars().collect();
    let n = chars.len();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    while i < n {
        // 1) Windows 盘符路径 C:\... 或 D:/...
        if i + 2 < n
            && chars[i].is_ascii_alphabetic()
            && chars[i + 1] == ':'
            && (chars[i + 2] == '\\' || chars[i + 2] == '/')
            && (i == 0 || !chars[i - 1].is_ascii_alphanumeric())
        {
            i = consume_host_path(&chars, i + 3);
            out.push_str("[已隐去本机路径]");
            continue;
        }
        // 2) UNC 路径 \\server\share...
        if i + 2 < n && chars[i] == '\\' && chars[i + 1] == '\\' && chars[i + 2].is_ascii_alphanumeric() {
            i = consume_host_path(&chars, i + 2);
            out.push_str("[已隐去本机路径]");
            continue;
        }
        // 3) ~/...
        if i + 1 < n
            && chars[i] == '~'
            && (chars[i + 1] == '/' || chars[i + 1] == '\\')
            && (i == 0 || !chars[i - 1].is_ascii_alphanumeric())
        {
            i = consume_host_path(&chars, i + 2);
            out.push_str("[已隐去本机路径]");
            continue;
        }
        // 4) /Users/... /home/... /private/var/... /var/folders/... /Volumes/... /tmp/...
        let tail: String = chars[i..n.min(i + 14)].iter().collect();
        if (tail.starts_with("/Users/")
            || tail.starts_with("/home/")
            || tail.starts_with("/private/var/")
            || tail.starts_with("/var/folders/")
            || tail.starts_with("/Volumes/")
            || tail.starts_with("/tmp/"))
            && (i == 0 || !chars[i - 1].is_ascii_alphanumeric())
        {
            i = consume_host_path(&chars, i + 1);
            out.push_str("[已隐去本机路径]");
            continue;
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

/// 精简诊断强脱敏：先按已保存密钥与附加密钥脱敏，再抹除私密标题/项目名，最后抹除全部本机路径。
pub fn scrub_compact_text(raw: &str, private_titles: &[String], secrets: &[String]) -> String {
    let base = crate::sessions::redact_sensitive_text(raw);
    let mut text = if secrets.is_empty() {
        base
    } else {
        redact_sensitive_text_with(&base, secrets)
    };
    let mut titles: Vec<&str> = private_titles
        .iter()
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| s.chars().count() >= 2)
        .collect();
    titles.sort_by_key(|b| std::cmp::Reverse(b.len()));
    titles.dedup();
    for title in titles {
        if text.contains(title) {
            text = text.replace(title, "[已隐去私密标题]");
        }
    }
    strip_host_paths(&text)
}

pub fn scrub_compact_value(val: &Value, private_titles: &[String], secrets: &[String]) -> Value {
    match val {
        Value::String(s) => Value::String(scrub_compact_text(s, private_titles, secrets)),
        Value::Array(arr) => Value::Array(
            arr.iter()
                .map(|v| scrub_compact_value(v, private_titles, secrets))
                .collect(),
        ),
        Value::Object(map) => {
            let mut next = serde_json::Map::new();
            for (k, v) in map {
                let lower = k.to_ascii_lowercase();
                if lower.contains("path")
                    || lower.contains("executable")
                    || lower.contains("cwd")
                    || lower.contains("title")
                    || lower.contains("project")
                {
                    continue;
                }
                next.insert(k.clone(), scrub_compact_value(v, private_titles, secrets));
            }
            Value::Object(next)
        }
        other => other.clone(),
    }
}

pub(crate) fn collect_known_private_titles() -> Vec<String> {
    let mut titles = Vec::new();
    let registered = crate::projects::db()
        .and_then(|conn| crate::projects::list_projects_in(&conn))
        .unwrap_or_default();
    for p in registered {
        if !p.name.trim().is_empty() {
            titles.push(p.name);
        }
        let cfg = crate::projects::read_config_at(Path::new(&p.path)).config;
        if let Some(topic) = cfg.topic {
            if !topic.trim().is_empty() {
                titles.push(topic);
            }
        }
    }
    titles
}

pub fn build_compact_diagnostics_preview_with(
    frontend: &FrontendDiagnosticsDto,
    feature_flags: &Value,
    active_child_count: usize,
    excluded_sections: &[String],
    private_titles: &[String],
    secrets: &[String],
) -> CompactDiagnosticsPreviewDto {
    let excluded: HashSet<&str> = excluded_sections.iter().map(String::as_str).collect();
    let generated_at = now_iso();

    let runtime_val = scrub_compact_value(
        &json!({
            "appVersion": env!("CARGO_PKG_VERSION"),
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "generatedAt": generated_at,
        }),
        private_titles,
        secrets,
    );

    let frontend_val = scrub_compact_value(
        &json!({
            "platform": frontend.platform,
            "language": frontend.language,
            "devicePixelRatio": frontend.device_pixel_ratio,
            "screen": frontend.screen,
            "webgl": frontend.webgl,
        }),
        private_titles,
        secrets,
    );

    let flags_val = scrub_compact_value(feature_flags, private_titles, secrets);
    let proc_val = json!({
        "activeManagedChildCount": active_child_count,
        "note": "精简诊断仅统计活动子进程数量，不含可执行路径与命令行参数"
    });

    let raw_sections = [
        ("runtime", "应用版本与系统平台", runtime_val),
        ("frontend", "窗口缩放与渲染器信息", frontend_val),
        ("featureFlags", "匿名功能开关摘要", flags_val),
        ("processCounts", "活动子进程计数", proc_val),
    ];

    let mut sections = Vec::new();
    let mut combined_obj = serde_json::Map::new();
    combined_obj.insert("mode".into(), Value::String("compact".into()));
    combined_obj.insert("includesRawLogs".into(), Value::Bool(false));
    combined_obj.insert("includesResearchContent".into(), Value::Bool(false));

    for (id, label, val) in raw_sections {
        let included = !excluded.contains(id);
        let preview_json = serde_json::to_string_pretty(&val).unwrap_or_else(|_| "{}".into());
        if included {
            combined_obj.insert(id.to_string(), val);
        }
        sections.push(CompactDiagnosticsSectionDto {
            id: id.to_string(),
            label: label.to_string(),
            included,
            preview_json,
        });
    }

    let combined_json =
        serde_json::to_string_pretty(&Value::Object(combined_obj)).unwrap_or_else(|_| "{}".into());

    CompactDiagnosticsPreviewDto {
        mode: "compact".into(),
        generated_at,
        includes_raw_logs: false,
        includes_research_content: false,
        sections,
        combined_json,
    }
}

const COMPACT_README: &str = "Mesa 精简诊断包（默认隐私模式）\n\n\
仅包含作者在预览中勾选保留的版本/平台、渲染器、匿名开关与子进程计数摘要。\n\
不含应用原始日志、不含命令行参数、不含任何本机路径、项目标题或研究内容。\n";

pub fn write_compact_bundle(
    path: &Path,
    preview: &CompactDiagnosticsPreviewDto,
) -> Result<(), String> {
    let tmp = path.with_extension("zip.tmp");
    if tmp.exists() {
        fs::remove_file(&tmp).map_err(|e| format!("清理旧精简诊断临时文件失败: {e}"))?;
    }
    let file = fs::File::create(&tmp).map_err(|e| format!("创建精简诊断包失败: {e}"))?;
    let mut writer = zip::ZipWriter::new(file);
    let opts = zip::write::SimpleFileOptions::default();

    let manifest = serde_json::to_string_pretty(&json!({
        "formatVersion": 3,
        "mode": "compact",
        "exportedAt": preview.generated_at,
        "includesRawLogs": false,
        "includesResearchContent": false,
    }))
    .map_err(|e| e.to_string())?;

    for (name, body) in [
        ("manifest.json", manifest.as_str()),
        ("compact-diagnostics.json", preview.combined_json.as_str()),
        ("README.txt", COMPACT_README),
    ] {
        writer
            .start_file(name, opts)
            .map_err(|e| format!("写入精简诊断包失败: {e}"))?;
        writer
            .write_all(body.as_bytes())
            .map_err(|e| format!("写入精简诊断包失败: {e}"))?;
    }
    let file = writer
        .finish()
        .map_err(|e| format!("完成精简诊断包失败: {e}"))?;
    file.sync_all()
        .map_err(|e| format!("同步精简诊断包失败: {e}"))?;
    fs::rename(&tmp, path).map_err(|e| format!("落盘精简诊断包失败: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_host_paths_redacts_paths_with_spaces_and_macos_volumes() {
        let raw = "failed opening C:\\Users\\Alice\\My Research\\Secret Paper.pdf and /Users/alice/My Papers/draft.md or /Volumes/Lab Drive/data.csv";
        let scrubbed = strip_host_paths(raw);
        assert!(!scrubbed.contains("Alice"));
        assert!(!scrubbed.contains("Secret Paper"));
        assert!(!scrubbed.contains("My Papers"));
        assert!(!scrubbed.contains("Lab Drive"));
        assert!(scrubbed.contains("[已隐去本机路径]"));
    }
}
