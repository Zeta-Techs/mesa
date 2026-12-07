//! 跨窗口「随手抓一屏」进输入框（2026-12-07）：
//!
//! - 截图落盘在 `<config_root>/ccode/tmp/paste-cap-<时间戳>-<短随机>.png`，直接复用既有剪贴板图片白名单、
//!   缩略图预览与 7 天自动清理（clipboard.rs），不另建图片目录；
//! - 顺带只读探测被截取的前台非 Mesa 应用名与窗口标题（权限未授或读不到时静默省略，绝不弹窗要权限、不挡截图）；
//! - macOS 走系统自带 `screencapture`（交互框选/点选窗口 `-i -o -x`，或整屏 `-x`），用户按 Esc 取消返回 `cancelled: true`；
//! - Windows 走 PowerShell `System.Drawing` 截取主屏并读取前台窗口标题；
//! - 测试态严禁触碰系统截图或窗口 UI。

use serde::Serialize;
use std::path::PathBuf;
use std::time::Duration;
use tauri::{Emitter, Manager};

const CAPTURE_TIMEOUT: Duration = Duration::from_secs(120);
const WINDOW_PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_CAPTURE_BYTES: u64 = 50 * 1024 * 1024;
const MAX_TITLE_CHARS: usize = 160;
const MAX_WINDOW_TEXT_CHARS: usize = 1200;
const MAX_WINDOW_TEXT_LINES: usize = 18;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScreenCaptureDto {
    pub path: String,
    pub app_name: Option<String>,
    pub window_title: Option<String>,
    /// macOS 辅助功能可读到的前台窗口文字摘录（已脱敏、限长；未授权或读不到时为 None）
    pub window_text: Option<String>,
    pub cancelled: bool,
}

fn sanitize_single_line(raw: &str, max_chars: usize) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let compact = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if compact.is_empty() {
        return None;
    }
    let truncated: String = compact.chars().take(max_chars).collect();
    Some(truncated)
}

pub(crate) fn is_self_app_name(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    lower == "mesa" || lower == "ccode" || lower.starts_with("mesa dev")
}

/// 清洗前台窗口信息：过滤 Mesa 自身、剥离控制字符并截断长度
pub(crate) fn normalize_window_context(
    app_name: Option<&str>,
    window_title: Option<&str>,
) -> (Option<String>, Option<String>) {
    let app = app_name
        .and_then(|s| sanitize_single_line(s, 64))
        .filter(|s| !is_self_app_name(s));
    let title = window_title
        .and_then(|s| sanitize_single_line(s, MAX_TITLE_CHARS))
        .filter(|s| !is_self_app_name(s));
    (app, title)
}

/// 清洗并脱敏抓取到的前台窗口无障碍文字：去控制符、去相邻重复行、限行数与总字数，并过敏感信息脱敏
pub(crate) fn normalize_window_text(raw: Option<&str>) -> Option<String> {
    let raw = raw?;
    let mut lines: Vec<String> = Vec::new();
    let mut used = 0usize;
    for line in raw.lines() {
        let Some(clean) = sanitize_single_line(line, 240) else {
            continue;
        };
        if lines.last().is_some_and(|prev| prev == &clean) {
            continue;
        }
        let len = clean.chars().count();
        if !lines.is_empty() && used + len + 1 > MAX_WINDOW_TEXT_CHARS {
            break;
        }
        used += len + 1;
        lines.push(clean);
        if lines.len() >= MAX_WINDOW_TEXT_LINES {
            break;
        }
    }
    if lines.is_empty() {
        return None;
    }
    let joined = lines.join("\n");
    let redacted = crate::sessions::redact_sensitive_text(&joined);
    let trimmed = redacted.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn build_capture_path() -> Result<PathBuf, String> {
    let dir = crate::clipboard::paste_dir()?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建截图缓存目录失败: {e}"))?;
    crate::clipboard::cleanup_old_pastes(&dir);
    let ts = chrono::Local::now().format("%Y%m%d-%H%M%S");
    let short = &uuid::Uuid::new_v4().simple().to_string()[..8];
    Ok(dir.join(format!("paste-cap-{ts}-{short}.png")))
}

#[cfg(target_os = "macos")]
fn probe_frontmost_window() -> (Option<String>, Option<String>, Option<String>) {
    if cfg!(test) {
        return (None, None, None);
    }
    let script = r#"tell application "System Events"
set p to first application process whose frontmost is true
set appName to name of p
set winTitle to ""
set bodyLines to {}
try
  set w to front window of p
  set winTitle to name of w
  try
    set focusedVal to value of (value of attribute "AXFocusedUIElement" of p)
    if class of focusedVal is text and (length of focusedVal) > 0 then
      set end of bodyLines to (text 1 thru (my minLen(length of focusedVal, 900)) of focusedVal)
    end if
  end try
  if (count of bodyLines) is 0 then
    try
      set texts to value of every static text of w
      repeat with t in texts
        if class of t is text and (length of t) > 0 then
          set end of bodyLines to t
          if (count of bodyLines) ≥ 18 then exit repeat
        end if
      end repeat
    end try
  end if
end try
set AppleScript's text item delimiters to linefeed
set joinedBody to bodyLines as text
return appName & linefeed & winTitle & linefeed & "---MESA-AX-TEXT---" & linefeed & joinedBody
end tell
on minLen(a, b)
  if a < b then return a
  return b
end minLen"#;
    let mut cmd = crate::process::background_command("osascript");
    cmd.args(["-e", script]);
    let Ok(out) = crate::process::capture_command(&mut cmd, WINDOW_PROBE_TIMEOUT, 32 * 1024) else {
        return (None, None, None);
    };
    if out.timed_out || !out.status.is_some_and(|s| s.success()) {
        return (None, None, None);
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let (head, ax_body) = match text.split_once("\n---MESA-AX-TEXT---\n") {
        Some((h, b)) => (h, Some(b)),
        None => (text.as_ref(), None),
    };
    let mut lines = head.lines();
    let app = lines.next();
    let title = lines.next();
    let (app_n, title_n) = normalize_window_context(app, title);
    // 若前台仍是 Mesa 自身，不附带窗口无障碍文字
    let ax_text = if app.is_some_and(is_self_app_name) {
        None
    } else {
        normalize_window_text(ax_body)
    };
    (app_n, title_n, ax_text)
}

#[cfg(windows)]
fn probe_frontmost_window() -> (Option<String>, Option<String>, Option<String>) {
    if cfg!(test) {
        return (None, None, None);
    }
    let ps = r#"
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class MesaWinProbe {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
}
"@
$h = [MesaWinProbe]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 512
[void][MesaWinProbe]::GetWindowText($h, $sb, 512)
$pid = 0
[void][MesaWinProbe]::GetWindowThreadProcessId($h, [ref]$pid)
$app = ""
try { $app = (Get-Process -Id $pid -ErrorAction Stop).ProcessName } catch {}
Write-Output $app
Write-Output $sb.ToString()
"#;
    let mut cmd = crate::process::background_command("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", ps]);
    let Ok(out) = crate::process::capture_command(&mut cmd, WINDOW_PROBE_TIMEOUT, 16 * 1024) else {
        return (None, None, None);
    };
    if out.timed_out || !out.status.is_some_and(|s| s.success()) {
        return (None, None, None);
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut lines = text.lines();
    let app = lines.next();
    let title = lines.next();
    let (app_n, title_n) = normalize_window_context(app, title);
    (app_n, title_n, None)
}

#[cfg(all(not(target_os = "macos"), not(windows)))]
fn probe_frontmost_window() -> (Option<String>, Option<String>, Option<String>) {
    (None, None, None)
}

#[cfg(target_os = "macos")]
fn run_platform_capture(out_path: &std::path::Path, mode: &str) -> Result<bool, String> {
    if cfg!(test) {
        return Err("测试态禁止调用系统截屏".into());
    }
    let mut cmd = crate::process::background_command("screencapture");
    if mode == "screen" {
        cmd.arg("-x");
    } else {
        // -i 交互框选（按空格可切到单窗口点选），-o 去掉窗口阴影，-x 静音
        cmd.args(["-i", "-o", "-x"]);
    }
    cmd.arg(out_path);
    let out = crate::process::capture_command(&mut cmd, CAPTURE_TIMEOUT, 64 * 1024)
        .map_err(|e| format!("拉起系统截屏失败: {e}"))?;
    if out.timed_out {
        return Ok(false);
    }
    if !out.status.is_some_and(|s| s.success()) {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        if !out_path.exists() && stderr.is_empty() {
            return Ok(false);
        }
        return Err(if stderr.is_empty() {
            "系统截屏未成功：请确认系统「隐私与安全性 → 录屏与系统录音」已允许 Mesa".into()
        } else {
            format!("系统截屏失败：{stderr}")
        });
    }
    Ok(out_path.is_file())
}

#[cfg(windows)]
fn run_platform_capture(out_path: &std::path::Path, _mode: &str) -> Result<bool, String> {
    if cfg!(test) {
        return Err("测试态禁止调用系统截屏".into());
    }
    let escaped = out_path.to_string_lossy().replace('\'', "''");
    let ps = format!(
        r#"
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
$bmp.Save('{escaped}', [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose()
$bmp.Dispose()
"#
    );
    let mut cmd = crate::process::background_command("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", &ps]);
    let out = crate::process::capture_command(&mut cmd, CAPTURE_TIMEOUT, 64 * 1024)
        .map_err(|e| format!("系统截屏失败: {e}"))?;
    if out.timed_out {
        return Err("系统截屏超时，请重试".into());
    }
    if !out.status.is_some_and(|s| s.success()) {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "系统截屏失败，请稍后重试".into()
        } else {
            format!("系统截屏失败：{stderr}")
        });
    }
    Ok(out_path.is_file())
}

#[cfg(all(not(target_os = "macos"), not(windows)))]
fn run_platform_capture(_out_path: &std::path::Path, _mode: &str) -> Result<bool, String> {
    Err("当前平台暂不支持内置随手抓屏，请截屏后直接粘贴进输入框".into())
}

fn validate_captured_png(path: &std::path::Path) -> Result<(), String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("读取截图文件失败: {e}"))?;
    if meta.len() == 0 {
        let _ = std::fs::remove_file(path);
        return Err("截图文件为空，请确认系统录屏权限后重试".into());
    }
    if meta.len() > MAX_CAPTURE_BYTES {
        let _ = std::fs::remove_file(path);
        return Err("截图文件超过 50MB 上限".into());
    }
    let header = std::fs::read(path)
        .map_err(|e| format!("读取截图文件失败: {e}"))?;
    if !header.starts_with(b"\x89PNG") {
        let _ = std::fs::remove_file(path);
        return Err("截图输出格式不是有效 PNG".into());
    }
    Ok(())
}

fn capture_blocking(
    app: &tauri::AppHandle,
    mode: &str,
    hide_self: bool,
) -> Result<ScreenCaptureDto, String> {
    let out_path = build_capture_path()?;
    let main_win = app.get_webview_window("main");
    let was_visible = hide_self
        && main_win
            .as_ref()
            .and_then(|w| w.is_visible().ok())
            .unwrap_or(false);
    if was_visible {
        if let Some(w) = &main_win {
            let _ = w.hide();
        }
        // 等系统切换前台窗口并收起 Mesa，避免把 Mesa 自己截进去
        std::thread::sleep(Duration::from_millis(240));
    }

    let (app_name, window_title, window_text) = probe_frontmost_window();
    let capture_res = run_platform_capture(&out_path, mode);

    if was_visible {
        crate::window_close::show_main(app);
    }

    let captured = capture_res?;
    if !captured {
        let _ = std::fs::remove_file(&out_path);
        return Ok(ScreenCaptureDto {
            path: String::new(),
            app_name: None,
            window_title: None,
            window_text: None,
            cancelled: true,
        });
    }

    validate_captured_png(&out_path)?;
    Ok(ScreenCaptureDto {
        path: out_path.to_string_lossy().into_owned(),
        app_name,
        window_title,
        window_text,
        cancelled: false,
    })
}

/// 随手抓屏并落盘：mode = "interactive"（默认，macOS 框选/点选窗口）或 "screen"（整屏），
/// hide_self = true 时先暂时收起 Mesa 窗口再截，截完自动把 Mesa 唤回前台。
#[tauri::command]
pub async fn capture_screen_context(
    app: tauri::AppHandle,
    mode: Option<String>,
    hide_self: Option<bool>,
) -> Result<ScreenCaptureDto, String> {
    let mode = mode.unwrap_or_else(|| "interactive".into());
    let hide_self = hide_self.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || capture_blocking(&app, &mode, hide_self))
        .await
        .map_err(|e| format!("随手抓屏失败: {e}"))?
}

/// 供系统托盘菜单调用：在后台不隐藏直接抓当前屏/选区，完成后唤起 Mesa 并广播给当前输入框
pub(crate) fn trigger_from_tray(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        let app_for_block = app.clone();
        let res = tauri::async_runtime::spawn_blocking(move || {
            capture_blocking(&app_for_block, "interactive", false)
        })
        .await;
        if let Ok(Ok(dto)) = res {
            if !dto.cancelled && !dto.path.is_empty() {
                crate::window_close::show_main(&app);
                let _ = app.emit_to("main", "mesa:screen-capture", dto);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_window_context_filters_mesa_and_control_chars() {
        assert_eq!(normalize_window_context(Some("Mesa"), Some("Mesa Dev - 热更新")), (None, None));
        assert_eq!(normalize_window_context(Some("ccode"), Some("Paper.pdf")), (None, Some("Paper.pdf".into())));
        assert_eq!(
            normalize_window_context(Some("Google Chrome\n"), Some("Nature\tPaper\r\nAbstract")),
            (Some("Google Chrome".into()), Some("Nature Paper Abstract".into()))
        );
    }

    #[test]
    fn validate_captured_png_checks_magic_and_cleans_invalid_files() {
        let dir = std::env::temp_dir().join(format!("mesa-cap-test-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let bad = dir.join("bad.png");
        std::fs::write(&bad, b"not a png").unwrap();
        assert!(validate_captured_png(&bad).is_err());
        assert!(!bad.exists(), "非法文件应立即清理");

        let good = dir.join("good.png");
        std::fs::write(&good, b"\x89PNG\r\n\x1a\n1234").unwrap();
        assert!(validate_captured_png(&good).is_ok());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn normalize_window_text_dedups_and_redacts_secrets() {
        let raw = "Error: ECONNREFUSED\nError: ECONNREFUSED\nOPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop\n";
        let out = normalize_window_text(Some(raw)).unwrap();
        assert_eq!(out.lines().count(), 2);
        assert!(out.contains("Error: ECONNREFUSED"));
        assert!(!out.contains("sk-proj-1234567890abcdefghijklmnop"));
        assert_eq!(normalize_window_text(Some("   \n\t ")), None);
    }
}
