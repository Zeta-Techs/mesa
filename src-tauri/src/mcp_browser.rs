//! 本地 Node/npx 与浏览器验收 MCP（Playwright / Chrome DevTools / DBHub 等）只读环境探测与截图目录管理。
//! 只读探测：不装软件、不拉起浏览器、不改用户 Chrome 配置；查不到按 missing 实报。
//! 截图目录：`<config_root>/browser-captures`，纳入 `pdf.rs` 图片读取白名单，启动时清 7 天前旧文件。

use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

const MIN_NODE_MAJOR: u32 = 20;
const CAPTURE_RETENTION_SECS: u64 = 7 * 24 * 3600;
const VERSION_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrowserMcpProbeItem {
    /// ok | missing | too_old | unknown
    pub status: String,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NodeMcpProbeDto {
    pub npx: BrowserMcpProbeItem,
    /// `node -v` 原始版本串（如 `v22.14.0`），供前端按各预设真实 Node 版本门槛精确校验
    pub node_version: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrowserMcpProbeDto {
    pub npx: BrowserMcpProbeItem,
    pub node_version: Option<String>,
    /// 任意 Chromium 系浏览器或 Playwright Chromium 缓存（供 Playwright MCP 使用）
    pub chrome: BrowserMcpProbeItem,
    /// 本机安装的 Google Chrome（供 Chrome DevTools MCP 使用；仅找到 Edge/Chromium 时给兼容提醒）
    pub system_chrome: BrowserMcpProbeItem,
    /// Playwright MCP `--output-dir` 目标目录（创建失败时为空串，前端回退默认路径）
    pub output_dir: String,
}

fn item(status: &str, detail: Option<String>) -> BrowserMcpProbeItem {
    BrowserMcpProbeItem {
        status: status.into(),
        detail,
    }
}

fn ok(detail: impl Into<String>) -> BrowserMcpProbeItem {
    item("ok", Some(detail.into()))
}

fn missing(detail: Option<String>) -> BrowserMcpProbeItem {
    item("missing", detail)
}

/// Mesa 托管的浏览器验收截图目录（纳入 pdf.rs 图片读取白名单，不放开系统 /tmp）
pub(crate) fn captures_dir() -> Option<PathBuf> {
    crate::storage::config_root().map(|root| root.join("browser-captures"))
}

/// 启动时清理 7 天前的旧验收截图，避免长期堆盘
pub(crate) fn prune_old_captures() {
    let Some(dir) = captures_dir() else {
        return;
    };
    prune_older_than(&dir, SystemTime::now(), Duration::from_secs(CAPTURE_RETENTION_SECS));
}

fn prune_older_than(dir: &Path, now: SystemTime, max_age: Duration) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let Ok(modified) = meta.modified() else {
            continue;
        };
        if now.duration_since(modified).is_ok_and(|age| age > max_age) {
            let _ = fs::remove_file(path);
        }
    }
}

/// 解析 `node -v` 输出（如 `v22.14.0`）中的主版本号
pub(crate) fn parse_node_major(text: &str) -> Option<u32> {
    let trimmed = text.trim().trim_start_matches(['v', 'V']);
    let major: String = trimmed.chars().take_while(|c| c.is_ascii_digit()).collect();
    if major.is_empty() {
        return None;
    }
    major.parse().ok()
}

fn read_node_version(node_bin: &Path) -> Option<String> {
    let mut cmd = crate::process::background_command(node_bin);
    cmd.arg("-v");
    let out = crate::process::capture_command(&mut cmd, VERSION_TIMEOUT, 4096).ok()?;
    if out.timed_out || !out.status.is_some_and(|s| s.success()) {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

fn probe_npx_with_version() -> (BrowserMcpProbeItem, Option<String>) {
    let Some(npx_path) = crate::agents::resolve_binary("npx") else {
        return (
            missing(Some("未找到 npx，请先安装 Node.js 20 或更新版本".into())),
            None,
        );
    };
    let npx_display = npx_path.to_string_lossy().into_owned();
    if let Some(node_path) = crate::agents::resolve_binary("node") {
        if let Some(ver) = read_node_version(&node_path) {
            if let Some(major) = parse_node_major(&ver) {
                if major < MIN_NODE_MAJOR {
                    return (
                        item(
                            "too_old",
                            Some(format!("当前 Node {ver}，需 {MIN_NODE_MAJOR} 或更新版本")),
                        ),
                        Some(ver),
                    );
                }
                return (ok(format!("Node {ver} · {npx_display}")), Some(ver));
            }
            return (ok(npx_display), Some(ver));
        }
    }
    (ok(npx_display), None)
}

fn dir_has_playwright_chromium(cache_root: &Path) -> bool {
    let Ok(entries) = fs::read_dir(cache_root) else {
        return false;
    };
    entries.flatten().any(|entry| {
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        (name.starts_with("chromium-") || name.starts_with("chromium_headless_shell-"))
            && entry.path().is_dir()
    })
}

fn chrome_candidate_paths() -> Vec<(&'static str, PathBuf)> {
    let mut out = Vec::new();
    #[cfg(target_os = "macos")]
    {
        out.push((
            "Google Chrome",
            PathBuf::from("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        ));
        out.push((
            "Chromium",
            PathBuf::from("/Applications/Chromium.app/Contents/MacOS/Chromium"),
        ));
        out.push((
            "Microsoft Edge",
            PathBuf::from("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
        ));
        if let Some(home) = crate::dirs::home_dir() {
            out.push((
                "Google Chrome",
                home.join("Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
            ));
        }
    }
    #[cfg(target_os = "windows")]
    {
        for env_key in ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"] {
            if let Ok(base) = std::env::var(env_key) {
                let p = PathBuf::from(&base);
                out.push(("Google Chrome", p.join("Google\\Chrome\\Application\\chrome.exe")));
                out.push((
                    "Microsoft Edge",
                    p.join("Microsoft\\Edge\\Application\\msedge.exe"),
                ));
            }
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        for (label, bin) in [
            ("Google Chrome", "google-chrome"),
            ("Google Chrome", "google-chrome-stable"),
            ("Chromium", "chromium"),
            ("Chromium", "chromium-browser"),
            ("Microsoft Edge", "microsoft-edge"),
        ] {
            if let Some(found) = crate::agents::resolve_binary(bin) {
                out.push((label, found));
            }
        }
    }
    out
}

fn playwright_cache_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(custom) = std::env::var("PLAYWRIGHT_BROWSERS_PATH") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() && trimmed != "0" {
            dirs.push(PathBuf::from(trimmed));
        }
    }
    if let Some(home) = crate::dirs::home_dir() {
        #[cfg(target_os = "macos")]
        dirs.push(home.join("Library/Caches/ms-playwright"));
        #[cfg(target_os = "windows")]
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            dirs.push(PathBuf::from(local).join("ms-playwright"));
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        dirs.push(home.join(".cache/ms-playwright"));
    }
    dirs
}

fn probe_chrome_from(
    candidates: &[(&'static str, PathBuf)],
    cache_dirs: &[PathBuf],
) -> BrowserMcpProbeItem {
    for (label, path) in candidates {
        if path.is_file() {
            return ok(format!("{label} · {}", path.to_string_lossy()));
        }
    }
    for dir in cache_dirs {
        if dir_has_playwright_chromium(dir) {
            return ok(format!("Playwright Chromium · {}", dir.to_string_lossy()));
        }
    }
    missing(Some(
        "未检测到本机 Chrome / Playwright Chromium（可装 Chrome 或运行 npx playwright install chromium）".into(),
    ))
}

fn probe_system_chrome_from(candidates: &[(&'static str, PathBuf)]) -> BrowserMcpProbeItem {
    let mut fallback: Option<(&'static str, &Path)> = None;
    for (label, path) in candidates {
        if !path.is_file() {
            continue;
        }
        if *label == "Google Chrome" {
            return ok(format!("{label} · {}", path.to_string_lossy()));
        }
        if fallback.is_none() {
            fallback = Some((label, path.as_path()));
        }
    }
    if let Some((label, path)) = fallback {
        return item(
            "unknown",
            Some(format!(
                "仅检测到 {label}（{}）；Chrome DevTools 官方仅保证支持 Google Chrome，建议安装 Chrome",
                path.to_string_lossy()
            )),
        );
    }
    missing(Some(
        "未检测到本机 Google Chrome（Chrome DevTools 官方仅保证支持 Chrome 稳定版）".into(),
    ))
}

fn probe_node_sync() -> NodeMcpProbeDto {
    let (npx, node_version) = probe_npx_with_version();
    NodeMcpProbeDto { npx, node_version }
}

fn probe_sync() -> BrowserMcpProbeDto {
    let output_dir = captures_dir()
        .map(|dir| {
            let _ = fs::create_dir_all(&dir);
            crate::paths::strip_verbatim(dir).to_string_lossy().into_owned()
        })
        .unwrap_or_default();
    let (npx, node_version) = probe_npx_with_version();
    let candidates = chrome_candidate_paths();
    let cache_dirs = playwright_cache_dirs();
    BrowserMcpProbeDto {
        npx,
        node_version,
        chrome: probe_chrome_from(&candidates, &cache_dirs),
        system_chrome: probe_system_chrome_from(&candidates),
        output_dir,
    }
}

/// 探测本机 Node/npx 环境（供 DBHub 等纯 Node 预设使用，不扫描浏览器也不创建截图目录）
#[tauri::command]
pub async fn probe_node_mcp_setup() -> Result<NodeMcpProbeDto, String> {
    tauri::async_runtime::spawn_blocking(probe_node_sync)
        .await
        .map_err(|e| format!("探测 Node 环境失败: {e}"))
}

/// 探测本机 Node/npx 与浏览器是否就绪，并返回 Mesa 托管的验收截图目录
#[tauri::command]
pub async fn probe_browser_mcp_setup() -> Result<BrowserMcpProbeDto, String> {
    tauri::async_runtime::spawn_blocking(probe_sync)
        .await
        .map_err(|e| format!("探测浏览器环境失败: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_node_major_version() {
        assert_eq!(parse_node_major("v22.14.0\n"), Some(22));
        assert_eq!(parse_node_major("18.20.1"), Some(18));
        assert_eq!(parse_node_major("V20.0.0"), Some(20));
        assert_eq!(parse_node_major(""), None);
        assert_eq!(parse_node_major("unknown"), None);
    }

    #[test]
    fn detects_playwright_chromium_cache_dir() {
        let dir = std::env::temp_dir().join(format!("ccode-pw-cache-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        assert!(!dir_has_playwright_chromium(&dir));
        fs::create_dir_all(dir.join("chromium-1169")).unwrap();
        assert!(dir_has_playwright_chromium(&dir));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn prunes_only_files_older_than_retention() {
        let dir = std::env::temp_dir().join(format!("ccode-browser-cap-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let fresh = dir.join("fresh.png");
        fs::write(&fresh, b"ok").unwrap();
        // max_age = 1 小时：刚写的文件不应被删
        prune_older_than(&dir, SystemTime::now(), Duration::from_secs(3600));
        assert!(fresh.exists());
        // 用未来时间模拟过期：超过 7 天的文件应被清理
        let future = SystemTime::now() + Duration::from_secs(CAPTURE_RETENTION_SECS + 60);
        prune_older_than(&dir, future, Duration::from_secs(CAPTURE_RETENTION_SECS));
        assert!(!fresh.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn system_chrome_probe_distinguishes_chrome_from_edge_and_playwright_cache() {
        let dir = std::env::temp_dir().join(format!("ccode-sys-chrome-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let chrome_bin = dir.join("chrome");
        let edge_bin = dir.join("msedge");
        let pw_cache = dir.join("ms-playwright");
        fs::create_dir_all(pw_cache.join("chromium-1169")).unwrap();

        // 仅有 Playwright 缓存时：Playwright 探测算 ok，Chrome DevTools 探测必须报 missing
        let missing_res = probe_system_chrome_from(&[("Google Chrome", chrome_bin.clone())]);
        assert_eq!(missing_res.status, "missing");
        let pw_res = probe_chrome_from(&[("Google Chrome", chrome_bin.clone())], &[pw_cache]);
        assert_eq!(pw_res.status, "ok");

        // 仅有 Edge 时：给出 unknown 兼容提醒
        fs::write(&edge_bin, b"bin").unwrap();
        let edge_res = probe_system_chrome_from(&[
            ("Google Chrome", chrome_bin.clone()),
            ("Microsoft Edge", edge_bin.clone()),
        ]);
        assert_eq!(edge_res.status, "unknown");
        assert!(edge_res.detail.as_deref().unwrap_or("").contains("Google Chrome"));

        // 有 Google Chrome 时：直接 ok
        fs::write(&chrome_bin, b"bin").unwrap();
        let ok_res = probe_system_chrome_from(&[
            ("Google Chrome", chrome_bin),
            ("Microsoft Edge", edge_bin),
        ]);
        assert_eq!(ok_res.status, "ok");

        let _ = fs::remove_dir_all(&dir);
    }
}
