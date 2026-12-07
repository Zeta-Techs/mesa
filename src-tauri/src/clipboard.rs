//! 剪贴板图片落盘（终端粘贴图片 → 绝对路径写进 PTY，九家 CLI 通吃的输入方式）。
//! 前端 paste 事件拿到 image/* 字节后经本模块落盘到 <config>/ccode/tmp/paste-*，
//! 每次调用顺带清理 7 天前的残留文件。不引 arboard：读取剪贴板在前端完成，这里只存字节。

use std::path::PathBuf;

/// 单张图片上限 50MB（剪贴板截图通常 <5MB，防误传大对象拖垮 IPC/磁盘）
const MAX_IMAGE_BYTES: usize = 50 * 1024 * 1024;
/// 粘贴图片保留 7 天
const PASTE_TTL_SECS: i64 = 7 * 24 * 3600;
/// 会话内嵌图片按需还原缓存保留 14 天（删后重看老对话会自动幂等重建）
const SESSION_IMG_TTL_SECS: i64 = 14 * 24 * 3600;
/// 会话内嵌图片 base64 字符长度硬上限（对应约 20MB 原始字节，与 reader::IMAGE_CAP 对齐）
const SESSION_IMG_MAX_B64: usize = 28 * 1024 * 1024;

pub(crate) fn paste_dir() -> Result<PathBuf, String> {
    Ok(crate::dirs::config_dir()
        .ok_or("无法确定平台配置目录")?
        .join("ccode")
        .join("tmp"))
}

pub(crate) fn cleanup_old_pastes(dir: &std::path::Path) {
    cleanup_old(dir, PASTE_TTL_SECS);
    cleanup_old_with_prefix(&dir.join("session-img"), "session-img-", SESSION_IMG_TTL_SECS);
}

/// 是不是 Mesa 自己存下的粘贴图：在粘贴目录里、是文件、扩展名是图片。项目助手只把这种图交给 AI，不收任意路径
pub(crate) fn is_pasted_image(path: &std::path::Path) -> bool {
    let Ok(dir) = paste_dir().and_then(|d| std::fs::canonicalize(&d).map_err(|e| e.to_string())) else {
        return false;
    };
    let Ok(real) = std::fs::canonicalize(path) else {
        return false;
    };
    let ext_ok = real
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| matches!(e.to_ascii_lowercase().as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp"))
        .unwrap_or(false);
    real.is_file() && ext_ok && real.parent() == Some(dir.as_path())
}

fn sanitize_ext(ext: &str) -> &str {
    match ext {
        "png" | "jpg" | "jpeg" | "gif" | "webp" => ext,
        _ => "png",
    }
}

/// 按文件头认真实格式：网页剪贴板报的类型不一定是字节本身的格式，扩展名跟着字节走，
/// 否则读图时文件头对不上扩展名被拒，聊天里的图片卡只剩「读不到」（2026-11-04 用户截图：粘贴的 .gif 显示不出）。
/// 认不出的照前端报的类型
fn sniff_ext(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG") {
        Some("png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("jpg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("gif")
    } else if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        Some("webp")
    } else {
        None
    }
}

/// `<prefix>*` 且 mtime 早于截止时刻才算残留（其它文件绝不碰）
fn is_expired_with_prefix(
    name: &str,
    prefix: &str,
    mtime_secs: i64,
    now_secs: i64,
    ttl_secs: i64,
) -> bool {
    name.starts_with(prefix) && mtime_secs < now_secs - ttl_secs
}

#[cfg(test)]
fn is_expired_paste(name: &str, mtime_secs: i64, now_secs: i64, ttl_secs: i64) -> bool {
    is_expired_with_prefix(name, "paste-", mtime_secs, now_secs, ttl_secs)
}

/// 清理 dir 下的过期粘贴图片（失败静默：清理是顺带动作，不挡主流程）
fn cleanup_old(dir: &std::path::Path, ttl_secs: i64) {
    cleanup_old_with_prefix(dir, "paste-", ttl_secs);
}

fn cleanup_old_with_prefix(dir: &std::path::Path, prefix: &str, ttl_secs: i64) {
    let now = chrono::Utc::now().timestamp();
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        let name = entry.file_name();
        let mtime = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64);
        if let Some(m) = mtime {
            if is_expired_with_prefix(&name.to_string_lossy(), prefix, m, now, ttl_secs) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}

/// 允许自动还原落盘的光栅图 MIME 白名单（拒绝 SVG 等可含脚本的矢量格式）
fn allowed_inline_image_mime(mime: &str) -> bool {
    matches!(
        mime.trim().to_ascii_lowercase().as_str(),
        "image/png" | "image/jpeg" | "image/jpg" | "image/gif" | "image/webp"
    )
}

/// 拆分 `data:image/<type>;base64,<b64>` 或纯 base64 字符串，拒绝非光栅图 MIME
fn split_inline_image_b64<'a>(mime_hint: Option<&'a str>, raw: &'a str) -> Option<&'a str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.len() > 5 && trimmed[..5].eq_ignore_ascii_case("data:") {
        let rest = &trimmed[5..];
        let comma = rest.find(',')?;
        let meta = &rest[..comma];
        let b64 = rest[comma + 1..].trim();
        let mut parts = meta.split(';');
        let mime = parts.next()?.trim();
        let is_b64 = parts.any(|p| p.trim().eq_ignore_ascii_case("base64"));
        if !is_b64 || !allowed_inline_image_mime(mime) {
            return None;
        }
        return (!b64.is_empty()).then_some(b64);
    }
    if let Some(mime) = mime_hint {
        if !allowed_inline_image_mime(mime) {
            return None;
        }
    }
    Some(trimmed)
}

fn decode_b64_bytes(b64: &str) -> Option<Vec<u8>> {
    use base64::Engine;
    let clean: std::borrow::Cow<'_, str> = if b64.bytes().any(|b| b.is_ascii_whitespace()) {
        std::borrow::Cow::Owned(b64.bytes().filter(|b| !b.is_ascii_whitespace()).map(char::from).collect())
    } else {
        std::borrow::Cow::Borrowed(b64)
    };
    base64::engine::general_purpose::STANDARD
        .decode(clean.as_bytes())
        .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(clean.as_bytes()))
        .ok()
}

/// 只解最前面 16 个非空白 base64 字符（12 字节）完成魔数嗅探，命中缓存时免全量解码
fn sniff_b64_head_ext(b64: &str) -> Option<&'static str> {
    let head_b64: String = b64
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .take(16)
        .map(char::from)
        .collect();
    if head_b64.len() < 8 {
        return None;
    }
    // 截到 4 字符边界保证解码稳定
    let aligned = (head_b64.len() / 4) * 4;
    let bytes = decode_b64_bytes(&head_b64[..aligned])?;
    sniff_ext(&bytes)
}

fn hash_b64_short(b64: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    for chunk in b64.split_ascii_whitespace() {
        hasher.update(chunk.as_bytes());
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(16);
    for b in &digest[..8] {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

fn session_img_dir() -> Option<PathBuf> {
    #[cfg(not(test))]
    {
        paste_dir().ok().map(|d| d.join("session-img"))
    }
    #[cfg(test)]
    {
        Some(
            std::env::temp_dir()
                .join(format!("ccode-test-session-img-{}", std::process::id())),
        )
    }
}

/// 将 CLI 会话里直接内嵌的 base64 截图（Claude / Codex / OpenCode / Gemini / Qwen / Kimi）
/// 按内容哈希幂等还原到 Mesa 自管的 `<config>/ccode/tmp/session-img/` 缓存目录，返回本地路径供现有
/// `ChatImageCard` + `image-cache` + 灯箱全链路直接显示；命中已存在文件时跳过解码与写盘。
pub(crate) fn materialize_inline_image(mime_hint: Option<&str>, raw: &str) -> Option<String> {
    let dir = session_img_dir()?;
    materialize_inline_image_in(&dir, mime_hint, raw)
}

pub(crate) fn materialize_inline_image_in(
    dir: &std::path::Path,
    mime_hint: Option<&str>,
    raw: &str,
) -> Option<String> {
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    static CLEANED: AtomicBool = AtomicBool::new(false);
    static SEQ: AtomicU64 = AtomicU64::new(1);

    let b64 = split_inline_image_b64(mime_hint, raw)?;
    if b64.len() < 16 || b64.len() > SESSION_IMG_MAX_B64 {
        return None;
    }
    let ext = sniff_b64_head_ext(b64)?;
    let hash = hash_b64_short(b64);
    let target = dir.join(format!("session-img-{hash}.{ext}"));
    if target.is_file() {
        return Some(target.to_string_lossy().into_owned());
    }
    let bytes = decode_b64_bytes(b64)?;
    if bytes.is_empty()
        || bytes.len() as u64 > crate::reader::IMAGE_CAP
        || sniff_ext(&bytes) != Some(ext)
    {
        return None;
    }
    std::fs::create_dir_all(dir).ok()?;
    if !CLEANED.swap(true, Ordering::Relaxed) {
        cleanup_old_with_prefix(dir, "session-img-", SESSION_IMG_TTL_SECS);
    }
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = dir.join(format!(".session-img-{hash}-{}-{seq}.tmp", std::process::id()));
    std::fs::write(&tmp, &bytes).ok()?;
    if std::fs::rename(&tmp, &target).is_err() {
        let _ = std::fs::remove_file(&tmp);
        if !target.is_file() {
            return None;
        }
    }
    Some(target.to_string_lossy().into_owned())
}

/// 扩展名放在这个请求头里（请求体是图片字节本身）
const EXT_HEADER: &str = "x-image-ext";

/// 保存剪贴板图片到临时目录，返回绝对路径（前端随后把路径写进 PTY）。
/// 字节按原样走 IPC（前端 `saveClipboardImage`）：按 JSON 数字数组传时，5MB 截图是 18.7MB 的 JSON，
/// 网页和 Rust 主线程各编解一遍，粘贴时界面整个卡住（2026-10-21）。落盘与顺带清理在后台线程
///（conventions/terminal.md「会等待的命令不占主线程」）
#[tauri::command]
pub async fn save_clipboard_image(request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let bytes: Vec<u8> = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.clone(),
        // 自定义协议不通时 Tauri 退回 postMessage，请求体会变成 JSON 数字数组
        tauri::ipc::InvokeBody::Json(value) => serde_json::from_value(value.clone())
            .map_err(|_| "剪贴板图片数据格式不对".to_string())?,
    };
    let ext = request
        .headers()
        .get(EXT_HEADER)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("png")
        .to_string();
    tauri::async_runtime::spawn_blocking(move || save_image_bytes(&bytes, &ext))
        .await
        .map_err(|e| format!("保存剪贴板图片失败: {e}"))?
}

/// 文件名：paste-<yyyymmdd-hhmmss>-<短随机>.<ext>（同秒连贴防重名）
fn save_image_bytes(bytes: &[u8], ext: &str) -> Result<String, String> {
    if bytes.is_empty() {
        return Err("剪贴板图片为空".into());
    }
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(format!("图片超过 50MB（{}MB）", bytes.len() / 1024 / 1024));
    }
    let dir = paste_dir()?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建临时目录失败: {e}"))?;
    cleanup_old(&dir, PASTE_TTL_SECS);
    let uuid = uuid::Uuid::new_v4().simple().to_string();
    let name = format!(
        "paste-{}-{}.{}",
        chrono::Local::now().format("%Y%m%d-%H%M%S"),
        &uuid[..8],
        sniff_ext(bytes).unwrap_or_else(|| sanitize_ext(ext)),
    );
    let path = dir.join(&name);
    std::fs::write(&path, bytes).map_err(|e| format!("保存剪贴板图片失败: {e}"))?;
    Ok(path.to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_ext_whitelist() {
        assert_eq!(sanitize_ext("png"), "png");
        assert_eq!(sanitize_ext("jpg"), "jpg");
        assert_eq!(sanitize_ext("jpeg"), "jpeg");
        assert_eq!(sanitize_ext("gif"), "gif");
        assert_eq!(sanitize_ext("webp"), "webp");
        assert_eq!(sanitize_ext("bmp"), "png");
        assert_eq!(sanitize_ext("PNG"), "png");
        assert_eq!(sanitize_ext("../../etc/x"), "png");
    }

    #[test]
    fn saved_ext_follows_image_bytes() {
        assert_eq!(sniff_ext(b"\x89PNG\r\n\x1a\n...."), Some("png"));
        assert_eq!(sniff_ext(&[0xFF, 0xD8, 0xFF, 0xE0]), Some("jpg"));
        assert_eq!(sniff_ext(b"GIF89a...."), Some("gif"));
        assert_eq!(sniff_ext(b"RIFF\0\0\0\0WEBPVP8 "), Some("webp"));
        assert_eq!(sniff_ext(b"MM\0*tiff"), None);
    }

    #[test]
    fn expired_paste_judgement() {
        let now = 1_800_000_000;
        assert!(is_expired_paste(
            "paste-a.png",
            now - PASTE_TTL_SECS - 1,
            now,
            PASTE_TTL_SECS
        ));
        assert!(!is_expired_paste(
            "paste-a.png",
            now - PASTE_TTL_SECS + 1,
            now,
            PASTE_TTL_SECS
        ));
        assert!(!is_expired_paste("keep.txt", 1, now, PASTE_TTL_SECS));
    }

    #[test]
    fn cleanup_keeps_fresh_and_non_paste_files() {
        let dir = std::env::temp_dir().join(format!("ccode-clip-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let fresh = dir.join("paste-new.png");
        let other = dir.join("keep.txt");
        std::fs::write(&fresh, b"x").unwrap();
        std::fs::write(&other, b"x").unwrap();

        cleanup_old(&dir, PASTE_TTL_SECS);

        assert!(fresh.exists());
        assert!(other.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn materialize_inline_image_validates_caches_and_rejects_svg_or_garbage() {
        use base64::Engine;
        let dir = std::env::temp_dir().join(format!(
            "ccode-inline-img-test-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let png_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01";
        let b64 = base64::engine::general_purpose::STANDARD.encode(png_bytes);
        let data_url = format!("data:image/png;base64,{b64}");

        // Data URL 与纯 base64 映射到同一个按内容哈希去重的文件路径
        let p1 = materialize_inline_image_in(&dir, None, &data_url).expect("PNG data URL 应成功落盘");
        let p2 = materialize_inline_image_in(&dir, Some("image/png"), &b64).expect("同内容纯 base64 应命中缓存");
        assert_eq!(p1, p2);
        assert!(p1.ends_with(".png"));
        assert_eq!(std::fs::read(&p1).unwrap(), png_bytes);

        // 拒绝 SVG、非图片、残缺假数据
        let svg_b64 = base64::engine::general_purpose::STANDARD.encode(b"<svg xmlns='x'></svg>");
        assert!(materialize_inline_image_in(&dir, Some("image/svg+xml"), &svg_b64).is_none());
        assert!(materialize_inline_image_in(&dir, None, &format!("data:image/svg+xml;base64,{svg_b64}")).is_none());
        assert!(materialize_inline_image_in(&dir, Some("image/png"), "iVBO").is_none());
        assert!(materialize_inline_image_in(&dir, Some("text/plain"), &b64).is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// 读系统剪贴板里的**文件**（Finder / 资源管理器复制后粘贴到终端 → 引号路径）。
/// WKWebView / WebView2 的 paste 事件都不给文件路径（安全限制），只能原生读：
/// - macOS：NSPasteboard 的 NSFilenamesPboardType（废弃但稳定，免引 objc2-foundation）
/// - Windows：CF_HDROP（OpenClipboard / GetClipboardData / DragQueryFileW）
/// - Linux：webkitgtk 无稳定通道，返回空（回落现状：粘贴无动作）
#[tauri::command]
pub fn read_clipboard_files() -> Result<Vec<String>, String> {
    Ok(native_clipboard_files())
}

#[cfg(target_os = "macos")]
fn native_clipboard_files() -> Vec<String> {
    use objc2::rc::autoreleasepool;
    use objc2::runtime::{AnyClass, AnyObject};
    autoreleasepool(|_| unsafe {
        let cls = AnyClass::get(c"NSPasteboard").expect("NSPasteboard 应存在");
        let pb: *mut AnyObject = objc2::msg_send![cls, generalPasteboard];
        if pb.is_null() {
            return vec![];
        }
        let nsstring = AnyClass::get(c"NSString").expect("NSString 应存在");
        let ty: *mut AnyObject = objc2::msg_send![
            nsstring,
            stringWithUTF8String: c"NSFilenamesPboardType".as_ptr()
        ];
        let list: *mut AnyObject = objc2::msg_send![pb, propertyListForType: ty];
        if list.is_null() {
            return vec![];
        }
        let count: usize = objc2::msg_send![list, count];
        let mut out = Vec::new();
        for i in 0..count.min(64) {
            let item: *mut AnyObject = objc2::msg_send![list, objectAtIndex: i];
            if item.is_null() {
                continue;
            }
            let utf8: *const std::ffi::c_char = objc2::msg_send![item, UTF8String];
            if utf8.is_null() {
                continue;
            }
            if let Ok(path) = std::ffi::CStr::from_ptr(utf8).to_str() {
                if !path.is_empty() && !path.contains('\0') {
                    out.push(path.to_string());
                }
            }
        }
        out
    })
}

#[cfg(target_os = "windows")]
fn native_clipboard_files() -> Vec<String> {
    // CF_HDROP = 15（shellapi 常量，windows-sys 对应 feature 未导出该常量，字面量）
    const CF_HDROP: u32 = 15;
    use windows_sys::Win32::System::DataExchange::{CloseClipboard, GetClipboardData, OpenClipboard};
    use windows_sys::Win32::UI::Shell::DragQueryFileW;
    unsafe {
        // HWND 传空（0 的整数不能直接当 *mut c_void，类型不过——CI Windows 才编译这段）
        if OpenClipboard(std::ptr::null_mut()) == 0 {
            return vec![];
        }
        let mut out: Vec<String> = Vec::new();
        let handle = GetClipboardData(CF_HDROP);
        if !handle.is_null() {
            let count = DragQueryFileW(handle as *mut core::ffi::c_void, 0xFFFF_FFFF, std::ptr::null_mut(), 0);
            for i in 0..count.min(64) {
                let len = DragQueryFileW(handle as *mut core::ffi::c_void, i, std::ptr::null_mut(), 0);
                if len == 0 {
                    continue;
                }
                let mut buf = vec![0u16; len as usize + 1];
                let got = DragQueryFileW(handle as *mut core::ffi::c_void, i, buf.as_mut_ptr(), buf.len() as u32);
                if got > 0 {
                    if let Some(path) = String::from_utf16(&buf[..got as usize]).ok() {
                        if !path.is_empty() {
                            out.push(path);
                        }
                    }
                }
            }
        }
        CloseClipboard();
        out
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn native_clipboard_files() -> Vec<String> {
    vec![]
}
