//! Zotero 导入批次台账与幂等落盘（T07）。
//!
//! 台账位于项目根 `.ccode/local/zotero-imports.json`（天然处于 `git_exemptions` 豁免目录下，不污染 Git，
//! 也不混入 `papers/imports/zotero-*.json` 条目数组映射清单）。
//! 同一 Zotero 库、同一分类（或整库）且同一组条目 `libraryId:key` 已导入过时，
//! 不再生成新的 UUID 批次 `.bib`/`.json` 文件，也不重复登记 `project.toml` 资源，直接返回已有批次并置 `already_imported = true`。

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::Path;

use super::{bib_key, render_bibtex, strip_title_prefix, ZoteroImportDto, ZoteroItemDto};

const ZOTERO_IMPORT_LEDGER_REL: &str = ".ccode/local/zotero-imports.json";

#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct ImportScope<'a> {
    pub db_path: Option<&'a Path>,
    pub collection_id: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct ZoteroImportBatchRecord {
    library_key: String,
    collection_id: Option<i64>,
    item_keys: Vec<String>,
    #[serde(default)]
    pdf_fingerprint: Vec<String>,
    bib_rel: String,
    manifest_rel: String,
    item_count: usize,
    pdf_count: usize,
    missing_pdf: usize,
    #[serde(default)]
    missing_titles: Vec<String>,
}

fn ensure_no_symlink_along(root: &Path, relative: &str) -> Result<(), String> {
    let mut path = root.to_path_buf();
    for part in Path::new(relative).components() {
        path.push(part);
        if fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err("导入路径经过符号链接，未写入".into());
        }
    }
    Ok(())
}

fn read_ledger(root: &Path) -> Vec<ZoteroImportBatchRecord> {
    let path = root.join(ZOTERO_IMPORT_LEDGER_REL);
    let Ok(bytes) = fs::read(&path) else {
        return Vec::new();
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn write_ledger(root: &Path, records: &[ZoteroImportBatchRecord]) -> Result<(), String> {
    ensure_no_symlink_along(root, ZOTERO_IMPORT_LEDGER_REL)?;
    let path = root.join(ZOTERO_IMPORT_LEDGER_REL);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建导入台账目录失败: {e}"))?;
    }
    let body = serde_json::to_string_pretty(records).map_err(|e| e.to_string())?;
    crate::profiles::atomic_write(&path, &body)
}

fn normalized_item_keys(items: &[ZoteroItemDto]) -> Vec<String> {
    let mut keys: Vec<String> = items
        .iter()
        .map(|item| format!("{}:{}", item.library_id, item.key))
        .collect();
    keys.sort();
    keys.dedup();
    keys
}

fn normalized_pdf_fingerprint(items: &[ZoteroItemDto]) -> Vec<String> {
    let mut rows: Vec<String> = items
        .iter()
        .map(|item| {
            let pdf_key = item
                .pdf_path
                .as_deref()
                .map(crate::paths::path_key)
                .unwrap_or_default();
            format!("{}:{}=>{pdf_key}", item.library_id, item.key)
        })
        .collect();
    rows.sort();
    rows
}

fn collect_missing_titles(items: &[ZoteroItemDto]) -> Vec<String> {
    items
        .iter()
        .filter(|i| i.pdf_path.is_none())
        .map(|i| strip_title_prefix(&i.title).to_string())
        .collect()
}

fn build_manifest_json(items: &[ZoteroItemDto], bib_rel: &str) -> Result<String, String> {
    let status = if bib_rel == "references.bib" {
        "imported"
    } else {
        "pending-merge"
    };
    let rows: Vec<_> = items
        .iter()
        .map(|item| {
            serde_json::json!({
                "id": format!("{}:{}", item.library_id, item.key),
                "title": item.title,
                "bibKey": bib_key(item),
                "doi": item.doi,
                "pdfPath": item.pdf_path,
                "status": status,
            })
        })
        .collect();
    serde_json::to_string_pretty(&rows).map_err(|e| e.to_string())
}

pub(crate) fn import_items_with_scope_at(
    root: &Path,
    items: &[ZoteroItemDto],
    scope: ImportScope<'_>,
) -> Result<ZoteroImportDto, String> {
    if items.is_empty() {
        return Err("这个分类下没有可导入的条目".into());
    }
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
    let library_key = scope
        .db_path
        .map(|p| crate::paths::path_key(&p.to_string_lossy()))
        .unwrap_or_default();
    let item_keys = normalized_item_keys(items);
    let pdf_fingerprint = normalized_pdf_fingerprint(items);
    let pdf_count = items.iter().filter(|i| i.pdf_path.is_some()).count();
    let missing_titles = collect_missing_titles(items);
    let missing_pdf = missing_titles.len();

    let mut records = read_ledger(root);
    if let Some(existing_idx) = records.iter().position(|rec| {
        rec.library_key == library_key
            && rec.collection_id == scope.collection_id
            && rec.item_keys == item_keys
            && root.join(&rec.bib_rel).is_file()
            && root.join(&rec.manifest_rel).is_file()
    }) {
        // 同一批条目再次导入：若没有新解析出的全文附件（例如只是重复点击导入），零写盘直接幂等返回；
        // 若用户随后补设了链接附件基目录使匹配的全文数增加，则复用原批次文件就地补齐 PDF 资源与清单，不另建第二份 bib 批次。
        let rec = &records[existing_idx];
        if rec.pdf_fingerprint == pdf_fingerprint || pdf_count <= rec.pdf_count {
            return Ok(ZoteroImportDto {
                bib_rel: rec.bib_rel.clone(),
                item_count: rec.item_count,
                pdf_count: rec.pdf_count,
                missing_pdf: rec.missing_pdf,
                config: cfg,
                manifest_rel: rec.manifest_rel.clone(),
                already_imported: true,
                missing_titles: rec.missing_titles.clone(),
            });
        }

        let bib_rel = rec.bib_rel.clone();
        let manifest_rel = rec.manifest_rel.clone();
        ensure_no_symlink_along(root, &manifest_rel)?;
        crate::profiles::atomic_write(
            &root.join(&manifest_rel),
            &build_manifest_json(items, &bib_rel)?,
        )?;
        let mut known: HashSet<String> = cfg
            .resources
            .iter()
            .map(|r| crate::paths::path_key(&r.path))
            .collect();
        for item in items {
            if let Some(path) = item
                .pdf_path
                .as_ref()
                .filter(|p| known.insert(crate::paths::path_key(p)))
            {
                cfg.resources.push(crate::projects::ResourceDto {
                    name: strip_title_prefix(&item.title).to_string(),
                    path: path.clone(),
                    kind: "paper".into(),
                    readonly: true,
                    note: format!("Zotero {}:{}", item.library_id, item.key),
                });
            }
        }
        cfg.lit_source = "zotero".into();
        crate::projects::write_config_at(root, &cfg)?;
        records[existing_idx] = ZoteroImportBatchRecord {
            library_key,
            collection_id: scope.collection_id,
            item_keys,
            pdf_fingerprint,
            bib_rel: bib_rel.clone(),
            manifest_rel: manifest_rel.clone(),
            item_count: items.len(),
            pdf_count,
            missing_pdf,
            missing_titles: missing_titles.clone(),
        };
        write_ledger(root, &records)?;
        return Ok(ZoteroImportDto {
            bib_rel,
            item_count: items.len(),
            pdf_count,
            missing_pdf,
            config: cfg,
            manifest_rel,
            already_imported: false,
            missing_titles,
        });
    }

    let batch = uuid::Uuid::new_v4().to_string();
    let bib_rel = if root.join("references.bib").exists() {
        format!("papers/imports/zotero-{batch}.bib")
    } else {
        "references.bib".to_string()
    };
    let manifest_rel = format!("papers/imports/zotero-{batch}.json");
    for relative in [&bib_rel, &manifest_rel] {
        ensure_no_symlink_along(root, relative)?;
    }
    crate::profiles::atomic_write(&root.join(&bib_rel), &render_bibtex(items))?;
    crate::profiles::atomic_write(
        &root.join(&manifest_rel),
        &build_manifest_json(items, &bib_rel)?,
    )?;

    let mut known: HashSet<String> = cfg
        .resources
        .iter()
        .map(|r| crate::paths::path_key(&r.path))
        .collect();
    for item in items {
        if let Some(path) = item
            .pdf_path
            .as_ref()
            .filter(|p| known.insert(crate::paths::path_key(p)))
        {
            cfg.resources.push(crate::projects::ResourceDto {
                name: strip_title_prefix(&item.title).to_string(),
                path: path.clone(),
                kind: "paper".into(),
                readonly: true,
                note: format!("Zotero {}:{}", item.library_id, item.key),
            });
        }
    }
    if known.insert(crate::paths::path_key(&bib_rel)) {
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

    records.push(ZoteroImportBatchRecord {
        library_key,
        collection_id: scope.collection_id,
        item_keys,
        pdf_fingerprint,
        bib_rel: bib_rel.clone(),
        manifest_rel: manifest_rel.clone(),
        item_count: items.len(),
        pdf_count,
        missing_pdf,
        missing_titles: missing_titles.clone(),
    });
    write_ledger(root, &records)?;

    Ok(ZoteroImportDto {
        bib_rel,
        item_count: items.len(),
        pdf_count,
        missing_pdf,
        config: cfg,
        manifest_rel,
        already_imported: false,
        missing_titles,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use sha2::{Digest, Sha256};
    use std::path::PathBuf;

    const SAMPLE_PDF_BYTES: &[u8] =
        b"%PDF-1.6\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\nstartxref\n9\n%%EOF\n";

    struct TempZoteroFixture {
        base_dir: PathBuf,
        zotero_dir: PathBuf,
        linked_dir: PathBuf,
        project_dir: PathBuf,
    }

    impl TempZoteroFixture {
        fn new() -> Self {
            let base_dir =
                std::env::temp_dir().join(format!("mesa-t07-zotero-{}", uuid::Uuid::new_v4()));
            let zotero_dir = base_dir.join("custom-zotero-data");
            let storage_dir = zotero_dir.join("storage");
            let linked_dir = base_dir.join("linked-attachments");
            let project_dir = base_dir.join("review-project");
            fs::create_dir_all(&storage_dir).unwrap();
            fs::create_dir_all(linked_dir.join("her")).unwrap();
            fs::create_dir_all(project_dir.join(".ccode")).unwrap();
            fs::write(
                project_dir.join(".ccode/project.toml"),
                "work_mode = \"research\"\nsettings = [\"保留原始实验条件\"]\n",
            )
            .unwrap();

            // storage 附件（完整 PDF）
            fs::create_dir_all(storage_dir.join("ATTSTOR1")).unwrap();
            fs::write(storage_dir.join("ATTSTOR1/stored-main.pdf"), SAMPLE_PDF_BYTES).unwrap();

            // 链接附件基目录下的存在文件（另一条附件指向 missing.pdf 不创建，覆盖存在 / 缺失两种情况）
            fs::write(linked_dir.join("her/linked-found.pdf"), SAMPLE_PDF_BYTES).unwrap();

            let db_path = zotero_dir.join("zotero.sqlite");
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE itemTypes(itemTypeID INTEGER PRIMARY KEY, typeName TEXT);
                 INSERT INTO itemTypes VALUES (1, 'journalArticle'), (2, 'attachment'), (3, 'note');
                 CREATE TABLE items(itemID INTEGER PRIMARY KEY, itemTypeID INTEGER, key TEXT, dateAdded TEXT, libraryID INTEGER);
                 CREATE TABLE deletedItems(itemID INTEGER PRIMARY KEY);
                 CREATE TABLE fields(fieldID INTEGER PRIMARY KEY, fieldName TEXT);
                 INSERT INTO fields VALUES (1, 'title'), (2, 'date'), (3, 'DOI'), (4, 'publicationTitle'), (5, 'url');
                 CREATE TABLE itemDataValues(valueID INTEGER PRIMARY KEY, value TEXT);
                 CREATE TABLE itemData(itemID INTEGER, fieldID INTEGER, valueID INTEGER);
                 CREATE TABLE creators(creatorID INTEGER PRIMARY KEY, lastName TEXT, firstName TEXT);
                 CREATE TABLE itemCreators(itemID INTEGER, creatorID INTEGER, orderIndex INTEGER);
                 CREATE TABLE collections(collectionID INTEGER PRIMARY KEY, collectionName TEXT);
                 CREATE TABLE collectionItems(collectionID INTEGER, itemID INTEGER);
                 CREATE TABLE itemAttachments(itemID INTEGER, parentItemID INTEGER, contentType TEXT, path TEXT);

                 -- 分类 10（3 条文献：1 条 storage PDF、1 条链接附件存在、1 条链接附件缺失）；分类 20（0 条空分类）
                 INSERT INTO collections VALUES (10, 'HER 稳定性'), (20, '空分类');

                 -- 条目 101：带 storage PDF
                 INSERT INTO items VALUES (101, 1, 'ITEM0001', '2026-01-01', 1);
                 INSERT INTO itemDataValues VALUES (1011, '【1】Nickel-Iron Layered Double Hydroxide Stability'), (1012, '2025-06-01'), (1013, '10.1000/nife.2025'), (1014, 'Nature Catalysis');
                 INSERT INTO itemData VALUES (101, 1, 1011), (101, 2, 1012), (101, 3, 1013), (101, 4, 1014);
                 INSERT INTO creators VALUES (1, 'Zhang', 'San');
                 INSERT INTO itemCreators VALUES (101, 1, 0);
                 INSERT INTO items VALUES (201, 2, 'ATTSTOR1', '2026-01-01', 1);
                 INSERT INTO itemAttachments VALUES (201, 101, 'application/pdf', 'storage:stored-main.pdf');

                 -- 条目 102：带相对链接附件（基目录下文件存在）
                 INSERT INTO items VALUES (102, 1, 'ITEM0002', '2026-01-02', 1);
                 INSERT INTO itemDataValues VALUES (1021, 'Cobalt Boride Industrial Current Density'), (1022, '2024');
                 INSERT INTO itemData VALUES (102, 1, 1021), (102, 2, 1022);
                 INSERT INTO items VALUES (202, 2, 'ATTLINK1', '2026-01-02', 1);
                 INSERT INTO itemAttachments VALUES (202, 102, 'application/pdf', 'attachments:her/linked-found.pdf');

                 -- 条目 103：带相对链接附件（基目录下文件缺失）
                 INSERT INTO items VALUES (103, 1, 'ITEM0003', '2026-01-03', 1);
                 INSERT INTO itemDataValues VALUES (1031, 'Missing Attachment Molybdenum Sulfide'), (1032, '2023');
                 INSERT INTO itemData VALUES (103, 1, 1031), (103, 2, 1032);
                 INSERT INTO items VALUES (203, 2, 'ATTLINK2', '2026-01-03', 1);
                 INSERT INTO itemAttachments VALUES (203, 103, 'application/pdf', 'attachments:her/not-downloaded.pdf');

                 -- 条目 104：未分类条目（整库共 4 条，分类 10 共 3 条）
                 INSERT INTO items VALUES (104, 1, 'ITEM0004', '2026-01-04', 1);
                 INSERT INTO itemDataValues VALUES (1041, 'Uncategorized Alkaline Electrolyzer Note'), (1042, '2022');
                 INSERT INTO itemData VALUES (104, 1, 1041), (104, 2, 1042);

                 INSERT INTO collectionItems VALUES (10, 101), (10, 102), (10, 103);",
            )
            .unwrap();
            drop(conn);

            Self {
                base_dir,
                zotero_dir,
                linked_dir,
                project_dir,
            }
        }
    }

    impl Drop for TempZoteroFixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.base_dir);
        }
    }

    fn sha256_tree(path: &Path) -> String {
        let mut hasher = Sha256::new();
        if path.is_file() {
            hasher.update(fs::read(path).unwrap());
            return format!("{:x}", hasher.finalize());
        }
        let mut files = Vec::new();
        fn collect(dir: &Path, root: &Path, acc: &mut Vec<PathBuf>) {
            if !dir.exists() {
                return;
            }
            let mut entries: Vec<_> = fs::read_dir(dir).unwrap().flatten().collect();
            entries.sort_by_key(|e| e.file_name());
            for entry in entries {
                let p = entry.path();
                if p.is_dir() {
                    collect(&p, root, acc);
                } else if p.is_file() {
                    acc.push(p);
                }
            }
        }
        collect(path, path, &mut files);
        for file in files {
            let rel = file
                .strip_prefix(path)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/");
            hasher.update(rel.as_bytes());
            hasher.update([0]);
            hasher.update(fs::read(&file).unwrap());
            hasher.update([0xff]);
        }
        format!("{:x}", hasher.finalize())
    }

    #[test]
    fn import_preserves_source_db_and_storage_hashes_and_handles_linked_attachments() {
        let fx = TempZoteroFixture::new();
        let db_path = fx.zotero_dir.join("zotero.sqlite");
        let storage_dir = fx.zotero_dir.join("storage");
        let zotero_dir_str = fx.zotero_dir.to_string_lossy().into_owned();

        let db_hash_before = sha256_tree(&db_path);
        let storage_hash_before = sha256_tree(&storage_dir);
        let zotero_tree_before = sha256_tree(&fx.zotero_dir);

        let inspected = super::super::inspect_library(Some(&zotero_dir_str)).unwrap();
        assert_eq!(inspected.total, 4);
        assert_eq!(inspected.collections.len(), 2);
        let her_col = inspected
            .collections
            .iter()
            .find(|c| c.id == 10)
            .expect("HER 稳定性分类");
        assert_eq!(her_col.count, 3);

        // 带链接附件基目录读取并导入分类 10：storage PDF + 存在的链接附件命中（2 篇），缺失的链接附件记入 missing_titles（1 篇）
        let items = super::super::read_items_with_base(
            Some(&zotero_dir_str),
            Some(10),
            Some(&fx.linked_dir),
        )
        .unwrap();
        assert_eq!(items.len(), 3);
        let out = import_items_with_scope_at(
            &fx.project_dir,
            &items,
            ImportScope {
                db_path: Some(&db_path),
                collection_id: Some(10),
            },
        )
        .unwrap();
        assert!(!out.already_imported);
        assert_eq!(out.bib_rel, "references.bib");
        assert_eq!(out.item_count, 3);
        assert_eq!(out.pdf_count, 2);
        assert_eq!(out.missing_pdf, 1);
        assert_eq!(
            out.missing_titles,
            vec!["Missing Attachment Molybdenum Sulfide".to_string()]
        );

        // A14：原库 zotero.sqlite、storage 目录与整个 Zotero 数据目录哈希必须一字节不变（无残留副本/WAL 写入）
        assert_eq!(sha256_tree(&db_path), db_hash_before, "zotero.sqlite 哈希不得改变");
        assert_eq!(sha256_tree(&storage_dir), storage_hash_before, "storage/ 哈希不得改变");
        assert_eq!(
            sha256_tree(&fx.zotero_dir),
            zotero_tree_before,
            "Zotero 数据目录不得新增任何文件"
        );
    }

    #[test]
    fn duplicate_import_of_same_batch_is_idempotent_and_creates_single_batch() {
        let fx = TempZoteroFixture::new();
        let db_path = fx.zotero_dir.join("zotero.sqlite");
        let zotero_dir_str = fx.zotero_dir.to_string_lossy().into_owned();

        let items = super::super::read_items_with_base(
            Some(&zotero_dir_str),
            Some(10),
            Some(&fx.linked_dir),
        )
        .unwrap();
        let scope = ImportScope {
            db_path: Some(&db_path),
            collection_id: Some(10),
        };
        let first = import_items_with_scope_at(&fx.project_dir, &items, scope).unwrap();
        assert!(!first.already_imported);

        let imports_dir = fx.project_dir.join("papers/imports");
        let count_after_first = fs::read_dir(&imports_dir).unwrap().count();
        assert_eq!(count_after_first, 1, "首次导入写 references.bib + 1 份 manifest");
        let res_count_after_first = first.config.resources.len();

        let second = import_items_with_scope_at(&fx.project_dir, &items, scope).unwrap();
        assert!(second.already_imported, "同一库同分类同条目二次导入必须标记 already_imported");
        assert_eq!(second.bib_rel, first.bib_rel);
        assert_eq!(second.manifest_rel, first.manifest_rel);
        assert_eq!(second.item_count, first.item_count);
        assert_eq!(second.pdf_count, first.pdf_count);
        assert_eq!(second.missing_pdf, first.missing_pdf);
        assert_eq!(second.missing_titles, first.missing_titles);
        assert_eq!(
            fs::read_dir(&imports_dir).unwrap().count(),
            1,
            "幂等二次导入不得生成新的批次文件"
        );
        assert_eq!(
            crate::projects::read_config_at(&fx.project_dir)
                .config
                .resources
                .len(),
            res_count_after_first,
            "幂等二次导入不得重复登记资源"
        );
    }

    #[test]
    fn empty_import_errors_without_writing_any_files_or_resources() {
        let fx = TempZoteroFixture::new();
        let db_path = fx.zotero_dir.join("zotero.sqlite");
        let zotero_dir_str = fx.zotero_dir.to_string_lossy().into_owned();
        let toml_before = fs::read(fx.project_dir.join(".ccode/project.toml")).unwrap();

        // 分类 20 为空分类（0 条条目）
        let empty_items =
            super::super::read_items_with_base(Some(&zotero_dir_str), Some(20), None).unwrap();
        assert!(empty_items.is_empty());

        let err = import_items_with_scope_at(
            &fx.project_dir,
            &empty_items,
            ImportScope {
                db_path: Some(&db_path),
                collection_id: Some(20),
            },
        )
        .unwrap_err();
        assert!(err.contains("没有可导入的条目"), "{err}");
        assert!(!fx.project_dir.join("references.bib").exists());
        assert!(!fx.project_dir.join("papers/imports").exists());
        assert!(!fx.project_dir.join(ZOTERO_IMPORT_LEDGER_REL).exists());
        assert_eq!(
            fs::read(fx.project_dir.join(".ccode/project.toml")).unwrap(),
            toml_before,
            "0 条导入报错时不得改动 project.toml"
        );
    }

    #[test]
    fn linked_attachment_base_controls_found_versus_missing_pdf_resolution() {
        let fx = TempZoteroFixture::new();
        let db_path = fx.zotero_dir.join("zotero.sqlite");
        let zotero_dir_str = fx.zotero_dir.to_string_lossy().into_owned();

        // 1. 未传 linked_attachment_base 时：仅 storage PDF 命中（1 篇），两条链接附件均算缺失（2 篇）
        let without_base =
            super::super::read_items_with_base(Some(&zotero_dir_str), Some(10), None).unwrap();
        let scope = ImportScope {
            db_path: Some(&db_path),
            collection_id: Some(10),
        };
        let first = import_items_with_scope_at(&fx.project_dir, &without_base, scope).unwrap();
        assert_eq!(first.pdf_count, 1);
        assert_eq!(first.missing_pdf, 2);
        assert_eq!(first.missing_titles.len(), 2);

        // 2. 随后补传 linked_attachment_base 再次导入同一分类：找到存在的链接附件（升为 2 篇），仍不新建第二个批次文件
        let with_base = super::super::read_items_with_base(
            Some(&zotero_dir_str),
            Some(10),
            Some(&fx.linked_dir),
        )
        .unwrap();
        let upgraded = import_items_with_scope_at(&fx.project_dir, &with_base, scope).unwrap();
        assert!(!upgraded.already_imported);
        assert_eq!(upgraded.bib_rel, first.bib_rel);
        assert_eq!(upgraded.manifest_rel, first.manifest_rel);
        assert_eq!(upgraded.pdf_count, 2);
        assert_eq!(upgraded.missing_pdf, 1);
        assert_eq!(
            upgraded.missing_titles,
            vec!["Missing Attachment Molybdenum Sulfide".to_string()]
        );
        assert_eq!(
            fs::read_dir(fx.project_dir.join("papers/imports"))
                .unwrap()
                .count(),
            1,
            "补齐链接附件基目录后应就地升级原批次，不产生第二份批次文件"
        );
    }
}
