//! Office 文档预览补强（2026-10-26 用户「文件预览的问题全部修」）：
//! - docx：前端 mammoth 转 HTML 会丢公式、修订、批注、页眉页脚，这里数出来让界面如实说「看不到什么」；
//! - pptx：原先完全预览不了，这里抽每页的标题 / 正文 / 第一张图 / 备注做大纲；
//! - 装了 LibreOffice 时把 Word / 幻灯转成 PDF「看原样」（输出在 <config>/ccode/tmp/office-pdf/，读取白名单内）。
//! 读取一律走 pdf.rs 白名单；只读，不改原文件。

use base64::Engine;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};

const OFFICE_CAP: u64 = 100 * 1024 * 1024;
/// 大纲里内嵌的图：单张上限与总量上限（大纲是给人扫一眼的，不是幻灯播放器）
const SLIDE_IMAGE_CAP: u64 = 3 * 1024 * 1024;
const SLIDE_IMAGES_TOTAL: usize = 30 * 1024 * 1024;
const CONVERT_TIMEOUT_SECS: u64 = 180;

fn read_zip(path: &str, cwd_hint: Option<&str>) -> Result<zip::ZipArchive<Cursor<Vec<u8>>>, String> {
    let (bytes, _) = crate::pdf::read_whitelisted_sync(path, cwd_hint, OFFICE_CAP, |mb| {
        format!("文件超过 100 MB（{mb:.1} MB），不在 Mesa 里预览")
    })?;
    if !bytes.starts_with(b"PK") {
        return Err("文件内容不是 Office 文档（ZIP 容器）".into());
    }
    zip::ZipArchive::new(Cursor::new(bytes)).map_err(|e| format!("打不开这份文档: {e}"))
}

fn zip_text(zip: &mut zip::ZipArchive<Cursor<Vec<u8>>>, name: &str) -> Option<String> {
    let mut f = zip.by_name(name).ok()?;
    let mut s = String::new();
    f.read_to_string(&mut s).ok()?;
    Some(s)
}

fn zip_bytes(zip: &mut zip::ZipArchive<Cursor<Vec<u8>>>, name: &str, cap: u64) -> Option<Vec<u8>> {
    let mut f = zip.by_name(name).ok()?;
    if f.size() > cap {
        return None;
    }
    let mut v = Vec::new();
    f.read_to_end(&mut v).ok()?;
    Some(v)
}

/// 开标签计数：`<w:ins ` / `<w:ins>` 都算，`<w:insideH` 这类前缀相同的别的标签不算
fn count_tag(xml: &str, tag: &str) -> usize {
    let open = format!("<{tag}");
    let mut n = 0;
    let mut at = 0;
    while let Some(i) = xml[at..].find(&open) {
        let after = at + i + open.len();
        match xml.as_bytes().get(after) {
            Some(b' ') | Some(b'>') | Some(b'/') | Some(b'\n') | Some(b'\r') | Some(b'\t') => n += 1,
            _ => {}
        }
        at = after;
    }
    n
}

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DocxFeaturesDto {
    /// Word 公式（OMML）
    pub equations: usize,
    /// 修订：插入 / 删除
    pub insertions: usize,
    pub deletions: usize,
    pub comments: usize,
    /// 页眉页脚里有字
    pub headers_footers: bool,
    pub textboxes: usize,
    /// 文献管理器的引用域（EndNote / Zotero / Mendeley）
    pub citation_fields: usize,
}

pub(crate) fn docx_features_of(
    zip: &mut zip::ZipArchive<Cursor<Vec<u8>>>,
) -> DocxFeaturesDto {
    let doc = zip_text(zip, "word/document.xml").unwrap_or_default();
    let comments = zip_text(zip, "word/comments.xml")
        .map(|x| count_tag(&x, "w:comment"))
        .unwrap_or(0);
    let names: Vec<String> = zip.file_names().map(str::to_string).collect();
    let headers_footers = names
        .iter()
        .filter(|n| {
            (n.starts_with("word/header") || n.starts_with("word/footer")) && n.ends_with(".xml")
        })
        .any(|n| zip_text(zip, n).map(|x| x.contains("<w:t")).unwrap_or(false));
    // 一个 m:oMathPara 里包着 m:oMath，只数 m:oMath
    let equations = count_tag(&doc, "m:oMath");
    let citation_fields = ["ADDIN EN.CITE", "ADDIN ZOTERO_ITEM", "CSL_CITATION", "ADDIN Mendeley"]
        .iter()
        .map(|k| doc.matches(k).count())
        .sum::<usize>();
    DocxFeaturesDto {
        equations,
        insertions: count_tag(&doc, "w:ins"),
        deletions: count_tag(&doc, "w:del"),
        comments,
        headers_footers,
        textboxes: count_tag(&doc, "w:txbxContent"),
        citation_fields,
    }
}

#[tauri::command]
pub async fn docx_features(path: String, cwd_hint: Option<String>) -> Result<DocxFeaturesDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut zip = read_zip(&path, cwd_hint.as_deref())?;
        Ok(docx_features_of(&mut zip))
    })
    .await
    .map_err(|e| format!("读取文档失败: {e}"))?
}

// ---------- 幻灯大纲 ----------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlideDto {
    pub index: usize,
    /// 第一段（一般就是标题）
    pub title: String,
    /// 其余段落（每段一条）
    pub paragraphs: Vec<String>,
    pub notes: Vec<String>,
    /// 第一张图：data URL（超过单张 / 总量上限的不带）
    pub image: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlidesOutlineDto {
    pub slides: Vec<SlideDto>,
    /// 文档自带的首页缩略图（docProps/thumbnail.jpeg）
    pub thumbnail: Option<String>,
    /// schematic-forge 渲出的示意图：同目录同名 PNG 当预览（2026-11-05 科研做图二期）
    pub figure_preview: Option<FigurePreviewDto>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FigurePreviewDto {
    /// data URL
    pub image: String,
    /// PPTX 比预览图新：人在 PPT 里改过，预览还是生成时的样子
    pub stale: bool,
}

/// 示意图的预览图：`figures/<图名>/<图名>.pptx` 同目录有 `<图名>.png` 且有渲染记录 render.json 才算
/// （只认 schematic-forge 的产物，不拿随便一张同名图冒充预览）。返回 PNG 路径与「PPTX 比它新」。
fn figure_preview_for(pptx: &std::path::Path) -> Option<(std::path::PathBuf, bool)> {
    let dir = pptx.parent()?;
    let png = pptx.with_extension("png");
    if !dir.join("render.json").is_file() || !png.is_file() {
        return None;
    }
    let mtime = |p: &std::path::Path| std::fs::metadata(p).and_then(|m| m.modified()).ok();
    let stale = match (mtime(pptx), mtime(&png)) {
        (Some(a), Some(b)) => a.duration_since(b).is_ok_and(|d| d.as_secs() >= 2),
        _ => false,
    };
    Some((png, stale))
}

fn xml_unescape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        let tail = &rest[i..];
        let Some(end) = tail.find(';') else {
            out.push_str(tail);
            return out;
        };
        let ent = &tail[1..end];
        let ch = match ent {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ if ent.starts_with("#x") => u32::from_str_radix(&ent[2..], 16).ok().and_then(char::from_u32),
            _ if ent.starts_with('#') => ent[1..].parse::<u32>().ok().and_then(char::from_u32),
            _ => None,
        };
        match ch {
            Some(c) => out.push(c),
            None => out.push_str(&tail[..=end]),
        }
        rest = &tail[end + 1..];
    }
    out.push_str(rest);
    out
}

/// DrawingML 段落：每个 `<a:p>` 里的 `<a:t>` 拼成一段，空段丢掉
pub(crate) fn drawing_paragraphs(xml: &str) -> Vec<String> {
    let mut out = Vec::new();
    for para in xml.split("</a:p>") {
        let mut text = String::new();
        let mut at = 0;
        while let Some(i) = para[at..].find("<a:t") {
            let start = at + i;
            let Some(gt) = para[start..].find('>') else { break };
            let body_start = start + gt + 1;
            // <a:t/> 空元素
            if para.as_bytes().get(start + gt - 1) == Some(&b'/') {
                at = body_start;
                continue;
            }
            let Some(close) = para[body_start..].find("</a:t>") else { break };
            text.push_str(&xml_unescape(&para[body_start..body_start + close]));
            at = body_start + close + 6;
        }
        let t = text.trim();
        if !t.is_empty() {
            out.push(t.to_string());
        }
    }
    out
}

/// slide 的 rels：rId → 目标路径（相对 ppt/slides/）
fn rels_targets(xml: &str) -> Vec<(String, String, String)> {
    let mut out = Vec::new();
    for rel in xml.split("<Relationship ").skip(1) {
        let attr = |name: &str| -> Option<String> {
            let key = format!("{name}=\"");
            let i = rel.find(&key)? + key.len();
            let j = rel[i..].find('"')?;
            Some(rel[i..i + j].to_string())
        };
        if let (Some(id), Some(ty), Some(target)) = (attr("Id"), attr("Type"), attr("Target")) {
            out.push((id, ty, target));
        }
    }
    out
}

fn resolve_part(base_dir: &str, target: &str) -> String {
    if let Some(abs) = target.strip_prefix('/') {
        return abs.to_string();
    }
    let mut parts: Vec<&str> = base_dir.split('/').filter(|p| !p.is_empty()).collect();
    for seg in target.split('/') {
        match seg {
            ".." => {
                parts.pop();
            }
            "." | "" => {}
            s => parts.push(s),
        }
    }
    parts.join("/")
}

fn image_mime(name: &str) -> Option<&'static str> {
    let ext = name.rsplit('.').next()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "svg" => Some("image/svg+xml"),
        _ => None,
    }
}

fn data_url(mime: &str, bytes: &[u8]) -> String {
    format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )
}

pub(crate) fn slides_outline_of(zip: &mut zip::ZipArchive<Cursor<Vec<u8>>>) -> SlidesOutlineDto {
    // 幻灯顺序以 presentation.xml 的 sldIdLst 为准（文件名序号不一定是放映顺序）
    let mut order: Vec<String> = Vec::new();
    if let (Some(pres), Some(rels)) = (
        zip_text(zip, "ppt/presentation.xml"),
        zip_text(zip, "ppt/_rels/presentation.xml.rels"),
    ) {
        let targets = rels_targets(&rels);
        if let Some(lst) = pres.split("<p:sldIdLst>").nth(1).and_then(|s| s.split("</p:sldIdLst>").next()) {
            for item in lst.split("<p:sldId ").skip(1) {
                let Some(i) = item.find("r:id=\"") else { continue };
                let rid = &item[i + 6..];
                let Some(j) = rid.find('"') else { continue };
                if let Some((_, _, t)) = targets.iter().find(|(id, _, _)| id == &rid[..j]) {
                    order.push(resolve_part("ppt", t));
                }
            }
        }
    }
    if order.is_empty() {
        let mut names: Vec<(usize, String)> = zip
            .file_names()
            .filter_map(|n| {
                let num = n.strip_prefix("ppt/slides/slide")?.strip_suffix(".xml")?;
                Some((num.parse().ok()?, n.to_string()))
            })
            .collect();
        names.sort();
        order = names.into_iter().map(|(_, n)| n).collect();
    }
    let mut budget = SLIDE_IMAGES_TOTAL;
    let mut slides = Vec::new();
    for (i, part) in order.iter().enumerate() {
        let xml = zip_text(zip, part).unwrap_or_default();
        let mut paras = drawing_paragraphs(&xml);
        let title = if paras.is_empty() { String::new() } else { paras.remove(0) };
        let (dir, file) = part.rsplit_once('/').unwrap_or(("", part));
        let rels = zip_text(zip, &format!("{dir}/_rels/{file}.rels"))
            .map(|x| rels_targets(&x))
            .unwrap_or_default();
        let mut notes = Vec::new();
        if let Some((_, _, t)) = rels.iter().find(|(_, ty, _)| ty.ends_with("/notesSlide")) {
            if let Some(nx) = zip_text(zip, &resolve_part(dir, t)) {
                // 备注页第一段常是幻灯编号占位，按纯数字过滤
                notes = drawing_paragraphs(&nx)
                    .into_iter()
                    .filter(|p| !p.chars().all(|c| c.is_ascii_digit()))
                    .collect();
            }
        }
        let mut image = None;
        // 按正文里出现的先后取第一张图
        let first_rid = xml
            .split("r:embed=\"")
            .skip(1)
            .filter_map(|s| s.split('"').next())
            .find(|rid| rels.iter().any(|(id, ty, _)| id == rid && ty.ends_with("/image")));
        if let Some(rid) = first_rid {
            if let Some((_, _, t)) = rels.iter().find(|(id, _, _)| id == rid) {
                let name = resolve_part(dir, t);
                if let Some(mime) = image_mime(&name) {
                    if let Some(bytes) = zip_bytes(zip, &name, SLIDE_IMAGE_CAP) {
                        if bytes.len() <= budget {
                            budget -= bytes.len();
                            image = Some(data_url(mime, &bytes));
                        }
                    }
                }
            }
        }
        slides.push(SlideDto { index: i + 1, title, paragraphs: paras, notes, image });
    }
    let thumbnail = ["docProps/thumbnail.jpeg", "docProps/thumbnail.jpg", "docProps/thumbnail.png"]
        .iter()
        .find_map(|n| {
            let bytes = zip_bytes(zip, n, SLIDE_IMAGE_CAP)?;
            Some(data_url(image_mime(n)?, &bytes))
        });
    SlidesOutlineDto { slides, thumbnail, figure_preview: None }
}

#[tauri::command]
pub async fn slides_outline(path: String, cwd_hint: Option<String>) -> Result<SlidesOutlineDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut zip = read_zip(&path, cwd_hint.as_deref())?;
        let mut outline = slides_outline_of(&mut zip);
        if let Some((png, stale)) = figure_preview_for(std::path::Path::new(&path)) {
            // 预览图走同一个读取白名单；读不了就当没有，不影响大纲
            if let Ok((bytes, _)) = crate::pdf::read_whitelisted_sync(&png.to_string_lossy(), cwd_hint.as_deref(), 20 * 1024 * 1024, |mb| {
                format!("预览图超过 20 MB（{mb:.1} MB）")
            }) {
                outline.figure_preview = Some(FigurePreviewDto {
                    image: format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)),
                    stale,
                });
            }
        }
        Ok(outline)
    })
    .await
    .map_err(|e| format!("读取幻灯失败: {e}"))?
}

// ---------- 转 PDF（LibreOffice） ----------

/// 本机的 LibreOffice（soffice）：PATH 上的、各平台默认安装位置
fn find_soffice() -> Option<PathBuf> {
    for name in ["soffice", "libreoffice"] {
        if let Some(p) = crate::agents::resolve_binary(name) {
            return Some(p);
        }
    }
    let mut cands: Vec<PathBuf> = vec![
        PathBuf::from("/Applications/LibreOffice.app/Contents/MacOS/soffice"),
        PathBuf::from("/usr/bin/soffice"),
        PathBuf::from("/usr/lib/libreoffice/program/soffice"),
        PathBuf::from("/opt/libreoffice/program/soffice"),
    ];
    if let Some(home) = crate::dirs::home_dir() {
        cands.push(home.join("Applications/LibreOffice.app/Contents/MacOS/soffice"));
    }
    for key in ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(pf) = std::env::var_os(key) {
            cands.push(PathBuf::from(pf).join("LibreOffice").join("program").join("soffice.exe"));
        }
    }
    cands.into_iter().find(|p| p.is_file())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeConverterDto {
    pub available: bool,
    pub path: Option<String>,
}

#[tauri::command]
pub async fn office_converter() -> Result<OfficeConverterDto, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let p = find_soffice();
        Ok(OfficeConverterDto {
            available: p.is_some(),
            path: p.map(|p| p.to_string_lossy().into_owned()),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn convert_dir_for(src: &Path) -> Result<PathBuf, String> {
    use sha2::{Digest, Sha256};
    let base = crate::dirs::config_dir()
        .ok_or("找不到配置目录")?
        .join("ccode")
        .join("tmp")
        .join("office-pdf");
    let key = format!("{:x}", Sha256::digest(src.to_string_lossy().as_bytes()));
    Ok(base.join(&key[..16]))
}

fn office_to_pdf_sync(path: &str, cwd_hint: Option<&str>) -> Result<String, String> {
    let src = crate::pdf::whitelisted_target(path, cwd_hint)?;
    let soffice = find_soffice().ok_or("没找到 LibreOffice：装上它（免费）就能在 Mesa 里看 Word / 幻灯的原样")?;
    let out_dir = convert_dir_for(&src)?;
    let stem = src
        .file_stem()
        .ok_or("文件没有名字")?
        .to_string_lossy()
        .into_owned();
    let pdf = out_dir.join(format!("{stem}.pdf"));
    // 已转过且比原文件新：直接用
    let src_mtime = fs::metadata(&src).and_then(|m| m.modified()).ok();
    if let (Ok(m), Some(src_m)) = (fs::metadata(&pdf).and_then(|m| m.modified()), src_mtime) {
        if m >= src_m {
            return Ok(pdf.to_string_lossy().into_owned());
        }
    }
    fs::create_dir_all(&out_dir).map_err(|e| format!("建临时目录失败: {e}"))?;
    let _ = fs::remove_file(&pdf);
    // 独立的用户配置目录：用户自己开着 LibreOffice 时不抢它的锁、不弹它的窗口
    let profile = out_dir.join("lo-profile");
    let profile_url = format!(
        "file:///{}",
        profile.to_string_lossy().replace('\\', "/").trim_start_matches('/')
    );
    let mut cmd = crate::process::background_command(&soffice);
    cmd.arg(format!("-env:UserInstallation={profile_url}"))
        .args(["--headless", "--norestore", "--nolockcheck", "--convert-to", "pdf", "--outdir"])
        .arg(&out_dir)
        .arg(&src);
    let out = crate::process::capture_command(
        &mut cmd,
        std::time::Duration::from_secs(CONVERT_TIMEOUT_SECS),
        1024 * 1024,
    )?;
    if out.timed_out {
        return Err("LibreOffice 转换超过 3 分钟没完成，已停止".into());
    }
    if !pdf.is_file() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(format!(
            "LibreOffice 没转出 PDF{}",
            if err.trim().is_empty() { String::new() } else { format!("：{}", err.trim()) }
        ));
    }
    Ok(pdf.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn office_to_pdf(path: String, cwd_hint: Option<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || office_to_pdf_sync(&path, cwd_hint.as_deref()))
        .await
        .map_err(|e| format!("转换失败: {e}"))?
}

// ---------- 成品文档视觉自检（PDF / Word / PPT 逐页渲染 PNG） ----------

const RENDER_PAGES_SCRIPT: &str =
    include_str!("../resources/skills/doc-visual-check/scripts/render_pages.py");
const DOC_VISUAL_MAX_AGE_SECS: u64 = 7 * 24 * 60 * 60;
const DOC_VISUAL_TIMEOUT_SECS: u64 = 120;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocVisualPageDto {
    pub page: u32,
    pub path: String,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub chars: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocVisualRenderDto {
    pub input_path: String,
    pub output_dir: String,
    pub renderer: String,
    pub total_pages: u32,
    pub rendered_pages: Vec<u32>,
    pub images: Vec<DocVisualPageDto>,
    pub truncated: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenderScriptOutput {
    ok: bool,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    output_dir: String,
    #[serde(default)]
    renderer: String,
    #[serde(default)]
    total_pages: u32,
    #[serde(default)]
    rendered_pages: Vec<u32>,
    #[serde(default)]
    images: Vec<DocVisualPageDto>,
    #[serde(default)]
    truncated: bool,
}

/// 成品文档视觉自检 PNG 缓存根目录（位于 `<config>/ccode/tmp/doc-visual`，已在 pdf.rs 读图白名单内）
pub(crate) fn doc_visual_base_dir() -> Option<PathBuf> {
    Some(
        crate::dirs::config_dir()?
            .join("ccode")
            .join("tmp")
            .join("doc-visual"),
    )
}

fn doc_visual_dir_for(src: &Path) -> Result<PathBuf, String> {
    use sha2::{Digest, Sha256};
    let base = doc_visual_base_dir().ok_or("找不到配置目录")?;
    let key = format!("{:x}", Sha256::digest(src.to_string_lossy().as_bytes()));
    Ok(base.join(&key[..16]))
}

fn prune_old_doc_visuals_in(base: &Path, max_age: std::time::Duration) {
    let Ok(rd) = fs::read_dir(base) else {
        return;
    };
    let now = std::time::SystemTime::now();
    for entry in rd.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let Ok(modified) = meta.modified() else {
            continue;
        };
        if now.duration_since(modified).is_ok_and(|age| age >= max_age) {
            let _ = fs::remove_dir_all(&path);
        }
    }
}

/// 应用启动时清理超过 7 天的文档视觉自检渲染缓存（最佳努力，不阻断启动）
pub(crate) fn prune_old_doc_visuals() {
    if let Some(base) = doc_visual_base_dir() {
        prune_old_doc_visuals_in(&base, std::time::Duration::from_secs(DOC_VISUAL_MAX_AGE_SECS));
    }
}

fn parse_render_script_output(
    stdout: &str,
    input_path: String,
) -> Result<DocVisualRenderDto, String> {
    let line = stdout
        .lines()
        .rev()
        .map(str::trim)
        .find(|l| l.starts_with('{') && l.ends_with('}'))
        .ok_or_else(|| "页面渲染脚本未返回有效结果".to_string())?;
    let parsed: RenderScriptOutput =
        serde_json::from_str(line).map_err(|e| format!("解析页面渲染结果失败: {e}"))?;
    if !parsed.ok {
        return Err(parsed
            .error
            .unwrap_or_else(|| "渲染文档页面失败".to_string()));
    }
    if parsed.images.is_empty() {
        return Err("文档未渲染出可用页面图片".into());
    }
    Ok(DocVisualRenderDto {
        input_path,
        output_dir: parsed.output_dir,
        renderer: parsed.renderer,
        total_pages: parsed.total_pages,
        rendered_pages: parsed.rendered_pages,
        images: parsed.images,
        truncated: parsed.truncated,
    })
}

fn ensure_render_script(base: &Path) -> Result<PathBuf, String> {
    fs::create_dir_all(base).map_err(|e| format!("创建视觉自检缓存目录失败: {e}"))?;
    let script_path = base.join("_render_pages.py");
    let need_write = match fs::read_to_string(&script_path) {
        Ok(existing) => existing != RENDER_PAGES_SCRIPT,
        Err(_) => true,
    };
    if need_write {
        fs::write(&script_path, RENDER_PAGES_SCRIPT)
            .map_err(|e| format!("写入视觉自检脚本失败: {e}"))?;
    }
    Ok(script_path)
}

fn render_doc_visual_pages_sync(
    path: &str,
    cwd_hint: Option<&str>,
    pages: Option<&str>,
    dpi: Option<u32>,
) -> Result<DocVisualRenderDto, String> {
    let src = crate::pdf::whitelisted_target(path, cwd_hint)?;
    let ext = src
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let pdf_path = match ext.as_str() {
        "pdf" => src.to_string_lossy().into_owned(),
        "docx" | "doc" | "pptx" | "ppt" | "odt" | "odp" | "rtf" => {
            office_to_pdf_sync(path, cwd_hint)?
        }
        _ => return Err("仅支持对 PDF、Word、PPT 文档做视觉自检".into()),
    };

    let base = doc_visual_base_dir().ok_or("找不到配置目录")?;
    let script_path = ensure_render_script(&base)?;
    let out_dir = doc_visual_dir_for(&src)?;
    let python = crate::dep_check::usable_python().ok_or(
        "未找到可用的 Python 环境，请到「设置 → 诊断 → 依赖体检」安装 Python 与 PyMuPDF 后重试",
    )?;
    let pages_arg = pages
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("1-8");
    let dpi_arg = dpi.unwrap_or(150).clamp(72, 300).to_string();

    let mut cmd = crate::process::background_command(&python);
    if let Some((k, v)) = crate::process::agent_python_io_env() {
        cmd.env(k, v);
    }
    cmd.env("PYTHONUTF8", "1")
        .arg(&script_path)
        .args(["--input", &pdf_path, "--pages", pages_arg, "--dpi", &dpi_arg, "--max-pages", "12", "--out"])
        .arg(&out_dir);

    let out = crate::process::capture_command(
        &mut cmd,
        std::time::Duration::from_secs(DOC_VISUAL_TIMEOUT_SECS),
        2 * 1024 * 1024,
    )?;
    if out.timed_out {
        return Err("文档页面渲染超时，已停止".into());
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    match parse_render_script_output(&stdout, src.to_string_lossy().into_owned()) {
        Ok(dto) => Ok(dto),
        Err(err) => {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            if stderr.is_empty() || !out.stdout.is_empty() {
                Err(err)
            } else {
                Err(format!("{err}：{stderr}"))
            }
        }
    }
}

#[tauri::command]
pub async fn render_doc_visual_pages(
    path: String,
    cwd_hint: Option<String>,
    pages: Option<String>,
    dpi: Option<u32>,
) -> Result<DocVisualRenderDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        render_doc_visual_pages_sync(&path, cwd_hint.as_deref(), pages.as_deref(), dpi)
    })
    .await
    .map_err(|e| format!("文档视觉渲染失败: {e}"))?
}

// ---------- 超大表格与实验数据只读探查（CSV / Excel / Parquet / JSONL / SQLite） ----------

const DATA_PEEK_SCRIPT: &str =
    include_str!("../resources/skills/data-peek/scripts/data_peek.py");
const DATA_PEEK_TIMEOUT_SECS: u64 = 30;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataPeekColumnDto {
    pub name: String,
    pub inferred_type: String,
    pub missing_count: usize,
    pub missing_pct: f64,
    pub unique_label: String,
    pub summary: String,
    #[serde(default)]
    pub samples: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataPeekSummaryDto {
    pub input_path: String,
    pub format: String,
    pub size_bytes: u64,
    pub encoding: String,
    pub sheets: Vec<String>,
    pub active_sheet: String,
    pub total_rows: usize,
    pub scanned_rows: usize,
    pub rows_truncated: bool,
    pub total_cols: usize,
    pub columns: Vec<DataPeekColumnDto>,
    pub sample_rows: Vec<Vec<String>>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DataPeekScriptOutput {
    ok: bool,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    format: String,
    #[serde(default)]
    size_bytes: u64,
    #[serde(default)]
    encoding: String,
    #[serde(default)]
    sheets: Vec<String>,
    #[serde(default)]
    active_sheet: String,
    #[serde(default)]
    total_rows: usize,
    #[serde(default)]
    scanned_rows: usize,
    #[serde(default)]
    rows_truncated: bool,
    #[serde(default)]
    total_cols: usize,
    #[serde(default)]
    columns: Vec<DataPeekColumnDto>,
    #[serde(default)]
    sample_rows: Vec<Vec<String>>,
    #[serde(default)]
    warnings: Vec<String>,
}

fn ensure_data_peek_script() -> Result<PathBuf, String> {
    let base = crate::dirs::config_dir()
        .ok_or("找不到配置目录")?
        .join("ccode")
        .join("tmp")
        .join("data-peek");
    fs::create_dir_all(&base).map_err(|e| format!("创建数据探查缓存目录失败: {e}"))?;
    let script_path = base.join("_data_peek.py");
    let need_write = match fs::read_to_string(&script_path) {
        Ok(existing) => existing != DATA_PEEK_SCRIPT,
        Err(_) => true,
    };
    if need_write {
        fs::write(&script_path, DATA_PEEK_SCRIPT)
            .map_err(|e| format!("写入数据探查脚本失败: {e}"))?;
    }
    Ok(script_path)
}

fn parse_data_peek_output(stdout: &str, input_path: String) -> Result<DataPeekSummaryDto, String> {
    let line = stdout
        .lines()
        .rev()
        .map(str::trim)
        .find(|l| l.starts_with('{') && l.ends_with('}'))
        .ok_or_else(|| "数据探查脚本未返回有效结果".to_string())?;
    let parsed: DataPeekScriptOutput =
        serde_json::from_str(line).map_err(|e| format!("解析数据探查结果失败: {e}"))?;
    if !parsed.ok {
        return Err(parsed
            .error
            .unwrap_or_else(|| "数据探查失败".to_string()));
    }
    Ok(DataPeekSummaryDto {
        input_path,
        format: parsed.format,
        size_bytes: parsed.size_bytes,
        encoding: parsed.encoding,
        sheets: parsed.sheets,
        active_sheet: parsed.active_sheet,
        total_rows: parsed.total_rows,
        scanned_rows: parsed.scanned_rows,
        rows_truncated: parsed.rows_truncated,
        total_cols: parsed.total_cols,
        columns: parsed.columns,
        sample_rows: parsed.sample_rows,
        warnings: parsed.warnings,
    })
}

fn peek_data_file_sync(
    path: &str,
    cwd_hint: Option<&str>,
    sheet: Option<&str>,
) -> Result<DataPeekSummaryDto, String> {
    let src = crate::pdf::whitelisted_target(path, cwd_hint)?;
    let script_path = ensure_data_peek_script()?;
    let python = crate::dep_check::usable_python().ok_or(
        "未找到可用的 Python 环境，请到「设置 → 诊断 → 依赖体检」安装 Python 后重试",
    )?;
    let mut cmd = crate::process::background_command(&python);
    if let Some((k, v)) = crate::process::agent_python_io_env() {
        cmd.env(k, v);
    }
    cmd.env("PYTHONUTF8", "1")
        .arg(&script_path)
        .args(["profile", "--input"])
        .arg(&src)
        .args(["--sample", "5", "--max-scan", "50000", "--max-cols", "40"]);
    if let Some(s) = sheet.map(str::trim).filter(|s| !s.is_empty()) {
        cmd.args(["--sheet", s]);
    }
    let out = crate::process::capture_command(
        &mut cmd,
        std::time::Duration::from_secs(DATA_PEEK_TIMEOUT_SECS),
        2 * 1024 * 1024,
    )?;
    if out.timed_out {
        return Err("数据探查超过 30 秒未完成，已停止".into());
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    match parse_data_peek_output(&stdout, src.to_string_lossy().into_owned()) {
        Ok(dto) => Ok(dto),
        Err(err) => {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            if stderr.is_empty() || !out.stdout.is_empty() {
                Err(err)
            } else {
                Err(format!("{err}：{stderr}"))
            }
        }
    }
}

#[tauri::command]
pub async fn peek_data_file(
    path: String,
    cwd_hint: Option<String>,
    sheet: Option<String>,
) -> Result<DataPeekSummaryDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        peek_data_file_sync(&path, cwd_hint.as_deref(), sheet.as_deref())
    })
    .await
    .map_err(|e| format!("数据探查失败: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn make_zip(files: &[(&str, &[u8])]) -> zip::ZipArchive<Cursor<Vec<u8>>> {
        let mut buf = Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut buf);
            let opts: zip::write::SimpleFileOptions = zip::write::SimpleFileOptions::default();
            for (name, data) in files {
                w.start_file(*name, opts).unwrap();
                w.write_all(data).unwrap();
            }
            w.finish().unwrap();
        }
        zip::ZipArchive::new(Cursor::new(buf.into_inner())).unwrap()
    }

    #[test]
    fn docx_features_count_what_mammoth_drops() {
        let doc = r#"<w:document><w:body>
            <m:oMathPara><m:oMath><m:r/></m:oMath></m:oMathPara><m:oMath/>
            <w:ins w:id="1"><w:r/></w:ins><w:del w:id="2"/><w:insideH/>
            <w:instrText> ADDIN EN.CITE &lt;EndNote&gt;</w:instrText>
            <w:txbxContent/></w:body></w:document>"#;
        let mut zip = make_zip(&[
            ("word/document.xml", doc.as_bytes()),
            ("word/comments.xml", b"<w:comments><w:comment w:id=\"0\"/><w:comment w:id=\"1\"/></w:comments>"),
            ("word/header1.xml", b"<w:hdr><w:p><w:r><w:t>Running head</w:t></w:r></w:p></w:hdr>"),
        ]);
        let f = docx_features_of(&mut zip);
        assert_eq!(
            f,
            DocxFeaturesDto {
                equations: 2,
                insertions: 1,
                deletions: 1,
                comments: 2,
                headers_footers: true,
                textboxes: 1,
                citation_fields: 1,
            }
        );
    }

    #[test]
    fn figure_preview_only_for_schematic_outputs_and_flags_newer_pptx() {
        let root = std::env::temp_dir().join(format!("ccode-figprev-{}", uuid::Uuid::new_v4()));
        let fig = root.join("rads");
        std::fs::create_dir_all(&fig).unwrap();
        let pptx = fig.join("rads.pptx");
        std::fs::write(&pptx, b"PK").unwrap();
        std::fs::write(fig.join("rads.png"), b"png").unwrap();
        // 没有渲染记录：不是 schematic-forge 的产物，不当预览
        assert!(figure_preview_for(&pptx).is_none());
        std::fs::write(fig.join("render.json"), b"{}").unwrap();
        let (png, stale) = figure_preview_for(&pptx).unwrap();
        assert!(png.ends_with("rads/rads.png") || png.ends_with("rads\\rads.png"));
        assert!(!stale);
        // 人在 PPT 里改过：PPTX 比预览图新
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(60);
        std::fs::File::options().write(true).open(&pptx).unwrap().set_modified(later).unwrap();
        assert!(figure_preview_for(&pptx).unwrap().1);
        std::fs::remove_file(fig.join("rads.png")).unwrap();
        assert!(figure_preview_for(&pptx).is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn slides_outline_follows_presentation_order_and_reads_notes_and_images() {
        let pres = r#"<p:presentation><p:sldIdLst><p:sldId id="257" r:id="rId3"/><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>"#;
        let pres_rels = r#"<Relationships><Relationship Id="rId2" Type="x/slide" Target="slides/slide1.xml"/><Relationship Id="rId3" Type="x/slide" Target="slides/slide2.xml"/></Relationships>"#;
        let s1 = r#"<p:sld><a:p><a:r><a:t>第一页标题</a:t></a:r></a:p><a:p><a:r><a:t>要点 A &amp; B</a:t></a:r></a:p></p:sld>"#;
        let s2 = r#"<p:sld><a:p><a:r><a:t>Results</a:t></a:r></a:p><p:pic><a:blip r:embed="rId5"/></p:pic></p:sld>"#;
        let s2_rels = r#"<Relationships><Relationship Id="rId5" Type="http://x/image" Target="../media/image1.png"/><Relationship Id="rId9" Type="http://x/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>"#;
        let notes = r#"<p:notes><a:p><a:r><a:t>2</a:t></a:r></a:p><a:p><a:r><a:t>讲到这里停一下</a:t></a:r></a:p></p:notes>"#;
        let mut zip = make_zip(&[
            ("ppt/presentation.xml", pres.as_bytes()),
            ("ppt/_rels/presentation.xml.rels", pres_rels.as_bytes()),
            ("ppt/slides/slide1.xml", s1.as_bytes()),
            ("ppt/slides/slide2.xml", s2.as_bytes()),
            ("ppt/slides/_rels/slide2.xml.rels", s2_rels.as_bytes()),
            ("ppt/notesSlides/notesSlide1.xml", notes.as_bytes()),
            ("ppt/media/image1.png", b"\x89PNG fake"),
        ]);
        let o = slides_outline_of(&mut zip);
        assert_eq!(o.slides.len(), 2);
        // 放映顺序：slide2 在前
        assert_eq!(o.slides[0].title, "Results");
        assert!(o.slides[0].image.as_deref().unwrap().starts_with("data:image/png;base64,"));
        assert_eq!(o.slides[0].notes, vec!["讲到这里停一下".to_string()]);
        assert_eq!(o.slides[1].title, "第一页标题");
        assert_eq!(o.slides[1].paragraphs, vec!["要点 A & B".to_string()]);
        assert!(o.thumbnail.is_none());
    }

    #[test]
    fn part_paths_and_entities() {
        assert_eq!(resolve_part("ppt/slides", "../media/a.png"), "ppt/media/a.png");
        assert_eq!(resolve_part("ppt", "slides/slide1.xml"), "ppt/slides/slide1.xml");
        assert_eq!(xml_unescape("a &lt;b&gt; &#20013;&#x6587; &bogus;"), "a <b> 中文 &bogus;");
    }

    #[test]
    fn parse_doc_visual_script_json_ok_and_error() {
        let ok_stdout = r#"{"ok":true,"outputDir":"/tmp/out","renderer":"pymupdf","totalPages":10,"renderedPages":[1,2],"images":[{"page":1,"path":"/tmp/out/page-01.png","width":1240,"height":1754,"chars":520},{"page":2,"path":"/tmp/out/page-02.png","width":1240,"height":1754,"chars":610}],"truncated":true}"#;
        let dto = parse_render_script_output(ok_stdout, "/proj/paper.pdf".into()).unwrap();
        assert_eq!(dto.input_path, "/proj/paper.pdf");
        assert_eq!(dto.total_pages, 10);
        assert_eq!(dto.images.len(), 2);
        assert!(dto.truncated);

        let err_stdout = r#"{"ok":false,"error":"当前 Python 环境未安装 PyMuPDF"}"#;
        let err = parse_render_script_output(err_stdout, "/proj/paper.pdf".into()).unwrap_err();
        assert!(err.contains("PyMuPDF"));
    }

    #[test]
    fn prune_old_doc_visuals_preserves_script_and_fresh_dirs() {
        let tmp = std::env::temp_dir().join(format!("mesa-doc-visual-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("fresh")).unwrap();
        fs::write(tmp.join("_render_pages.py"), "print('ok')").unwrap();
        fs::write(tmp.join("fresh").join("page-01.png"), b"png").unwrap();

        // max_age = 1 小时：刚建的目录和脚本都保留
        prune_old_doc_visuals_in(&tmp, std::time::Duration::from_secs(3600));
        assert!(tmp.join("_render_pages.py").is_file());
        assert!(tmp.join("fresh").is_dir());

        // max_age = 0：目录立即被清，脚本保留
        std::thread::sleep(std::time::Duration::from_millis(20));
        prune_old_doc_visuals_in(&tmp, std::time::Duration::ZERO);
        assert!(tmp.join("_render_pages.py").is_file());
        assert!(!tmp.join("fresh").exists());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn parse_data_peek_script_json_ok_and_error() {
        let ok_stdout = r#"{"ok":true,"format":"csv","sizeBytes":2048,"encoding":"utf-8","sheets":[],"activeSheet":"","totalRows":500,"scannedRows":500,"rowsTruncated":false,"totalCols":2,"columns":[{"name":"dose","inferredType":"float","missingCount":1,"missingPct":0.2,"uniqueLabel":"12","summary":"min=0.1, max=10","samples":["0.1","1.0"]}],"sampleRows":[["0.1","A"]],"warnings":["列「note」缺失率偏高（40.0%）"]}"#;
        let dto = parse_data_peek_output(ok_stdout, "/proj/exp.csv".into()).unwrap();
        assert_eq!(dto.input_path, "/proj/exp.csv");
        assert_eq!(dto.format, "csv");
        assert_eq!(dto.total_rows, 500);
        assert_eq!(dto.columns.len(), 1);
        assert_eq!(dto.warnings.len(), 1);

        let err_stdout = r#"{"ok":false,"error":"读取 Parquet 文件需要 pyarrow 或 duckdb"}"#;
        let err = parse_data_peek_output(err_stdout, "/proj/data.parquet".into()).unwrap_err();
        assert!(err.contains("pyarrow"));
    }
}
