//! 影响清单里的「图与数据」一组：只读已有的来源记录（`numbers.json`、拼图记录、`figures/manifest.json`），
//! 不建关系图谱、不推断。没有记录的图照实列为「没有记录」，绝不写成「不受影响」。

use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

use super::downstream::line_mentions_bib_key;
use super::{redact, ImpactGroupDto, ImpactItemDto, ImpactLocationDto};

const NUMBER_FILES: [&str; 2] = ["manuscript/numbers.json", "analysis/numbers.json"];
const MAX_READ: u64 = 8 * 1024 * 1024;
const LIST_CAP: usize = 20;

/// 本轮清单里有变化的一篇：标签、它的引用键、是不是已移出
pub(super) struct ChangedRecord {
    pub label: String,
    pub keys: Vec<String>,
    pub removed: bool,
}

fn safe_rel(raw: &str) -> Option<String> {
    let rel = raw.trim().replace('\\', "/");
    let rel = rel.trim_start_matches("./");
    let bad = rel.is_empty()
        || rel.contains(':')
        || rel.starts_with('/')
        || rel.split('/').any(|p| matches!(p, ".." | "." | ""));
    (!bad).then(|| rel.to_string())
}

fn read_bytes(root: &Path, rel: &str) -> Option<Vec<u8>> {
    let path = root.join(safe_rel(rel)?);
    let meta = fs::metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > MAX_READ {
        return None;
    }
    let actual = crate::paths::canonicalize_plain(&path).ok()?;
    let base = crate::paths::canonicalize_plain(root).ok()?;
    if !crate::paths::path_within_path(&actual, &base) {
        return None;
    }
    fs::read(path).ok()
}

fn read_text(root: &Path, rel: &str) -> Option<String> {
    let bytes = read_bytes(root, rel)?;
    Some(String::from_utf8_lossy(&bytes).trim_start_matches('\u{feff}').to_string())
}

fn read_json(root: &Path, rel: &str) -> Option<Value> {
    serde_json::from_str(&read_text(root, rel)?).ok()
}

fn text_of(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

// ===== 数字：口径同 num_check.py 与 step-checks.ts（共读 tests/fixtures/number-trace.json） =====

#[derive(Debug, PartialEq)]
enum NumberState {
    Same,
    Differs(String),
    Unreadable(String),
}

fn parse_shown(raw: &str) -> Option<(f64, usize)> {
    let clean = raw.trim().replace('−', "-").replace(',', "");
    let body = clean.trim_end_matches('%').trim();
    let digits = body.strip_prefix('-').unwrap_or(body);
    let (int, frac) = digits.split_once('.').unwrap_or((digits, "0"));
    let numeric = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if !numeric(int) || !numeric(frac) {
        return None;
    }
    let decimals = digits.split_once('.').map_or(0, |(_, f)| f.len());
    Some((body.parse().ok()?, decimals))
}

fn json_lookup<'a>(data: &'a Value, path: &str) -> Option<&'a Value> {
    let mut cur = data;
    for part in path.split(['.', '[', ']']).filter(|p| !p.is_empty()) {
        cur = match cur {
            Value::Array(list) => list.get(part.parse::<usize>().ok()?)?,
            _ => cur.get(part)?,
        };
    }
    Some(cur)
}

fn number_of(value: &Value) -> Option<f64> {
    value.as_f64().or_else(|| value.as_str()?.trim().parse().ok())
}

fn csv_lookup(text: &str, entry: &Value) -> Option<f64> {
    let mut reader = csv::ReaderBuilder::new().flexible(true).from_reader(text.as_bytes());
    let headers: Vec<String> = reader.headers().ok()?.iter().map(|h| h.trim().to_string()).collect();
    let rows: Vec<csv::StringRecord> = reader.records().collect::<Result<_, _>>().ok()?;
    let cell = |row: &csv::StringRecord, name: &str| -> Option<String> {
        let at = headers.iter().position(|h| h == name)?;
        Some(row.get(at).unwrap_or("").trim().to_string())
    };
    let row = match entry.get("match").and_then(Value::as_object) {
        Some(filter) => {
            let hits: Vec<_> = rows
                .iter()
                .filter(|r| filter.iter().all(|(k, v)| cell(r, k) == Some(text_of(Some(v)))))
                .collect();
            (hits.len() == 1).then(|| hits[0])?
        }
        None => rows.get(text_of(entry.get("row")).parse::<usize>().ok()?.checked_sub(1)?)?,
    };
    cell(row, &text_of(entry.get("column")))?.parse().ok()
}

fn number_state(source: &str, source_text: Option<&str>, entry: &Value) -> NumberState {
    let Some((shown, decimals)) = parse_shown(&text_of(entry.get("value"))) else {
        return NumberState::Unreadable("登记里没有可比的数值".into());
    };
    let Some(text) = source_text else {
        return NumberState::Unreadable("来源文件不存在或读不了".into());
    };
    let actual = if source.to_ascii_lowercase().ends_with(".csv") {
        csv_lookup(text, entry)
    } else {
        serde_json::from_str::<Value>(text)
            .ok()
            .and_then(|data| number_of(json_lookup(&data, &text_of(entry.get("path")))?))
    };
    let Some(actual) = actual.filter(|n| n.is_finite()) else {
        return NumberState::Unreadable("按登记的位置取不到这个数".into());
    };
    let scaled = actual * entry.get("scale").and_then(number_of).unwrap_or(1.0);
    let tolerance = 0.5 * 10f64.powi(-(decimals as i32)) + 1e-9 * scaled.abs().max(1.0);
    if (scaled - shown).abs() > tolerance {
        NumberState::Differs(format!("{scaled:.decimals$}"))
    } else {
        NumberState::Same
    }
}

fn split_location(raw: &str) -> (String, Option<usize>) {
    let raw = raw.trim().replace('\\', "/");
    match raw.rsplit_once(':').and_then(|(f, l)| Some((f, l.parse::<usize>().ok()?))) {
        Some((file, line)) => (file.to_string(), Some(line)),
        None => (raw, None),
    }
}

fn location(root: &Path, rel: &str, line: Option<usize>) -> ImpactLocationDto {
    let exists = safe_rel(rel).is_some_and(|r| root.join(r).is_file());
    ImpactLocationDto { file: rel.to_string(), line, exists, snippet: None }
}

fn item(
    id: String,
    kind: &str,
    title: String,
    basis: String,
    advisory: bool,
    locations: Vec<ImpactLocationDto>,
) -> ImpactItemDto {
    ImpactItemDto {
        id,
        category: "figures".into(),
        change_kind: kind.into(),
        record_key: None,
        bib_key: None,
        title: redact(&title),
        basis: redact(&basis),
        advisory_only: advisory,
        locations,
    }
}

/// 返回（登记总数，需要核对的项）
fn number_items(root: &Path) -> (usize, Vec<ImpactItemDto>) {
    let mut total = 0;
    let mut out = Vec::new();
    for file in NUMBER_FILES {
        if !root.join(file).is_file() {
            continue;
        }
        let data = read_json(root, file);
        let entries = data
            .as_ref()
            .and_then(|d| d.as_array().or_else(|| d.get("numbers")?.as_array()));
        let Some(entries) = entries else {
            out.push(item(
                format!("figures:numbers-unreadable:{file}"),
                "insufficient_evidence",
                format!("数字登记读不了：{file}"),
                "文件损坏或格式不对，没法核对正文里的数字，请自行核对".into(),
                true,
                vec![location(root, file, None)],
            ));
            continue;
        };
        for (idx, entry) in entries.iter().enumerate().filter(|(_, e)| e.is_object()) {
            total += 1;
            let source = text_of(entry.get("source")).replace('\\', "/");
            let shown = text_of(entry.get("value"));
            let (kind, title, basis) =
                match number_state(&source, read_text(root, &source).as_deref(), entry) {
                    NumberState::Same => continue,
                    NumberState::Differs(now) => (
                        "number_changed",
                        format!("正文写 {shown}，来源现在是 {now}"),
                        format!("这个数取自 {source}，与文件里现在的值对不上，请核对后决定改哪边"),
                    ),
                    NumberState::Unreadable(why) => (
                        "insufficient_evidence",
                        format!("正文的 {shown} 没法核对"),
                        format!("登记的来源是 {}：{why}", if source.is_empty() { "空" } else { &source }),
                    ),
                };
            let (at_file, at_line) = split_location(&text_of(entry.get("location")));
            let mut locations = Vec::new();
            if !at_file.is_empty() {
                locations.push(location(root, &at_file, at_line));
            }
            if !source.is_empty() {
                locations.push(location(root, &source, None));
            }
            out.push(item(
                format!("figures:number:{file}:{idx}"),
                kind,
                title,
                basis,
                kind != "number_changed",
                locations,
            ));
        }
    }
    (total, out)
}

// ===== 图 =====

struct FigureRef {
    image: String,
    file: String,
    line: usize,
    caption: String,
}

/// 稿件里的 `![图注](路径)`；路径按稿件所在目录或项目根找
fn figure_refs(root: &Path, files: &[String]) -> Vec<FigureRef> {
    let mut out: Vec<FigureRef> = Vec::new();
    for file in files {
        let Some(text) = read_text(root, file) else { continue };
        let dir = file.rsplit_once('/').map_or("", |(d, _)| d);
        for (idx, line) in text.lines().enumerate() {
            let mut rest = line;
            while let Some(at) = rest.find("![") {
                rest = &rest[at + 2..];
                let Some(mid) = rest.find("](") else { break };
                let after = &rest[mid + 2..];
                let Some(end) = after.find(')') else { break };
                let target = after[..end].split(" \"").next().unwrap_or("").trim();
                let target = target.trim_matches(['<', '>']);
                rest = &after[end..];
                if target.contains("://") || target.starts_with("data:") {
                    continue;
                }
                let Some(image) = resolve_image(root, dir, target) else { continue };
                if !out.iter().any(|f| f.image == image && f.file == *file) {
                    out.push(FigureRef { image, file: file.clone(), line: idx + 1, caption: line.into() });
                }
            }
        }
    }
    out
}

fn resolve_image(root: &Path, dir: &str, target: &str) -> Option<String> {
    let mut parts: Vec<&str> = dir.split('/').filter(|p| !p.is_empty()).collect();
    let clean = target.replace('\\', "/");
    let mut escaped = false;
    for part in clean.split('/') {
        match part {
            "" | "." => {}
            ".." => escaped |= parts.pop().is_none(),
            other => parts.push(other),
        }
    }
    let beside = (!escaped && !parts.is_empty()).then(|| parts.join("/"));
    let from_root = safe_rel(&clean);
    [beside.clone(), from_root.clone()]
        .into_iter()
        .flatten()
        .find(|rel| root.join(rel).is_file())
        .or(from_root)
        .or(beside)
}

#[derive(Default)]
struct FigureSources {
    keys: BTreeSet<String>,
    /// 用到的数据文件与出图时记下的指纹
    inputs: Vec<(String, Option<String>)>,
}

fn sidecar(image: &str) -> Option<String> {
    let (stem, ext) = image.rsplit_once('.')?;
    (!ext.contains('/')).then(|| format!("{stem}.json"))
}

fn manifest_inputs(manifest: Option<&Value>, image: &str) -> Vec<(String, Option<String>)> {
    let rows = manifest.and_then(|m| m.as_array().or_else(|| m.get("figures")?.as_array()));
    let stem = |p: &str| p.rsplit_once('.').map_or(p.to_string(), |(s, _)| s.to_string());
    let mut out = Vec::new();
    for row in rows.into_iter().flatten() {
        let mut files = vec![text_of(row.get("file"))];
        files.extend(row.get("outputs").and_then(Value::as_array).into_iter().flatten().map(|v| text_of(Some(v))));
        // 清单里的路径可能相对项目根，也可能相对 figures/
        let mine = files.iter().filter(|f| !f.is_empty()).any(|f| {
            let f = f.replace('\\', "/");
            stem(&f) == stem(image) || stem(&format!("figures/{f}")) == stem(image)
        });
        if !mine {
            continue;
        }
        for input in row.get("inputs").and_then(Value::as_array).into_iter().flatten() {
            let path = input.as_str().map_or_else(|| text_of(input.get("path")), str::to_string);
            let hash = Some(text_of(input.get("sha256"))).filter(|h| !h.is_empty());
            if !path.trim().is_empty() {
                out.push((path.trim().replace('\\', "/"), hash));
            }
        }
    }
    out
}

fn figure_sources(root: &Path, manifest: Option<&Value>, image: &str) -> FigureSources {
    let mut out = FigureSources { inputs: manifest_inputs(manifest, image), ..Default::default() };
    let Some(own) = sidecar(image).and_then(|rel| read_json(root, &rel)) else {
        return out;
    };
    let mut add_key = |v: &Value| {
        let key = text_of(v.get("key"));
        if !key.is_empty() {
            out.keys.insert(key.trim_start_matches('@').to_string());
        }
    };
    add_key(&own);
    for panel in own.get("panels").and_then(Value::as_array).into_iter().flatten() {
        let source = text_of(panel.get("source")).replace('\\', "/");
        let name = source.rsplit('/').next().unwrap_or("").to_string();
        let record = [source.clone(), format!("figures/src/{name}"), format!("figures/{name}")]
            .iter()
            .filter(|rel| *rel != image)
            .find_map(|rel| read_json(root, &sidecar(rel)?));
        if let Some(record) = record {
            add_key(&record);
        }
        out.inputs.extend(manifest_inputs(manifest, &source));
    }
    out
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn figure_items(root: &Path, files: &[String], changed: &[ChangedRecord]) -> (usize, Vec<ImpactItemDto>) {
    let refs = figure_refs(root, files);
    let manifest = read_json(root, "figures/manifest.json");
    let mut out = Vec::new();
    let mut unrecorded = Vec::new();
    let mut unversioned = Vec::new();
    for (idx, fig) in refs.iter().enumerate() {
        let here = || ImpactLocationDto {
            file: fig.file.clone(),
            line: Some(fig.line),
            exists: true,
            snippet: Some(redact(&fig.image)),
        };
        if !root.join(&fig.image).is_file() {
            out.push(item(
                format!("figures:missing:{idx}:{}", fig.image),
                "missing_file",
                format!("图文件不存在或已改名：{}", fig.image),
                "稿件里引用了这张图，项目里没有找到文件".into(),
                false,
                vec![here(), location(root, &fig.image, None)],
            ));
            continue;
        }
        let sources = figure_sources(root, manifest.as_ref(), &fig.image);
        let uses = |rec: &ChangedRecord| {
            rec.keys.iter().any(|k| sources.keys.contains(k) || line_mentions_bib_key(&fig.caption, k))
        };
        let mut cites_changed = false;
        for rec in changed.iter().filter(|r| uses(r)) {
            cites_changed = true;
            let (kind, what) = if rec.removed {
                ("figure_source_removed", "已从正式清单移出")
            } else {
                ("figure_source_completed", "补齐了全文")
            };
            out.push(item(
                format!("figures:source:{idx}:{}", rec.label),
                kind,
                format!("{} 用到的 {} {what}", fig.image, rec.label),
                "来源记录或图注里写着这篇文献，请核对这张图还能不能用".into(),
                !rec.removed,
                vec![here()],
            ));
        }
        for (input, hash) in &sources.inputs {
            let current = read_bytes(root, input).map(|b| sha256_hex(&b));
            let (kind, why) = match (&current, hash) {
                (None, _) => ("insufficient_evidence", "这份数据找不到或读不了，没法核对"),
                (Some(now), Some(then)) if !now.eq_ignore_ascii_case(then) => {
                    ("figure_data_changed", "这份数据在出图之后变过，图可能要重画")
                }
                (Some(_), None) => {
                    unversioned.push(here());
                    continue;
                }
                _ => continue,
            };
            out.push(item(
                format!("figures:data:{idx}:{input}"),
                kind,
                format!("{} 用到的数据：{input}", fig.image),
                why.into(),
                kind != "figure_data_changed",
                vec![here(), location(root, input, None)],
            ));
        }
        if !cites_changed && sources.keys.is_empty() && sources.inputs.is_empty() {
            unrecorded.push(here());
        }
    }
    for (id, title, basis, mut places) in [
        ("figures:unrecorded", "没有来源记录", "没有记录这些图用了哪些数据或文献，请自行核对", unrecorded),
        ("figures:unversioned", "没有记录数据版本", "记了用到哪些数据，但没记出图时的版本，无法判断数据有没有变", unversioned),
    ] {
        places.dedup_by(|a, b| a.file == b.file && a.line == b.line);
        if places.is_empty() {
            continue;
        }
        let count = places.len();
        places.truncate(LIST_CAP);
        let more = if count > LIST_CAP { format!("（只列出前 {LIST_CAP} 张）") } else { String::new() };
        out.push(item(id.into(), "insufficient_evidence", format!("{count} 张图{title}{more}"), basis.into(), true, places));
    }
    (refs.len(), out)
}

pub(super) fn figures_group_at(root: &Path, files: &[String], changed: &[ChangedRecord]) -> ImpactGroupDto {
    let (numbers, mut items) = number_items(root);
    let (figures, figure_list) = figure_items(root, files, changed);
    items.extend(figure_list);
    let hard = items.iter().filter(|i| !i.advisory_only).count();
    let summary = if figures == 0 && numbers == 0 && items.is_empty() {
        "稿件里没有找到图，也没有登记过数字来源".to_string()
    } else if items.is_empty() {
        format!("查了 {figures} 张图、{numbers} 个登记过的数字，记录里没有对不上的；没登记的不在内")
    } else if hard > 0 {
        format!("{hard} 处对不上，另有 {} 处要你自己核对", items.len() - hard)
    } else {
        format!("{} 处要你自己核对", items.len())
    };
    ImpactGroupDto { key: "figures".into(), label: "图与数据".into(), summary, items }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Dir(std::path::PathBuf);
    impl Dir {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("mesa-impact-fig-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn put(&self, rel: &str, text: &str) {
            let path = self.0.join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn number_states_match_the_shared_fixture() {
        let raw = fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/number-trace.json"),
        )
        .unwrap();
        let fixture: Value = serde_json::from_str(&raw).unwrap();
        for case in fixture["cases"].as_array().unwrap() {
            let entry = &case["entry"];
            let got = match number_state(&text_of(entry.get("source")), case["sourceText"].as_str(), entry) {
                NumberState::Same => "same".to_string(),
                NumberState::Differs(now) => format!("differs:{now}"),
                NumberState::Unreadable(_) => "unreadable".to_string(),
            };
            assert_eq!(got, case["expect"].as_str().unwrap(), "{}", case["name"]);
        }
    }

    #[test]
    fn figures_report_changed_sources_and_say_when_nothing_was_recorded() {
        let dir = Dir::new();
        for img in ["fig1.png", "fig2.png", "fig3.png", "fig4.png", "src/Wang2024-fig2b.png"] {
            dir.put(&format!("figures/{img}"), "img");
        }
        dir.put("figures/fig1.json", r#"{"panels":[{"letter":"a","source":"figures/src/Wang2024-fig2b.png"}]}"#);
        dir.put("figures/src/Wang2024-fig2b.json", r#"{"key":"Wang2024","pdf":"papers/w.pdf"}"#);
        dir.put("data/lsv.csv", "x\n1\n");
        dir.put(
            "figures/manifest.json",
            &json!({"figures":[
                {"file":"figures/fig2.png","inputs":[{"path":"data/lsv.csv","sha256":"00"}]},
                {"file":"fig3.png","inputs":["data/lsv.csv"]}
            ]})
            .to_string(),
        );
        dir.put(
            "manuscript/draft.md",
            "![a](../figures/fig1.png)\n![b](figures/fig2.png)\n![c](../figures/fig3.png)\n![d](../figures/fig4.png)\n![e](../figures/gone.png)\n![f](https://x.org/a.png)\n",
        );
        let changed = [ChangedRecord { label: "@Wang2024".into(), keys: vec!["Wang2024".into()], removed: true }];
        let group = figures_group_at(&dir.0, &["manuscript/draft.md".into()], &changed);
        let kinds: Vec<(&str, usize)> = group
            .items
            .iter()
            .map(|i| (i.change_kind.as_str(), i.locations[0].line.unwrap()))
            .collect();
        assert_eq!(
            kinds,
            [
                ("figure_source_removed", 1),
                ("figure_data_changed", 2),
                ("missing_file", 5),
                ("insufficient_evidence", 4),
                ("insufficient_evidence", 3),
            ]
        );
        assert!(group.items[3].basis.contains("没有记录这些图用了哪些数据"));
        assert!(!serde_json::to_string(&group).unwrap().contains("不受影响"));
    }

    #[test]
    fn sources_outside_the_project_are_never_read() {
        let dir = Dir::new();
        dir.put("manuscript/numbers.json", r#"{"numbers":[{"value":"1","source":"../secret.json","path":"a","location":"manuscript/draft.md:3"}]}"#);
        let group = figures_group_at(&dir.0, &[], &[]);
        assert_eq!(group.items.len(), 1);
        assert_eq!(group.items[0].change_kind, "insufficient_evidence");
        assert!(!group.items[0].locations[1].exists);
    }
}
