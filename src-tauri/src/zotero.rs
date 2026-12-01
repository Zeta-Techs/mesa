//! Zotero 进料口（只读适配器）。
//!
//! 边界（架构 §10 v3.9「否决 Zotero 式文献库」）：**不做文献管理器**。这里只把用户已有的
//! Zotero 库当成一个**进料口**——读出来、转成流水线自己的产物格式（references.bib + papers/），
//! 之后一概走既有链路。Ccode 从不写 Zotero 的库，也不同步回去。
//!
//! 为什么读 sqlite 而不是调 Zotero 的本地 API：本地 API 要 Zotero 正在运行；
//! 用户多半是关着 Zotero 在写论文。读库文件则离线可用。
//! 使用 SQLite 在线备份读取一致的内存快照；超时失败，不落明文库副本。

use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// 一条可导入的 Zotero 条目（已归一为流水线需要的字段）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroItemDto {
    /// Zotero item key（8 位大写字母数字），兼作 bib 键去重依据
    pub key: String,
    pub title: String,
    /// 作者姓氏列表（按 Zotero 顺序）
    pub creators: Vec<String>,
    /// 四位年份；解析不出为 None
    pub year: Option<String>,
    pub doi: Option<String>,
    pub publication: Option<String>,
    /// 已下载的 PDF 绝对路径（多个附件取第一个可读的）；无附件为 None
    pub pdf_path: Option<String>,
    /// Zotero 条目类型（journalArticle / thesis / book …）：决定 BibTeX 的条目类型
    pub item_type: String,
    #[serde(default)]
    pub fields: BTreeMap<String, String>,
    #[serde(default)]
    pub library_id: i64,
}

/// 一个 Zotero 分类
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroCollectionDto {
    pub id: i64,
    pub name: String,
    /// 该分类下的条目数（含子条目，不含附件与笔记）
    pub count: i64,
}

/// 库探测结果
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroLibraryDto {
    /// zotero.sqlite 绝对路径
    pub db_path: String,
    /// storage 目录（附件按 <storage>/<itemKey>/<filename> 存放）
    pub storage_dir: String,
    pub collections: Vec<ZoteroCollectionDto>,
    /// 未分类在内的全部条目数
    pub total: i64,
}

/// 默认库位置（跨平台）：Zotero 7 默认 ~/Zotero
fn default_data_dirs() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(home) = crate::dirs::home_dir() {
        out.push(home.join("Zotero"));
        // Windows 旧版会放在 Documents 下
        out.push(home.join("Documents").join("Zotero"));
    }
    out
}

/// 找出可用的 Zotero 数据目录（含 zotero.sqlite）
fn locate_data_dir(explicit: Option<&str>) -> Result<PathBuf, String> {
    let candidates: Vec<PathBuf> = match explicit {
        Some(p) if !p.trim().is_empty() => {
            vec![PathBuf::from(crate::sessions::expand_tilde(p))]
        }
        _ => default_data_dirs(),
    };
    for dir in candidates {
        if dir.join("zotero.sqlite").is_file() {
            return Ok(dir);
        }
    }
    Err("没找到 Zotero 数据目录（默认 ~/Zotero）。可在导入时手动指定路径".into())
}

/// SQLite 在线备份得到一致的内存快照。只读源连接；忙/锁超时即失败，绝不退回裸复制。
fn open_snapshot(db_path: &Path) -> Result<Connection, String> {
    let source = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("只读打开 Zotero 库失败: {e}"))?;
    source
        .busy_timeout(Duration::from_secs(5))
        .map_err(|e| e.to_string())?;
    let mut snapshot = Connection::open_in_memory().map_err(|e| e.to_string())?;
    {
        let backup = rusqlite::backup::Backup::new(&source, &mut snapshot)
            .map_err(|e| format!("建立 Zotero 一致快照失败: {e}"))?;
        let deadline = Instant::now() + Duration::from_secs(30);
        // 「库大读得慢」（More，有进展）与「被占用锁死」（Busy，毫无进展）分开计时：
        // Zotero 开着时前者也要 30 秒，后者 5 秒就该放弃并说清怎么退出，不让用户白等
        let mut busy_since = Instant::now();
        loop {
            match backup
                .step(1024)
                .map_err(|e| format!("读取 Zotero 快照失败: {e}"))?
            {
                rusqlite::backup::StepResult::Done => break,
                rusqlite::backup::StepResult::More => {
                    busy_since = Instant::now();
                    if Instant::now() >= deadline {
                        return Err(
                            "Zotero 库较大，未在时限内读完。请完全退出 Zotero 后重试。".into()
                        );
                    }
                }
                _ => {
                    if Instant::now() >= busy_since + Duration::from_secs(5) {
                        return Err(
                            "Zotero 正在写入库（开着或正在同步），快照取不下来。请完全退出 Zotero 后再导入——macOS 点窗口红色 ✕ 只是关窗口，要用 ⌘Q 或 Dock 图标右键退出；Windows 退出后留意托盘里不再有 Zotero。".into(),
                        );
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
        }
    }
    snapshot
        .execute_batch("PRAGMA query_only = ON;")
        .map_err(|e| e.to_string())?;
    Ok(snapshot)
}

pub fn inspect_library(explicit_dir: Option<&str>) -> Result<ZoteroLibraryDto, String> {
    let dir = locate_data_dir(explicit_dir)?;
    let db_path = dir.join("zotero.sqlite");
    let conn = open_snapshot(&db_path)?;
    let result = (|| -> Result<ZoteroLibraryDto, String> {
        let mut stmt = conn
            .prepare(
                "SELECT c.collectionID, c.collectionName, \
                 (SELECT COUNT(*) FROM collectionItems ci \
                  JOIN items i ON i.itemID = ci.itemID \
                  JOIN itemTypes it ON it.itemTypeID = i.itemTypeID \
                  WHERE ci.collectionID = c.collectionID \
                    AND it.typeName NOT IN ('attachment','note') \
                    AND i.itemID NOT IN (SELECT itemID FROM deletedItems)) \
                 FROM collections c ORDER BY c.collectionName",
            )
            .map_err(|e| format!("读取分类失败: {e}"))?;
        let collections = stmt
            .query_map([], |row| {
                Ok(ZoteroCollectionDto {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    count: row.get(2)?,
                })
            })
            .map_err(|e| format!("读取分类失败: {e}"))?
            .filter_map(|r| r.ok())
            .collect();
        let total: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM items i JOIN itemTypes it ON it.itemTypeID = i.itemTypeID \
                 WHERE it.typeName NOT IN ('attachment','note') \
                   AND i.itemID NOT IN (SELECT itemID FROM deletedItems)",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        Ok(ZoteroLibraryDto {
            db_path: db_path.to_string_lossy().into_owned(),
            storage_dir: dir.join("storage").to_string_lossy().into_owned(),
            collections,
            total,
        })
    })();
    drop(conn);
    result
}

/// 从 Zotero 的 date 字段里抠四位年份。
/// 该字段是自由文本 + Zotero 自己的多段格式（如 "2025-12-00 12/2025"、"2024-00-00 2024"），
/// 不能当 ISO 日期解析，只取第一个四位数字。
fn extract_year(raw: &str) -> Option<String> {
    let bytes: Vec<char> = raw.chars().collect();
    for w in bytes.windows(4) {
        if w.iter().all(|c| c.is_ascii_digit()) {
            let y: String = w.iter().collect();
            // 合理年份区间，避免抓到卷号/页码
            if (1500..=2200).contains(&y.parse::<i32>().unwrap_or(0)) {
                return Some(y);
            }
        }
    }
    None
}

/// 读取条目（collection_id = None 表示整库）
#[cfg(test)]
pub fn read_items(
    explicit_dir: Option<&str>,
    collection_id: Option<i64>,
) -> Result<Vec<ZoteroItemDto>, String> {
    read_items_with_base(explicit_dir, collection_id, None)
}

fn read_items_with_base(
    explicit_dir: Option<&str>,
    collection_id: Option<i64>,
    linked_base: Option<&Path>,
) -> Result<Vec<ZoteroItemDto>, String> {
    let dir = locate_data_dir(explicit_dir)?;
    let conn = open_snapshot(&dir.join("zotero.sqlite"))?;
    let storage = dir.join("storage");
    let result = (|| -> Result<Vec<ZoteroItemDto>, String> {
        let base = "SELECT i.itemID, i.key, it.typeName, \
             MAX(CASE WHEN f.fieldName='title' THEN idv.value END), \
             MAX(CASE WHEN f.fieldName='date' THEN idv.value END), \
             MAX(CASE WHEN f.fieldName='DOI' THEN idv.value END), \
             MAX(CASE WHEN f.fieldName='publicationTitle' THEN idv.value END), i.libraryID \
             FROM items i \
             JOIN itemTypes it ON it.itemTypeID = i.itemTypeID \
             LEFT JOIN itemData id ON id.itemID = i.itemID \
             LEFT JOIN itemDataValues idv ON idv.valueID = id.valueID \
             LEFT JOIN fields f ON f.fieldID = id.fieldID \
             WHERE it.typeName NOT IN ('attachment','note') \
               AND i.itemID NOT IN (SELECT itemID FROM deletedItems)";
        let sql = match collection_id {
            Some(_) => format!(
                "{base} AND i.itemID IN (SELECT itemID FROM collectionItems WHERE collectionID = ?1) \
                 GROUP BY i.itemID"
            ),
            None => format!("{base} GROUP BY i.itemID"),
        };
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("读取条目失败: {e}"))?;
        let map_row = |row: &rusqlite::Row| -> rusqlite::Result<(i64, ZoteroItemDto)> {
            let item_id: i64 = row.get(0)?;
            let date: Option<String> = row.get(4)?;
            Ok((
                item_id,
                ZoteroItemDto {
                    key: row.get(1)?,
                    item_type: row.get::<_, Option<String>>(2)?.unwrap_or_default(),
                    title: row.get::<_, Option<String>>(3)?.unwrap_or_default(),
                    creators: Vec::new(),
                    year: date.as_deref().and_then(extract_year),
                    doi: row.get(5)?,
                    publication: row.get(6)?,
                    pdf_path: None,
                    fields: BTreeMap::new(),
                    library_id: row.get(7)?,
                },
            ))
        };
        let rows: Vec<(i64, ZoteroItemDto)> = match collection_id {
            Some(cid) => stmt
                .query_map([cid], map_row)
                .map_err(|e| format!("读取条目失败: {e}"))?
                .collect::<Result<_, _>>()
                .map_err(|e| format!("读取条目失败: {e}"))?,
            None => stmt
                .query_map([], map_row)
                .map_err(|e| format!("读取条目失败: {e}"))?
                .collect::<Result<_, _>>()
                .map_err(|e| format!("读取条目失败: {e}"))?,
        };

        let mut out = Vec::with_capacity(rows.len());
        for (item_id, mut item) in rows {
            item.creators = read_creators(&conn, item_id);
            let mut fields = conn.prepare("SELECT f.fieldName, v.value FROM itemData d JOIN fields f ON f.fieldID=d.fieldID JOIN itemDataValues v ON v.valueID=d.valueID WHERE d.itemID=?1")
                .map_err(|e| e.to_string())?;
            item.fields = fields
                .query_map([item_id], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|e| e.to_string())?
                .collect::<Result<_, _>>()
                .map_err(|e| e.to_string())?;
            item.pdf_path = find_pdf(&conn, &storage, item_id, linked_base);
            if !item.title.trim().is_empty() {
                out.push(item);
            }
        }
        out.sort_by(|a, b| a.title.to_lowercase().cmp(&b.title.to_lowercase()));
        Ok(out)
    })();
    drop(conn);
    result
}

fn read_creators(conn: &Connection, item_id: i64) -> Vec<String> {
    let mut stmt = match conn.prepare(
        "SELECT cr.lastName, cr.firstName FROM itemCreators ic \
         JOIN creators cr ON cr.creatorID = ic.creatorID \
         WHERE ic.itemID = ?1 ORDER BY ic.orderIndex",
    ) {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    stmt.query_map([item_id], |row| {
        let last: String = row.get::<_, Option<String>>(0)?.unwrap_or_default();
        let first: String = row.get::<_, Option<String>>(1)?.unwrap_or_default();
        Ok(if first.trim().is_empty() {
            last
        } else {
            format!("{last}, {first}")
        })
    })
    .map(|rows| {
        rows.filter_map(|r| r.ok())
            .filter(|s| !s.trim().is_empty())
            .collect()
    })
    .unwrap_or_default()
}

/// 附件是补充材料（SI / ESI）而不是正文：附件标题、下载地址、文件名、Zotero 全文索引开头任一处说是就算。
/// 一个条目常挂正文 + SI 两份 PDF，库里谁先谁后不定（2026-10-23 HER 实证：Fan2022 正文、SI 都在，拿成了 26 页 SI）。
fn is_supplement(title: &str, url: &str, file_name: &str, text_head: &str) -> bool {
    let meta = format!("{title} {file_name}").to_lowercase();
    let url = url.to_lowercase();
    // 全文索引只看第一行开头（SI 文件以「Electronic Supplementary Material (ESI) for…」「1 Supporting Information」起头）：
    // 正文首页脚注里也常有「Electronic supplementary information (ESI) available」，不能整页搜
    let head: String = text_head
        .trim_start_matches(|c: char| !c.is_alphabetic())
        .chars()
        .take(60)
        .collect::<String>()
        .to_lowercase();
    ["supplementary", "supporting information", "supplemental"]
        .iter()
        .any(|m| meta.contains(m))
        || ["suppdata", "/suppl", "supplementary", "supporting-information"]
            .iter()
            .any(|m| url.contains(m))
        || [
            "supplementary material",
            "supplementary information",
            "supporting information",
            "electronic supplementary",
            "supplementary data",
        ]
        .iter()
        .any(|m| head.contains(m))
}

/// 文件是完整的 PDF：开头有 %PDF、结尾有 %%EOF。没下完的（浏览器中断、镜像站截断）读出来只剩一两页
fn pdf_complete(path: &Path) -> bool {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut file) = fs::File::open(path) else {
        return false;
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let mut head = [0u8; 1024];
    let n = file.read(&mut head).unwrap_or(0);
    if !head[..n].windows(4).any(|w| w == b"%PDF") {
        return false;
    }
    let tail_len = len.min(2048);
    if file.seek(SeekFrom::Start(len - tail_len)).is_err() {
        return false;
    }
    let mut tail = Vec::with_capacity(tail_len as usize);
    file.read_to_end(&mut tail).is_ok() && tail.windows(5).any(|w| w == b"%%EOF")
}

/// 找该条目已下载的正文 PDF。附件 path 有三种形态：
/// - `storage:<文件名>`（导入的副本）→ 实际落在 <storage>/<附件key>/<文件名>
/// - 绝对路径（linkMode=2 链接文件，ZotFile 等常见）→ 直接用
/// - `attachments:<相对路径>`：只在用户明确选择链接附件基目录后解析；拒绝越界。
///
/// 补充材料和没下完的文件不算全文：只剩这些时返回 None，交给待获取补正文（不然 Agent 拿 SI 当正文读）。
fn find_pdf(
    conn: &Connection,
    storage: &Path,
    item_id: i64,
    linked_base: Option<&Path>,
) -> Option<String> {
    let mut stmt = conn
        .prepare(
            "SELECT ai.key, a.path, \
               (SELECT v.value FROM itemData d JOIN fields f ON f.fieldID = d.fieldID \
                  JOIN itemDataValues v ON v.valueID = d.valueID \
                  WHERE d.itemID = a.itemID AND f.fieldName = 'title'), \
               (SELECT v.value FROM itemData d JOIN fields f ON f.fieldID = d.fieldID \
                  JOIN itemDataValues v ON v.valueID = d.valueID \
                  WHERE d.itemID = a.itemID AND f.fieldName = 'url') \
             FROM itemAttachments a \
             JOIN items ai ON ai.itemID = a.itemID \
             WHERE a.parentItemID = ?1 AND a.contentType = 'application/pdf' \
               AND a.itemID NOT IN (SELECT itemID FROM deletedItems) \
             ORDER BY ai.dateAdded, a.itemID",
        )
        .ok()?;
    let rows = stmt
        .query_map([item_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                row.get::<_, Option<String>>(2)?.unwrap_or_default(),
                row.get::<_, Option<String>>(3)?.unwrap_or_default(),
            ))
        })
        .ok()?;
    for (key, path, title, url) in rows.filter_map(|r| r.ok()) {
        if path.is_empty() {
            continue;
        }
        let candidate = if let Some(relative) = path.strip_prefix("attachments:") {
            let Some(base) = linked_base else {
                continue;
            };
            if Path::new(relative).is_absolute()
                || relative.replace('\\', "/").split('/').any(|p| p == "..")
            {
                continue;
            }
            let Ok(base) = crate::paths::canonicalize_plain(base) else {
                continue;
            };
            let Ok(candidate) = crate::paths::canonicalize_plain(&base.join(relative)) else {
                continue;
            };
            if !crate::paths::path_within_path(&candidate, &base) {
                continue;
            }
            candidate
        } else {
            match path.strip_prefix("storage:") {
                Some(name) if !name.is_empty() => storage.join(&key).join(name),
                Some(_) => continue,
                // 链接文件：库里存的就是绝对路径
                None => PathBuf::from(&path),
            }
        };
        if !candidate.is_file() {
            continue;
        }
        // Zotero 的全文索引（.zotero-ft-cache）在附件自己的 storage 目录里，链接文件也是
        let text_head = fs::File::open(storage.join(&key).join(".zotero-ft-cache"))
            .ok()
            .and_then(|f| {
                use std::io::Read;
                let mut buf = Vec::new();
                f.take(1024).read_to_end(&mut buf).ok()?;
                Some(String::from_utf8_lossy(&buf).into_owned())
            })
            .unwrap_or_default();
        let file_name = candidate
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        if is_supplement(&title, &url, &file_name, &text_head) || !pdf_complete(&candidate) {
            continue;
        }
        return Some(candidate.to_string_lossy().into_owned());
    }
    None
}

/// Zotero 条目类型 → BibTeX 条目类型。全按 @article 会把学位论文/书籍标错，
/// 投稿时参考文献格式直接出错。未知类型回落 misc（诚实的「不知道」，不冒充期刊论文）
fn bib_entry_type(item_type: &str) -> &'static str {
    match item_type {
        "journalArticle" | "magazineArticle" | "newspaperArticle" => "article",
        "book" => "book",
        "bookSection" => "incollection",
        "conferencePaper" => "inproceedings",
        "thesis" => "phdthesis",
        "report" | "manuscript" | "preprint" => "techreport",
        "webpage" | "blogPost" => "online",
        "patent" => "patent",
        _ => "misc",
    }
}

/// 导出键采用稳定 Zotero 身份；主引用库已有键只由人工对账保留。
/// 去掉题名前人手加的编号（【77】、[12]、19~.），只用于显示（项目资源名、任务书），引文库照原样。
/// 与导出脚本 bridge.py `strip_title_prefix` 同一口径。
fn strip_title_prefix(title: &str) -> &str {
    let s = title.trim_start();
    let digits_then = |rest: &str| -> Option<usize> {
        let rest_trim = rest.trim_start();
        let lead = rest.len() - rest_trim.len();
        let n = rest_trim.bytes().take_while(u8::is_ascii_digit).count();
        (n > 0).then_some(lead + n)
    };
    let after = if let Some(rest) = s.strip_prefix('【') {
        digits_then(rest).and_then(|n| rest[n..].trim_start().strip_prefix('】'))
    } else if let Some(rest) = s.strip_prefix('[') {
        digits_then(rest).and_then(|n| rest[n..].trim_start().strip_prefix(']'))
    } else {
        digits_then(s).and_then(|n| {
            let r = s[n..].trim_start().strip_prefix('~')?.trim_start();
            Some(r.strip_prefix('.').unwrap_or(r))
        })
    };
    match after.map(str::trim_start) {
        Some(rest) if !rest.is_empty() => rest,
        _ => title,
    }
}

fn bib_key(item: &ZoteroItemDto) -> String {
    // Zotero library + item key 是稳定身份，不随标题修订、排序或同姓条目增减漂移。
    format!("zotero{}{}", item.library_id, item.key.to_ascii_lowercase())
}

/// 生成 BibTeX 全文。缺字段一律标「待补」而不是编造——与 lit-notes 技能同一口径。
fn bib_escape(value: &str) -> String {
    let mut out = String::new();
    for ch in value.chars() {
        match ch {
            '\\' => out.push_str("\\textbackslash{}"),
            '&' | '%' | '_' | '#' | '{' | '}' | '$' => {
                out.push('\\');
                out.push(ch);
            }
            '\r' | '\n' => out.push(' '),
            _ => out.push(ch),
        }
    }
    out
}

pub fn render_bibtex(items: &[ZoteroItemDto]) -> String {
    let mut used: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let mut out = String::from("% 由 Mesa 从 Zotero 导入生成；缺失字段标「待补」，未编造\n\n");
    for item in items {
        let base = bib_key(item);
        let n = used.entry(base.clone()).or_insert(0);
        *n += 1;
        let key = if *n == 1 {
            base
        } else {
            format!("{base}-{}", *n)
        };
        out.push_str(&format!("@{}{{{key},\n", bib_entry_type(&item.item_type)));
        out.push_str(&format!("  title = {{{}}},\n", bib_escape(&item.title)));
        let authors = if item.creators.is_empty() {
            "待补".to_string()
        } else {
            item.creators
                .iter()
                .map(|c| bib_escape(c))
                .collect::<Vec<_>>()
                .join(" and ")
        };
        out.push_str(&format!("  author = {{{authors}}},\n"));
        out.push_str(&format!(
            "  year = {{{}}},\n",
            item.year.clone().unwrap_or_else(|| "待补".into())
        ));
        // journal 只对期刊类有意义：学位论文/书籍写个「待补 journal」是噪音
        if bib_entry_type(&item.item_type) == "article" {
            out.push_str(&format!(
                "  journal = {{{}}},\n",
                bib_escape(item.publication.as_deref().unwrap_or("待补"))
            ));
        } else if !item.fields.contains_key("bookTitle")
            && !item.fields.contains_key("conferenceName")
        {
            if let Some(p) = &item.publication {
                if !p.trim().is_empty() {
                    out.push_str(&format!("  booktitle = {{{}}},\n", bib_escape(p)));
                }
            }
        }
        if let Some(doi) = &item.doi {
            if !doi.trim().is_empty() {
                out.push_str(&format!("  doi = {{{}}},\n", bib_escape(doi)));
            }
        }
        for (source, target) in [
            ("volume", "volume"),
            ("issue", "number"),
            ("pages", "pages"),
            ("url", "url"),
            ("ISBN", "isbn"),
            ("publisher", "publisher"),
            ("university", "school"),
            ("bookTitle", "booktitle"),
            ("conferenceName", "booktitle"),
        ] {
            if let Some(value) = item.fields.get(source).filter(|s| !s.trim().is_empty()) {
                out.push_str(&format!("  {target} = {{{}}},\n", bib_escape(value)));
            }
        }
        out.push_str("}\n\n");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Zotero 6 导不进 RIS / BibTeX：按 application.ini 的版本号先拦下
    #[test]
    fn detects_unpatched_macos_zotero_scpt_bytecode() {
        let unpatched = b"FasdUAS 1.101.10\x00\x00getPath\x00cura\x00";
        assert!(zotero_scpt_has_current_app_bug(unpatched));

        let mut patched = b"FasdUAS 1.101.10\x00\x00getPath\x00".to_vec();
        patched.extend(
            "com.microsoft.Word"
                .encode_utf16()
                .flat_map(|u| u.to_be_bytes()),
        );
        assert!(!zotero_scpt_has_current_app_bug(&patched));
        assert!(!zotero_scpt_has_current_app_bug(b"plain text"));
    }

    #[test]
    fn zotero_six_is_too_old() {
        let ini = "[App]\r\nVendor=Zotero\r\nName=Zotero\r\nVersion=6.0.36\r\nBuildID=20240313202508\r\n\r\n[Gecko]\r\nMinVersion=60.0\r\n";
        assert_eq!(ini_version(ini).as_deref(), Some("6.0.36"));
        assert!(zotero_too_old("6.0.36"));
        assert!(!zotero_too_old("7.0.11"));
        assert!(!zotero_too_old("8.0"));
        assert!(!zotero_too_old("unknown"), "认不出版本不拦");
        assert!(zotero_too_old_message("6.0.36", "papers/zotero-library.ris").contains("Zotero 7"));
    }

    /// 交给 Zotero 的 file URL 全是 ASCII：中文目录、空格都编码，盘符冒号与分隔符留着
    #[test]
    fn file_url_is_ascii_with_drive_kept() {
        assert_eq!(
            file_url(Path::new(r"D:\HER综述\HER\papers\zotero-library.ris")),
            "file:///D:/HER%E7%BB%BC%E8%BF%B0/HER/papers/zotero-library.ris"
        );
        assert_eq!(
            file_url(Path::new("/Users/me/My Papers/a.ris")),
            "file:///Users/me/My%20Papers/a.ris"
        );
    }

    #[test]
    fn zotero_native_import_ext_allows_ris_bib_json() {
        assert!(zotero_native_import_ext("ris"));
        assert!(zotero_native_import_ext("bib"));
        assert!(zotero_native_import_ext("json"));
        assert!(zotero_native_import_ext("xml"));
        assert!(!zotero_native_import_ext("pdf"));
        assert!(!zotero_native_import_ext("xpi"));
    }

    fn item(title: &str, creators: &[&str], year: Option<&str>) -> ZoteroItemDto {
        ZoteroItemDto {
            key: "ABCD1234".into(),
            fields: BTreeMap::new(),
            library_id: 1,
            title: title.into(),
            creators: creators.iter().map(|s| (*s).to_string()).collect(),
            year: year.map(|s| s.to_string()),
            doi: None,
            publication: None,
            pdf_path: None,
            item_type: "journalArticle".into(),
        }
    }

    #[test]
    fn extract_year_handles_zotero_date_formats() {
        // Zotero 的 date 是自由文本 + 多段格式，不能当 ISO 解析
        assert_eq!(extract_year("2025-12-00 12/2025").as_deref(), Some("2025"));
        assert_eq!(extract_year("2024-00-00 2024").as_deref(), Some("2024"));
        assert_eq!(
            extract_year("2026-05-05 2026-05-05").as_deref(),
            Some("2026")
        );
        assert_eq!(extract_year("in press").as_deref(), None);
        // 不该把卷号/页码当年份
        assert_eq!(extract_year("vol. 12, pp. 3345").as_deref(), None);
    }

    #[test]
    fn bib_key_is_stable_and_ascii() {
        let i = item(
            "Transition Metal Borides for HER",
            &["Hong, Tongzhou"],
            Some("2025"),
        );
        assert_eq!(bib_key(&i), "zotero1abcd1234");
        // 无作者/无年份也要出得来键，不 panic
        let bare = item("某中文标题", &[], None);
        assert!(!bib_key(&bare).is_empty());
    }

    #[test]
    fn render_bibtex_dedupes_keys_and_marks_missing() {
        let items = vec![
            item("Alpha Study", &["Li, Wei"], Some("2024")),
            item("Alpha Study", &["Li, Wei"], Some("2024")),
            item("无作者的条目", &[], None),
        ];
        let bib = render_bibtex(&items);
        assert!(bib.contains("@article{zotero1abcd1234,"), "{bib}");
        // 同键第二条加后缀，不产生重复键
        assert!(bib.contains("@article{zotero1abcd1234-2,"), "{bib}");
        // 缺字段标「待补」，不编造
        assert!(bib.contains("author = {待补}"), "{bib}");
        assert!(bib.contains("year = {待补}"), "{bib}");
        assert!(!bib.contains("doi = {}"), "空 DOI 不该写出来: {bib}");
    }

    #[test]
    fn bib_entry_type_maps_beyond_articles() {
        // 全按 @article 会把学位论文/书籍标错，投稿时参考文献格式直接出错
        assert_eq!(bib_entry_type("journalArticle"), "article");
        assert_eq!(bib_entry_type("thesis"), "phdthesis");
        assert_eq!(bib_entry_type("book"), "book");
        assert_eq!(bib_entry_type("conferencePaper"), "inproceedings");
        assert_eq!(bib_entry_type("preprint"), "techreport");
        // 未知类型回落 misc，不冒充期刊论文
        assert_eq!(bib_entry_type("podcast"), "misc");
        assert_eq!(bib_entry_type(""), "misc");
    }

    #[test]
    fn render_bibtex_respects_item_type() {
        let mut thesis = item("某某方向研究", &["Hong, T"], Some("2026"));
        thesis.item_type = "thesis".into();
        thesis.publication = Some("某大学".into());
        let bib = render_bibtex(&[thesis]);
        assert!(bib.contains("@phdthesis{"), "{bib}");
        // 非期刊类不写 journal 字段（写个「待补 journal」是噪音）
        assert!(!bib.contains("journal ="), "{bib}");
        assert!(bib.contains("booktitle = {某大学}"), "{bib}");
    }

    #[test]
    fn locate_data_dir_rejects_missing() {
        assert!(locate_data_dir(Some("/definitely/not/here")).is_err());
    }

    #[test]
    fn online_snapshot_is_consistent_and_query_only() {
        let root =
            std::env::temp_dir().join(format!("mesa-zotero-snapshot-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let path = root.join("zotero.sqlite");
        let mut source = Connection::open(&path).unwrap();
        source.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE example(value TEXT); INSERT INTO example VALUES ('committed');").unwrap();
        let tx = source.transaction().unwrap();
        tx.execute("UPDATE example SET value='uncommitted'", [])
            .unwrap();
        let snapshot = open_snapshot(&path).unwrap();
        assert_eq!(
            snapshot
                .query_row("SELECT value FROM example", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "committed"
        );
        assert!(snapshot.execute("DELETE FROM example", []).is_err());
        tx.rollback().unwrap();
        drop(snapshot);
        drop(source);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn strip_title_prefix_drops_hand_numbering_only() {
        assert_eq!(strip_title_prefix("【20】Integrating trace ruthenium"), "Integrating trace ruthenium");
        assert_eq!(strip_title_prefix(" [12] MoS2 edges"), "MoS2 edges");
        assert_eq!(strip_title_prefix("19~.Construction of efficient"), "Construction of efficient");
        assert_eq!(strip_title_prefix("51~ Boron-based"), "Boron-based");
        // 不是人手编号的不动
        assert_eq!(strip_title_prefix("2D materials for HER"), "2D materials for HER");
        assert_eq!(strip_title_prefix("3D well-ordered wood"), "3D well-ordered wood");
        assert_eq!(strip_title_prefix("【20】"), "【20】");
    }

    #[test]
    fn find_pdf_prefers_main_text_over_supplement_and_truncated() {
        let root = std::env::temp_dir().join(format!("mesa-zotero-pdf-{}", uuid::Uuid::new_v4()));
        let storage = root.join("storage");
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE items(itemID INTEGER PRIMARY KEY, key TEXT, dateAdded TEXT);
             CREATE TABLE itemAttachments(itemID INTEGER, parentItemID INTEGER, contentType TEXT, path TEXT);
             CREATE TABLE deletedItems(itemID INTEGER);
             CREATE TABLE fields(fieldID INTEGER, fieldName TEXT);
             CREATE TABLE itemDataValues(valueID INTEGER, value TEXT);
             CREATE TABLE itemData(itemID INTEGER, fieldID INTEGER, valueID INTEGER);
             INSERT INTO fields VALUES (1, 'title'), (2, 'url');",
        )
        .unwrap();
        let full = b"%PDF-1.6\n1 0 obj\nendobj\ntrailer\nstartxref\n9\n%%EOF\n".to_vec();
        // (附件 key, 加入时间, 文件内容, 附件标题, 下载地址, 全文索引开头)
        let attach = |parent: i64, id: i64, key: &str, added: &str, body: &[u8], title: &str, url: &str, ft: &str| {
            fs::create_dir_all(storage.join(key)).unwrap();
            fs::write(storage.join(key).join("paper.pdf"), body).unwrap();
            if !ft.is_empty() {
                fs::write(storage.join(key).join(".zotero-ft-cache"), ft).unwrap();
            }
            conn.execute("INSERT INTO items VALUES (?1, ?2, ?3)", rusqlite::params![id, key, added]).unwrap();
            conn.execute(
                "INSERT INTO itemAttachments VALUES (?1, ?2, 'application/pdf', 'storage:paper.pdf')",
                rusqlite::params![id, parent],
            )
            .unwrap();
            for (field, value) in [(1, title), (2, url)] {
                let vid = id * 10 + field;
                conn.execute("INSERT INTO itemDataValues VALUES (?1, ?2)", rusqlite::params![vid, value]).unwrap();
                conn.execute("INSERT INTO itemData VALUES (?1, ?2, ?3)", rusqlite::params![id, field, vid]).unwrap();
            }
        };
        // 条目 1：先加的是 SI（地址带 suppdata、全文开头 ESI），后加的才是正文
        attach(1, 11, "SIFIRST1", "2023-06-16", &full, "Fan et al_2022.pdf", "https://www.rsc.org/suppdata/d1/ta/x1.pdf", "Electronic Supplementary Material (ESI) for Journal of Materials Chemistry A");
        attach(1, 12, "MAINTEXT", "2023-07-06", &full, "Construction.pdf", "", "Journal of Materials Chemistry A Published on 10 December 2021. Electronic supplementary information (ESI) available");
        // 条目 2：正文没下完（无 %%EOF），另一份是 SI——都不算全文
        attach(2, 21, "TRUNCATE", "2023-09-18", b"%PDF-1.6\n9 0 obj<</Subtype/Link>>", "Bak et al_2011.pdf", "", "");
        attach(2, 22, "BAKSUPPL", "2023-09-18", &full, "Supplementary Information PDF", "", "");
        let got = find_pdf(&conn, &storage, 1, None).unwrap();
        assert!(Path::new(&got).starts_with(storage.join("MAINTEXT")), "{got}");
        assert_eq!(find_pdf(&conn, &storage, 2, None), None);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn imports_keep_resources_and_every_candidate_without_overwriting_main_bib() {
        let root =
            std::env::temp_dir().join(format!("mesa-zotero-import-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join(".ccode")).unwrap();
        fs::write(
            root.join(".ccode/project.toml"),
            "settings = [\"保留原始数据\"]\n",
        )
        .unwrap();
        let pdf = root.join("paper.pdf");
        fs::write(&pdf, "PDF fixture").unwrap();
        let mut paper = item("Example", &["Doe, Jane"], Some("2026"));
        paper.pdf_path = Some(pdf.to_string_lossy().into_owned());
        let first = import_items_at(&root, &[paper.clone()]).unwrap();
        assert_eq!(first.config.lit_source, "zotero");
        assert_eq!(first.pdf_count, 1);
        assert_eq!(
            first
                .config
                .resources
                .iter()
                .filter(|r| r.kind == "paper")
                .count(),
            1
        );
        let original = fs::read(root.join("references.bib")).unwrap();
        let second = import_items_at(&root, &[paper.clone()]).unwrap();
        let third = import_items_at(&root, &[paper]).unwrap();
        assert_ne!(second.bib_rel, third.bib_rel);
        assert!(root.join(&second.bib_rel).is_file());
        assert_eq!(fs::read(root.join("references.bib")).unwrap(), original);
        assert_eq!(
            third
                .config
                .resources
                .iter()
                .filter(|r| r.kind == "paper")
                .count(),
            1
        );
        assert!(third
            .config
            .resources
            .iter()
            .any(|r| r.path == second.bib_rel && r.kind == "reference"));
        assert!(third.config.settings.contains(&"保留原始数据".into()));
        let manifest: serde_json::Value =
            serde_json::from_slice(&fs::read(root.join(third.manifest_rel)).unwrap()).unwrap();
        assert_eq!(manifest[0]["id"], "1:ABCD1234");
        assert_eq!(manifest[0]["bibKey"], "zotero1abcd1234");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn title_changes_do_not_change_keys_and_export_preserves_metadata() {
        let mut paper = item("A & B_{test}", &["Doe, Jane"], Some("2026"));
        paper.fields.insert("volume".into(), "12".into());
        paper.fields.insert("pages".into(), "1--4".into());
        let key = bib_key(&paper);
        paper.title = "Corrected title".into();
        assert_eq!(bib_key(&paper), key);
        assert!(render_bibtex(&[paper]).contains("volume = {12}"));
        assert_eq!(bib_escape("A&B_{x}"), "A\\&B\\_\\{x\\}");
    }

    /// 实机验证（默认不跑：依赖本机真实 Zotero 库，CI 与他人机器上没有）。
    /// 手动跑：cargo test zotero -- --ignored --nocapture
    #[test]
    #[ignore]
    fn real_library_end_to_end() {
        let lib = match inspect_library(None) {
            Ok(l) => l,
            Err(e) => {
                eprintln!("跳过：{e}");
                return;
            }
        };
        eprintln!("库：{} 条，分类 {} 个", lib.total, lib.collections.len());
        for c in &lib.collections {
            eprintln!("  [{}] {} — {} 条", c.id, c.name, c.count);
        }
        let items = read_items(None, lib.collections.first().map(|c| c.id)).unwrap();
        eprintln!("首个分类读出 {} 条", items.len());
        let with_pdf = items.iter().filter(|i| i.pdf_path.is_some()).count();
        let with_doi = items.iter().filter(|i| i.doi.is_some()).count();
        let with_year = items.iter().filter(|i| i.year.is_some()).count();
        eprintln!("  有 PDF {with_pdf} / 有 DOI {with_doi} / 有年份 {with_year}");
        for i in items.iter().take(3) {
            eprintln!(
                "  · {} | {} | {} | pdf={}",
                i.year.clone().unwrap_or_else(|| "?".into()),
                i.creators.first().cloned().unwrap_or_else(|| "?".into()),
                i.title.chars().take(50).collect::<String>(),
                i.pdf_path.is_some()
            );
        }
        let bib = render_bibtex(&items);
        eprintln!(
            "--- bib 前 400 字 ---\n{}",
            bib.chars().take(400).collect::<String>()
        );
        // 硬断言：键唯一（重复键会让 bib-check 全线误报）
        let keys: Vec<&str> = bib
            .lines()
            .filter_map(|l| l.strip_prefix("@article{"))
            .filter_map(|l| l.strip_suffix(','))
            .collect();
        let uniq: std::collections::HashSet<&&str> = keys.iter().collect();
        assert_eq!(keys.len(), uniq.len(), "bib 键必须唯一");
        assert!(!items.is_empty(), "首个分类不该是空的");

        // 整库路径单独验一遍：PDF 多半挂在未分类条目上，
        // 只测某个分类会漏掉 find_pdf 这条链路（实测 references 分类下 0 个 PDF，
        // 而库里有 4 个——附件的父条目不在任何分类里）
        let all = read_items(None, None).unwrap();
        let all_pdf = all.iter().filter(|i| i.pdf_path.is_some()).count();
        eprintln!("整库 {} 条，其中带 PDF {} 条", all.len(), all_pdf);
        for i in all.iter().filter(|i| i.pdf_path.as_deref().is_some()).take(3) {
            let p = i.pdf_path.as_deref().unwrap();
            eprintln!("  pdf: {p}");
            assert!(
                std::path::Path::new(p).is_file(),
                "find_pdf 返回的路径必须真实存在: {p}"
            );
        }
        assert!(all.len() >= items.len(), "整库不该少于单个分类");
    }

    #[test]
    fn stage_zotero_import_uses_project_name_as_collection_stem() {
        let dir = std::env::temp_dir().join(format!("ccode-zot-stage-{}", uuid::Uuid::new_v4()));
        let proj = dir.join("HER催化综述");
        fs::create_dir_all(proj.join("papers")).unwrap();
        let src = proj.join("papers/zotero-library.ris");
        fs::write(&src, "TY  - JOUR\r\nTI  - Test\r\nER  - \r\n").unwrap();
        let (staged, name) = stage_zotero_import_named(&src, &proj, "ris").unwrap();
        assert_eq!(name, "HER催化综述");
        assert!(staged.ends_with("HER催化综述.ris"));
        assert_eq!(fs::read_to_string(&staged).unwrap(), "TY  - JOUR\r\nTI  - Test\r\nER  - \r\n");
        let _ = fs::remove_dir_all(&dir);
        if let Some(slot) = staged.parent() {
            let _ = fs::remove_dir_all(slot);
        }
    }

    #[test]
    fn clean_zotero_sync_health_hides_clean_notice_and_keeps_dirty_warning() {
        let ok = "带上 31 篇全文 PDF、23 篇精读笔记。\n\
                  本次交给 Zotero 33 条（其中 33 条库里已有同一 DOI，导入后在 Zotero「重复条目」里挑着合并）。\n\
                  库体检：库里没有旧版导出的脏记录。";
        assert_eq!(
            clean_zotero_sync_health(ok),
            "带上 31 篇全文 PDF、23 篇精读笔记。\n本次交给 Zotero 33 条（33 条库内已有同 DOI，可在「重复条目」合并）。"
        );
        let dirty = "本次交给 Zotero 2 条。\n库体检：检出 1 条旧版导出的脏记录：\n- Bad item";
        assert!(clean_zotero_sync_health(dirty).contains("检出 1 条旧版导出的脏记录"));
    }

    #[test]
    fn refresh_library_ris_writes_rich_xml_and_pdf_attachments() {
        let Some(_) = crate::dep_check::usable_python() else {
            return;
        };
        let dir = std::env::temp_dir().join(format!("ccode-zotero-xml-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("papers")).unwrap();
        std::fs::write(dir.join("papers/Masa2016.pdf"), b"%PDF-1.4\n").unwrap();
        std::fs::write(
            dir.join("papers/included.json"),
            r#"[{"id":"Masa2016","title":"Amorphous Co2B for HER","doi":"10.1002/aenm.201502313","decision":"included","pdf":"papers/Masa2016.pdf"}]"#,
        )
        .unwrap();
        std::fs::write(
            dir.join("references.bib"),
            "@article{Masa2016,\n  title = {Amorphous Co2B at 10 mA cm-2},\n  author = {Masa, Justus},\n  year = {2016},\n  journal = {Adv. Energy Mater.},\n  journalabbreviation = {Adv. Energy Mater.},\n  doi = {10.1002/aenm.201502313},\n  volume = {6},\n  number = {6},\n  pages = {1502313},\n  keywords = {HER; boride},\n  abstract = {Dummy abstract.},\n  issn = {1614-6832},\n  date = {2016-01-01},\n}\n",
        )
        .unwrap();
        let res = refresh_library_ris(&dir, crate::library_attach::AttachMode::Pdf);
        let xml_text = std::fs::read_to_string(dir.join("papers/zotero-library.xml")).ok();
        let _ = std::fs::remove_dir_all(&dir);
        let (ris_opt, health) = res.expect("refresh_library_ris");
        assert!(ris_opt.is_some(), "{health}");
        let xml_text = xml_text.expect("zotero-library.xml");
        assert!(
            xml_text.contains(r#"<style face="subscript" font="default" size="100%">2</style>"#),
            "{xml_text}"
        );
        assert!(
            xml_text.contains(r#"<style face="superscript" font="default" size="100%">−2</style>"#),
            "{xml_text}"
        );
        assert!(xml_text.contains("<pdf-urls><url>"), "{xml_text}");
        assert!(xml_text.contains("Masa2016.pdf</url></pdf-urls>"), "{xml_text}");
    }
}

// ===== Tauri commands =====

/// 导入结果：写了哪些文件、多少条、多少 PDF
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroImportDto {
    /// references.bib 相对项目根路径
    pub bib_rel: String,
    pub item_count: usize,
    /// 已登记为项目资源的 PDF 数
    pub pdf_count: usize,
    /// 无 PDF 附件的条目数（这些进 papers/to-fetch.md 的候选，由 agent 后续处理）
    pub missing_pdf: usize,
    pub config: crate::projects::ProjectConfigDto,
    pub manifest_rel: String,
}

// ===== 把 papers/ 已补全文挂进 Zotero（to-fetch 清单「同步到 Zotero」按钮，2026-09-16）=====
// 免 agent 会话：Rust 直连 Zotero 本地 API（127.0.0.1:23119），按 DOI 找条目、
// linked_file 附件挂 papers/ 的 PDF 绝对路径——不复制进 Zotero 存储（与「外部 PDF
// 只读引用」同口径，避免双份文件）。条目不存在时按题录最小字段新建再挂。
// 规则放宽记录：原「Zotero 写库只走技能」扩展为「技能或 UI 显式动作（按钮点击即
// 用户意图）」，见 AGENTS.md / conventions/pipeline.md

fn zotero_native_import_ext(ext: &str) -> bool {
    matches!(ext, "ris" | "bib" | "json" | "xml")
}

/// 打开项目 papers/，方便把 PDF 拖进 Zotero。
#[tauri::command]
pub async fn zotero_open_papers(project_root: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = crate::projects::ensure_task_project_root(Path::new(
            &crate::sessions::expand_tilde(&project_root),
        ))?;
        let papers = root.join("papers");
        if !papers.is_dir() {
            fs::create_dir_all(&papers).map_err(|e| format!("无法创建 papers/: {e}"))?;
        }
        let papers_c =
            crate::paths::canonicalize_plain(&papers).map_err(|e| format!("papers/ 无效: {e}"))?;
        if !crate::paths::path_within_path(&papers_c, &root) {
            return Err("papers/ 不在项目目录内".into());
        }
        tauri_plugin_opener::open_path(&papers_c, None::<&str>)
            .map_err(|e| format!("没法打开 papers/: {e}"))
    })
    .await
    .map_err(|e| format!("{e}"))?
}

/// 按 references.bib 重写 papers/zotero-library.ris。不改 papers/to-fetch.ris。
/// 库里已有同一 DOI 的照样交（2026-10-23 用户拍板：Mesa 的题录字段全，导入后人在 Zotero「重复条目」里挑着合并），
/// 检索时排除的不交。返回 (RIS 路径, 条数+库体检提示)：都由 zotero_rtf --library-ris 打到 stdout。
/// 一条都没有时返回 None——零记录的 RIS 不是合法导入文件（Zotero 报「不支持所选文件的格式」），
/// 调用方直接把提示当反馈，不拉起 Zotero。
pub fn refresh_library_ris(
    project_root: &Path,
    mode: crate::library_attach::AttachMode,
) -> Result<(Option<PathBuf>, String), String> {
    let root =
        crate::paths::canonicalize_plain(project_root).map_err(|e| format!("项目目录无效: {e}"))?;
    let bib = root.join("references.bib");
    if !bib.is_file() {
        return Err("还没有 references.bib。初稿保存进项目后再同步。".into());
    }
    let papers = root.join("papers");
    std::fs::create_dir_all(&papers).map_err(|e| format!("无法创建 papers/: {e}"))?;
    crate::projects::exclude_in_git(&root, "/papers/zotero-library.ris");
    crate::projects::exclude_in_git(&root, "/papers/zotero-library.xml");
    let ris = papers.join("zotero-library.ris");
    let xml = papers.join("zotero-library.xml");
    let stamp = uuid::Uuid::new_v4();
    let script = std::env::temp_dir().join(format!("ccode-zotero-ris-{stamp}.py"));
    crate::storage::atomic_write(
        &script,
        include_str!("../resources/skills/zotero-sync/scripts/zotero_rtf.py").as_bytes(),
        true,
    )?;
    let bridge = script.with_file_name("bridge.py");
    crate::storage::atomic_write(
        &bridge,
        include_str!("../resources/skills/endnote-bridge/scripts/bridge.py").as_bytes(),
        true,
    )?;
    // 库体检用的只读匹配器与 bridge 同目录随包（zotero_rtf --library-ris 会加载它）
    let matcher = script.with_file_name("library_match.py");
    crate::storage::atomic_write(
        &matcher,
        include_str!("../resources/skills/endnote-bridge/scripts/library_match.py").as_bytes(),
        true,
    )?;
    let abbr = script.with_file_name("journal-abbreviations.csv");
    crate::storage::atomic_write(
        &abbr,
        include_bytes!("../resources/journal-abbreviations.csv"),
        true,
    )?;
    // 找真能跑的 Python（dep_check::usable_python，Windows 上 python3 是应用商店占位）
    let py = crate::dep_check::usable_python().ok_or_else(|| {
        "本机找不到 python 3，无法生成 Zotero 导入文件（设置 → 诊断可一键安装 Python）".to_string()
    })?;
    // 从 Zotero / EndNote 导进引文库的老条目常缺摘要、ISSN、日期：有 DOI 的先按 Crossref / OpenAlex 补到
    // 临时副本里再导（同 EndNote 那份；引文库不动，字段已齐的不联网，补不成照原样导）
    let enriched = papers.join(format!(".ccode-zotero-{stamp}.bib"));
    let mut enrich = crate::process::background_command(&py);
    enrich
        .arg(&bridge)
        .arg("--enrich")
        .arg("--input")
        .arg(&bib)
        .arg("--output")
        .arg(&enriched)
        .current_dir(&root);
    // 排除的篇本来就不导，也就不用替它们联网补字段
    if papers.join("included.json").is_file() {
        enrich.arg("--skip-excluded").arg(papers.join("included.json"));
    }
    let mut filled = String::new();
    let source = match crate::process::capture_command(&mut enrich, Duration::from_secs(600), 1024 * 1024) {
        Ok(out) if !out.timed_out && out.status.is_some_and(|s| s.success()) && enriched.is_file() => {
            filled = String::from_utf8_lossy(&out.stdout).trim().to_string();
            enriched.clone()
        }
        _ => {
            let _ = std::fs::remove_file(&enriched);
            bib.clone()
        }
    };
    // 带 PDF / 笔记：按引文库算出每条挂什么（只读），写临时 JSON 交给脚本写 L1 / N1
    let attach_file = std::env::temp_dir().join(format!("ccode-zotero-attach-{stamp}.json"));
    let attach = crate::library_attach::write_plan(&root, &bib, mode, &attach_file);
    let attach = match attach {
        Ok(plan) => plan,
        Err(e) => {
            if source != bib {
                let _ = std::fs::remove_file(&source);
            }
            for f in [&script, &bridge, &matcher, &abbr] {
                let _ = std::fs::remove_file(f);
            }
            return Err(e);
        }
    };
    let mut cmd = crate::process::background_command(&py);
    cmd.arg(&script)
        .arg("--library-ris")
        .arg("--library-xml")
        .arg(&xml)
        .arg("--bib")
        .arg(&source)
        .arg("--ris")
        .arg(&ris)
        .current_dir(&root);
    // 检索时人排除的篇不导（引文库里还留着检索前从 Zotero 导进来、后来排除的条目）
    let included = papers.join("included.json");
    if included.is_file() {
        cmd.arg("--skip-excluded").arg(&included);
    }
    if let Some(plan) = &attach {
        cmd.arg("--attach").arg(&plan.file);
    }
    let out = cmd.output().map_err(|e| format!("无法生成 Zotero RIS: {e}"));
    let _ = std::fs::remove_file(&attach_file);
    if source != bib {
        let _ = std::fs::remove_file(&source);
    }
    let out = out?;
    let _ = std::fs::remove_file(&script);
    let _ = std::fs::remove_file(script.with_file_name("bridge.py"));
    let _ = std::fs::remove_file(script.with_file_name("library_match.py"));
    let _ = std::fs::remove_file(&abbr);
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(if err.trim().is_empty() {
            "生成 Zotero RIS 失败".into()
        } else {
            err.trim().to_string()
        });
    }
    if !ris.is_file() {
        return Err("转换结束但没有 papers/zotero-library.ris".into());
    }
    let health = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if health.contains("交给 Zotero 0 条") {
        return Ok((None, health));
    }
    let attached = attach.as_ref().map(|p| p.summary(mode)).unwrap_or_default();
    let health = [filled, attached, health]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    Ok((Some(ris), health))
}

/// 本机装的 Zotero 版本（application.ini 的 Version=）。找不到返回 None，调用方照常交文件。
/// Windows 跟 zotero_exe 同一处找；macOS 看「应用程序」里的 Zotero.app。Zotero 6 的 ini 在安装根目录，
/// Zotero 7 起挪进 app/ 子目录，两处都看。
fn installed_zotero_version() -> Option<String> {
    #[allow(unused_mut)]
    let mut roots: Vec<PathBuf> = Vec::new();
    #[cfg(any(windows, target_os = "linux"))]
    if let Some(dir) = zotero_exe().and_then(|exe| exe.parent().map(Path::to_path_buf)) {
        roots.push(dir);
    }
    #[cfg(target_os = "macos")]
    {
        roots.push(PathBuf::from("/Applications/Zotero.app/Contents/Resources"));
        if let Some(home) = crate::dirs::home_dir() {
            roots.push(home.join("Applications/Zotero.app/Contents/Resources"));
        }
    }
    roots.into_iter().find_map(|root| {
        [root.join("application.ini"), root.join("app").join("application.ini")]
            .iter()
            .find_map(|ini| fs::read_to_string(ini).ok().and_then(|t| ini_version(&t)))
    })
}

/// application.ini 里 [App] 段的 Version=（Gecko 段也有 MinVersion=，不认它）
fn ini_version(text: &str) -> Option<String> {
    text.lines()
        .map(str::trim)
        .find_map(|line| line.strip_prefix("Version="))
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Zotero 6 及更早：2026 年起它自动更新下来的格式转换器（RIS.js 字符串里有 U+2028、BibTeX.js 用了新正则写法）
/// 在它的 Firefox 60 内核上解析失败，导入 RIS / BibTeX 一律报「不支持所选文件的格式」（2026-10-23 用户调试日志实证：
/// 「Detect using RIS failed: SyntaxError: "" string literal contains an unescaped line break」）。
fn zotero_too_old(version: &str) -> bool {
    version
        .split('.')
        .next()
        .and_then(|major| major.trim().parse::<u32>().ok())
        .is_some_and(|major| major < 7)
}

fn zotero_too_old_message(version: &str, file: &str) -> String {
    format!(
        "没有交给 Zotero：你装的是 Zotero {version}。Zotero 6 已停止更新，它自动下载的新版格式转换器它自己读不了，\
         导入 RIS、BibTeX 都会报「不支持所选文件的格式」。请升级到 Zotero 7 或更新版本（zotero.org/download；\
         原有文献、分类和附件在第一次打开时自动迁移），再点一次「同步到 Zotero」。导入文件已经生成：{file}。"
    )
}

/// 把导入文件交给 Zotero，让它弹「导入」确认。
/// macOS 的「用 Zotero 打开」走 Apple 事件，Zotero 收到的是 `-url file:///…`，会导入。
/// Windows 上「用 Zotero 打开」= 拿路径当裸参数起 zotero.exe，而 Zotero 的命令行只认 `-file <路径>`
/// 和 `-url file:///…`，裸参数不理——Zotero 打开了、没有导入（2026-10-23 用户实测，Zotero 6.0.36；
/// 见安装目录 components/zotero-service.js 的命令行处理）。Zotero 已经开着时，新起的 zotero.exe 把参数转给它后退出。
/// 用 `-url` 交百分号编码的 file URL，不用 `-file <路径>`：路径里有中文（D:\HER综述\…）时，`-file` 经「转给已开着的
/// Zotero」那一程变了样，Zotero 弹了导入确认、随后报「不支持所选文件的格式」（同日实测）；URL 全是 ASCII，不经编码转换。
/// Zotero 自己登记的 zotero:// 打开命令、macOS 的 Apple 事件走的也是 `-url`。
fn hand_file_to_zotero(path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        let exe = zotero_exe().ok_or_else(|| {
            format!(
                "没找到 Zotero（zotero.exe）。打开 Zotero 后用「文件 → 导入」选这份文件：{}",
                path.display()
            )
        })?;
        crate::process::background_command(&exe)
            .arg("-url")
            .arg(file_url(path))
            .spawn()
            .map_err(|e| format!("没法交给 Zotero 打开: {e}"))?;
        Ok(())
    }
    #[cfg(target_os = "linux")]
    {
        let url = file_url(path);
        if let Some(exe) = zotero_exe() {
            crate::process::background_command(&exe)
                .arg("-url")
                .arg(&url)
                .spawn()
                .map_err(|e| format!("没法交给 Zotero 打开: {e}"))?;
            return Ok(());
        }
        if crate::process::background_command("flatpak")
            .args(["info", "org.zotero.Zotero"])
            .output()
            .is_ok_and(|o| o.status.success())
        {
            crate::process::background_command("flatpak")
                .args(["run", "org.zotero.Zotero", "-url", &url])
                .spawn()
                .map_err(|e| format!("没法交给 Zotero 打开: {e}"))?;
            return Ok(());
        }
        tauri_plugin_opener::open_path(path, Some("zotero"))
            .map_err(|_| {
                format!(
                    "没找到 Zotero。打开 Zotero 后用「文件 → 导入」选这份文件：{}",
                    path.display()
                )
            })
    }
    #[cfg(target_os = "macos")]
    {
        tauri_plugin_opener::open_path(path, Some("Zotero"))
            .or_else(|_| tauri_plugin_opener::open_path(path, None::<&str>))
            .map_err(|e| format!("没法交给 Zotero 打开: {e}"))
    }
}

/// 本地路径 → 百分号编码的 file URL（`file:///D:/HER%E7%BB%BC%E8%BF%B0/…`）。盘符的冒号与目录分隔留着，其余非 unreserved 字节编码
#[cfg_attr(not(any(windows, target_os = "linux", test)), allow(dead_code))]
fn file_url(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    let segments: Vec<String> = text
        .split('/')
        .enumerate()
        .map(|(i, seg)| {
            let drive = i == 0 && seg.len() == 2 && seg.ends_with(':') && seg.as_bytes()[0].is_ascii_alphabetic();
            if drive {
                seg.to_string()
            } else {
                crate::client_open::percent_encode(seg)
            }
        })
        .collect();
    let joined = segments.join("/");
    if joined.starts_with('/') {
        format!("file://{joined}")
    } else {
        format!("file:///{joined}")
    }
}

/// Windows 上的 zotero.exe：安装包写的注册表 App Paths → 常见安装目录。找不到返回 None。
#[cfg(windows)]
fn zotero_exe() -> Option<PathBuf> {
    for hive in ["HKLM", "HKCU"] {
        let key = format!(r"{hive}\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\zotero.exe");
        if let Some(value) = crate::process::reg_string(&key, None) {
            let exe = PathBuf::from(value.trim_matches('"'));
            if exe.is_file() {
                return Some(exe);
            }
        }
    }
    let mut dirs: Vec<PathBuf> = ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"]
        .iter()
        .filter_map(|var| std::env::var_os(var))
        .map(|dir| PathBuf::from(dir).join("Zotero"))
        .collect();
    if let Some(local) = crate::dirs::data_local_dir() {
        dirs.push(local.join("Zotero"));
        dirs.push(local.join("Programs").join("Zotero"));
    }
    dirs.into_iter()
        .map(|dir| dir.join("zotero.exe"))
        .find(|exe| exe.is_file())
}

/// Linux 上的 zotero 可执行文件（$PATH、官方 tarball 常见解压目录、发行版包路径）：
/// `.xml` 若走 xdg-open 会进浏览器/编辑器，且裸路径参数 Zotero 不导入，必须找可执行文件传 `-url file:///…`。
#[cfg(target_os = "linux")]
fn zotero_exe() -> Option<PathBuf> {
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let candidate = dir.join("zotero");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    let mut candidates = vec![
        PathBuf::from("/opt/zotero/zotero"),
        PathBuf::from("/opt/Zotero_linux-x86_64/zotero"),
        PathBuf::from("/opt/Zotero_linux-aarch64/zotero"),
        PathBuf::from("/usr/bin/zotero"),
        PathBuf::from("/usr/local/bin/zotero"),
    ];
    if let Some(home) = crate::dirs::home_dir() {
        candidates.push(home.join("Zotero/zotero"));
        candidates.push(home.join(".local/bin/zotero"));
    }
    candidates
        .into_iter()
        .find(|exe| exe.is_file())
        .map(|exe| fs::canonicalize(&exe).unwrap_or(exe))
}

/// 用 Zotero 打开 RIS/BibTeX/CSL JSON（原生导入，不需要 Better BibTeX）。
#[tauri::command]
pub async fn zotero_open_import(
    path: String,
    root: String,
    attach: Option<String>,
) -> Result<String, String> {
    let mode = crate::library_attach::AttachMode::parse(attach.as_deref());
    // 重写 RIS 和打开 Zotero 都在后台线程。按钮立刻显示「正在按引文库生成」。
    tauri::async_runtime::spawn_blocking(move || {
        let root_exp = crate::sessions::expand_tilde(&root);
        let path_exp = crate::sessions::expand_tilde(&path);
        let root_c = crate::paths::canonicalize_plain(std::path::Path::new(&root_exp))
            .map_err(|e| format!("目录无效: {e}"))?;
        let (open_path, health) = if root_c.join("references.bib").is_file() {
            let (ris_opt, health) = refresh_library_ris(&root_c, mode)?;
            let xml = root_c.join("papers/zotero-library.xml");
            let preferred = ris_opt.map(|ris| if xml.is_file() { xml } else { ris });
            (preferred, health)
        } else {
            (Some(std::path::PathBuf::from(&path_exp)), String::new())
        };
        // 一条要导的都没有：不拉起 Zotero，提示就是反馈
        let open_path = match open_path {
            Some(path) => path,
            None => return Ok(health),
        };
        let path_c = crate::paths::canonicalize_plain(&open_path)
            .map_err(|_| "找不到 papers/zotero-library.xml（同步时会按引文库生成）".to_string())?;
        if !crate::paths::path_within_path(&path_c, &root_c) {
            return Err("导入文件不在项目目录内".into());
        }
        let ext = path_c
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !zotero_native_import_ext(&ext) {
            return Err("只打开 RIS / BibTeX / EndNote XML / CSL JSON 给 Zotero 导入".into());
        }
        // Zotero 6 导不进：先说清楚，不拉起一个注定报「不支持所选文件的格式」的导入
        if let Some(version) = installed_zotero_version() {
            if zotero_too_old(&version) {
                let shown = path_c
                    .strip_prefix(&root_c)
                    .map(|p| p.to_string_lossy().replace('\\', "/"))
                    .unwrap_or_else(|_| path_c.display().to_string());
                let mut message = zotero_too_old_message(&version, &shown);
                let cleaned = clean_zotero_sync_health(&health);
                if !cleaned.is_empty() {
                    message.push_str("\n\n");
                    message.push_str(&cleaned);
                }
                return Ok(message);
            }
        }
        // Zotero 勾选「导入到新分类」时按导入文件名（不含扩展名）给新分类起名（见 Zotero fileInterface.js）：
        // 仓库内保留 papers/zotero-library.ris，转交 Zotero 时复制成 <课题名>.ris，避免建出叫 zotero-library 的分类
        let (staged_path, collection_name) = stage_zotero_import_named(&path_c, &root_c, &ext)?;
        hand_file_to_zotero(&staged_path)?;
        let mut lines = vec![format!(
            "已交给 Zotero：弹窗勾「导入到新分类」即新建「{collection_name}」分类。{}",
            if mode == crate::library_attach::AttachMode::Items {
                "全文可点「打开 papers」拖入条目。"
            } else {
                ""
            }
        )];
        let cleaned = clean_zotero_sync_health(&health);
        if !cleaned.is_empty() {
            lines.push(cleaned);
        }
        if let Some(warn) = macos_mas_word_zotero_scpt_warning() {
            lines.push(warn);
        }
        Ok(lines.join("\n"))
    })
    .await
    .map_err(|e| format!("{e}"))?
}

/// 判别编译态 `Zotero.scpt` 是否仍用 `path to current application`（AppleEvent 4CC `'cura'`）：
/// 在 macOS 26+（Darwin >= 25）+ Mac App Store 沙盒版 Word 下，UserScriptService 会把 `current application`
/// 解析成 `/usr/bin/osascript`，导致 Word 点 Zotero Refresh 误报「Open in Rosetta」。只读字节判别，不调外部进程。
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn zotero_scpt_has_current_app_bug(bytes: &[u8]) -> bool {
    if !bytes.starts_with(b"Fasd") {
        return false;
    }
    let has_cura = bytes.windows(4).any(|w| w == b"cura");
    if !has_cura {
        return false;
    }
    let word_utf16be: Vec<u8> = "com.microsoft.Word"
        .encode_utf16()
        .flat_map(|u| u.to_be_bytes())
        .collect();
    !bytes
        .windows(word_utf16be.len())
        .any(|w| w == word_utf16be.as_slice())
}

#[cfg(target_os = "macos")]
fn macos_mas_word_zotero_scpt_warning() -> Option<String> {
    if !Path::new("/Applications/Microsoft Word.app/Contents/_MASReceipt/receipt").exists() {
        return None;
    }
    let out = crate::process::background_command("/usr/sbin/sysctl")
        .args(["-n", "kern.osrelease"])
        .output()
        .ok()?;
    let major: u32 = String::from_utf8_lossy(&out.stdout)
        .trim()
        .split('.')
        .next()?
        .parse()
        .ok()?;
    if major < 25 {
        return None;
    }
    let scpt = crate::dirs::home_dir()?
        .join("Library/Application Scripts/com.microsoft.Word/Zotero.scpt");
    let bytes = fs::read(&scpt).ok()?;
    if !zotero_scpt_has_current_app_bug(&bytes) {
        return None;
    }
    Some(
        "提示：检测到本机为 macOS 26+ 且安装了 Mac App Store 沙盒版 Word，Zotero 自带的 Word 插件脚本（Zotero.scpt）点 Refresh 会误报「Open in Rosetta」。若遇到该报错，可在终端执行一行命令修好：osadecompile ~/Library/Application\\ Scripts/com.microsoft.Word/Zotero.scpt | sed 's/path to current application/path to application id \"com.microsoft.Word\"/' | osacompile -o ~/Library/Application\\ Scripts/com.microsoft.Word/Zotero.scpt -（或改用微软官网安装包版 Office）。"
            .to_string(),
    )
}

#[cfg(not(target_os = "macos"))]
fn macos_mas_word_zotero_scpt_warning() -> Option<String> {
    None
}

/// 按课题文件夹名在临时目录放一份 `<课题名>.ris` 给 Zotero 打开，使「导入到新分类」直接建成课题名分类。
fn stage_zotero_import_named(
    source: &Path,
    project_root: &Path,
    ext: &str,
) -> Result<(PathBuf, String), String> {
    let raw_name = project_root
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("文献导入");
    let collection_name =
        crate::paths::sanitize_fs_name(raw_name).unwrap_or_else(|_| "文献导入".to_string());
    let base = std::env::temp_dir().join("ccode-zotero-import");
    let cutoff = std::time::SystemTime::now()
        .checked_sub(Duration::from_secs(24 * 3600))
        .unwrap_or(std::time::UNIX_EPOCH);
    if let Ok(entries) = fs::read_dir(&base) {
        for entry in entries.flatten() {
            let stale = entry
                .metadata()
                .and_then(|m| m.modified())
                .map(|t| t < cutoff)
                .unwrap_or(false);
            if stale {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
    }
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in crate::paths::path_key(&project_root.to_string_lossy()).as_bytes() {
        hash ^= u64::from(*b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    let slot = base.join(format!("{:012x}", hash & 0xffff_ffff_ffff));
    fs::create_dir_all(&slot).map_err(|e| format!("无法准备导入副本: {e}"))?;
    let clean_ext = if ext.is_empty() { "ris" } else { ext };
    let staged = slot.join(format!("{collection_name}.{clean_ext}"));
    fs::copy(source, &staged).map_err(|e| format!("无法写入导入副本: {e}"))?;
    Ok((staged, collection_name))
}

/// 精简界面上的同步提示：库干净时不报无异议体检行，只保留条数、附件与真实异常。
fn clean_zotero_sync_health(raw: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed == "库体检：库里没有旧版导出的脏记录。" {
            continue;
        }
        let compact = trimmed.replace(
            "条库里已有同一 DOI，导入后在 Zotero「重复条目」里挑着合并）",
            "条库内已有同 DOI，可在「重复条目」合并）",
        ).replace("（其中 ", "（");
        if !out.contains(&compact) {
            out.push(compact);
        }
    }
    out.join("\n")
}

#[tauri::command]
pub async fn zotero_inspect(data_dir: Option<String>) -> Result<ZoteroLibraryDto, String> {
    tauri::async_runtime::spawn_blocking(move || inspect_library(data_dir.as_deref()))
        .await
        .map_err(|e| format!("读取 Zotero 库失败: {e}"))?
}

/// 导入选定分类到项目：生成 references.bib，并把已下载的 PDF 按**绝对路径**登记为项目资源。
///
/// PDF 只登记不复制（机制一「资料只记位置不复制」）：Zotero 的 storage 才是权威副本，
/// 复制一份进项目只会产生两份会各自漂移的文件。TASK.md 的「项目资源」段给绝对路径，
/// agent 直读即可。
#[tauri::command]
pub async fn zotero_import(
    project_root: String,
    data_dir: Option<String>,
    collection_id: Option<i64>,
    linked_attachment_base: Option<String>,
) -> Result<ZoteroImportDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = crate::projects::ensure_task_project_root(Path::new(
            &crate::sessions::expand_tilde(&project_root),
        ))?;
        let linked = linked_attachment_base
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(Path::new);
        if linked.is_some_and(|p| !p.is_dir()) {
            return Err("链接附件基目录不存在".into());
        }
        let items = read_items_with_base(data_dir.as_deref(), collection_id, linked)?;
        if items.is_empty() {
            return Err("这个分类下没有可导入的条目".into());
        }
        import_items_at(&root, &items)
    })
    .await
    .map_err(|e| format!("导入 Zotero 失败: {e}"))?
}

fn import_items_at(root: &Path, items: &[ZoteroItemDto]) -> Result<ZoteroImportDto, String> {
    let _guard = crate::projects::project_config_lock(root)?;
    let read = crate::projects::read_config_at(root);
    // validate_step 的「步骤…」是输入/交付提示，导入本来就是为补齐输入；解析错误才拒写。
    let parse_warnings: Vec<_> = read
        .warnings
        .iter()
        .filter(|w| !w.starts_with("步骤「"))
        .collect();
    if !parse_warnings.is_empty() {
        return Err(format!(
            "项目配置需先修复：{}",
            parse_warnings
                .into_iter()
                .cloned()
                .collect::<Vec<_>>()
                .join("；")
        ));
    }
    let mut cfg = read.config;
    let batch = uuid::Uuid::new_v4().to_string();
    let bib_rel = if root.join("references.bib").exists() {
        format!("papers/imports/zotero-{batch}.bib")
    } else {
        "references.bib".to_string()
    };
    let manifest_rel = format!("papers/imports/zotero-{batch}.json");
    for relative in [&bib_rel, &manifest_rel] {
        let mut path = root.to_path_buf();
        for part in Path::new(relative).components() {
            path.push(part);
            if fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_symlink()) {
                return Err("导入路径经过符号链接，未写入".into());
            }
        }
    }
    crate::profiles::atomic_write(&root.join(&bib_rel), &render_bibtex(items))?;
    let rows: Vec<_> = items
        .iter()
        .map(|item| {
            serde_json::json!({
                "id": format!("{}:{}", item.library_id, item.key), "title": item.title,
                "bibKey": bib_key(item), "doi": item.doi, "pdfPath": item.pdf_path,
                "status": if bib_rel == "references.bib" { "imported" } else { "pending-merge" }
            })
        })
        .collect();
    crate::profiles::atomic_write(
        &root.join(&manifest_rel),
        &serde_json::to_string_pretty(&rows).map_err(|e| e.to_string())?,
    )?;
    let mut known: std::collections::HashSet<String> = cfg
        .resources
        .iter()
        .map(|r| r.path.replace('\\', "/"))
        .collect();
    let mut pdf_count = 0;
    for item in items {
        if let Some(path) = item
            .pdf_path
            .as_ref()
            .filter(|p| known.insert(p.replace('\\', "/")))
        {
            cfg.resources.push(crate::projects::ResourceDto {
                name: strip_title_prefix(&item.title).to_string(),
                path: path.clone(),
                kind: "paper".into(),
                readonly: true,
                note: format!("Zotero {}:{}", item.library_id, item.key),
            });
            pdf_count += 1;
        }
    }
    if known.insert(bib_rel.clone()) {
        cfg.resources.push(crate::projects::ResourceDto {
            name: "Zotero 题录（保留已有引用键，先对账再合并）".into(),
            path: bib_rel.clone(),
            kind: "reference".into(),
            readonly: true,
            note: format!("条目/PDF 映射：{manifest_rel}；重复导入不自动改主引用库"),
        });
    }
    cfg.lit_source = "zotero".into();
    crate::projects::write_config_at(root, &cfg)?;
    Ok(ZoteroImportDto {
        bib_rel,
        item_count: items.len(),
        pdf_count,
        missing_pdf: items.iter().filter(|i| i.pdf_path.is_none()).count(),
        config: cfg,
        manifest_rel,
    })
}
