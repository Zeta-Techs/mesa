use super::SubmissionSnapshot;
use crate::process::{background_command, capture_command};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::time::Duration;

const CITE_CHECK: &str = include_str!("../../../resources/skills/bib-check/scripts/cite_check.py");
const VERIFY_QUOTES: &str = r#"
data = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
lib = open_pdf_lib()
if lib is None:
    sys.exit(2)
cache = {}
for row in data:
    path, page, quote = row
    if path not in cache:
        cache[path] = pdf_pages(lib, path)
    parts = segments(quote)
    if not parts or not 1 <= page <= len(cache[path]) or find_in_pages(cache[path][page - 1:page], parts) != 1:
        sys.exit(1)
"#;

pub(super) fn verify_quotes(
    protected: &Path,
    snapshot: &SubmissionSnapshot,
    locations: &BTreeMap<(usize, String), (u64, String)>,
) -> Result<(), String> {
    let receipt = protected.join(format!("{}.verified-quotes", snapshot.revision));
    if fs::read(&receipt).is_ok_and(|bytes| bytes == b"verified-v2") {
        return Ok(());
    }
    let python = crate::dep_check::usable_python()
        .ok_or("核心证据待核实：未找到可用 Python，无法从 PDF 查回摘录")?;
    let quotes: Vec<_> = locations
        .iter()
        .map(|((_, key), (page, quote))| (&snapshot.sources[key], page, quote))
        .collect();
    let encoded = serde_json::to_vec(&quotes).map_err(|_| "核心证据待核实：来源路径无法读取")?;
    fs::create_dir_all(protected).map_err(|_| "核心证据待核实：无法建立校验目录")?;
    let scratch = protected.join(uuid::Uuid::new_v4().simple().to_string());
    fs::create_dir(&scratch).map_err(|_| "核心证据待核实：无法建立校验目录")?;
    let script = scratch.join("verify.py");
    let input = scratch.join("quotes.json");
    let checked: Result<(), String> = (|| {
        let source = format!("__name__ = 'mesa_bib_check'\n{CITE_CHECK}\n{VERIFY_QUOTES}");
        crate::storage::atomic_write(&script, source.as_bytes(), true)?;
        crate::storage::atomic_write(&input, &encoded, true)?;
        let result = capture_command(
            background_command(python)
                .arg("-E")
                .arg(&script)
                .arg(&input)
                .current_dir(&scratch),
            Duration::from_secs(45),
            2048,
        )?;
        match result.status.and_then(|status| status.code()) {
            Some(0) if !result.timed_out && !result.cancelled => Ok(()),
            Some(2) => Err("核心证据待核实：该 Python 未安装 PyMuPDF，无法读取原文".into()),
            _ => Err("核心证据待核实：摘录与全文不符，或无法读取原件".into()),
        }
    })();
    let _ = fs::remove_file(&script);
    let _ = fs::remove_file(&input);
    let _ = fs::remove_dir(&scratch);
    checked?;
    crate::storage::atomic_write(&receipt, b"verified-v2", true)
}

pub(super) fn permits_complete(text: &str, needs_permit: bool) -> bool {
    let mut rows = text
        .lines()
        .filter_map(|line| {
            let line = line.trim().strip_prefix('|')?.strip_suffix('|')?;
            let (_, state) = line.rsplit_once('|')?;
            let state = state.trim().to_ascii_lowercase();
            (!state.is_empty()
                && state != "状态"
                && !state.chars().all(|ch| matches!(ch, '-' | ':')))
            .then_some((line, state))
        })
        .peekable();
    if rows.peek().is_some() {
        return rows.all(|(line, status)| {
            matches!(
                status.as_str(),
                "已获许可" | "无需申请" | "granted" | "not required"
            ) && (!needs_permit || !line.contains("没有拼图记录"))
        });
    }
    !needs_permit
        && text.lines().any(|line| {
            matches!(
                line.trim().trim_end_matches(['。', '.']),
                "无需申请" | "无转载图，无需申请"
            )
        })
}
