//! 后端通用纯逻辑小工具库（无 Tauri 依赖）。
//!
//! 统一收敛此前散落在 20+ 个模块里的：
//! - UNIX 毫秒/秒时间戳与 Howard Hinnant `civil_from_days` UTC ISO8601 格式化；
//! - SHA-256 十六进制摘要；
//! - `#[serde(default = "crate::util::default_true")]` 默认布尔真值；
//! - UTF-8 多字节字符边界安全的首尾截断（零 `Vec<char>` 分配，杜绝按字节硬切中文崩溃）。

use std::time::{SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};

/// 当前 UNIX 毫秒时间戳（`i64`，系统时钟早于 1970 时回落 `0`）。
pub(crate) fn now_ms() -> i64 {
    now_ms_u64() as i64
}

/// 当前 UNIX 毫秒时间戳（`u64`）。
pub(crate) fn now_ms_u64() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 当前 UNIX 秒级时间戳（`i64`）。
pub(crate) fn now_secs() -> i64 {
    now_secs_u64() as i64
}

/// 当前 UNIX 秒级时间戳（`u64`）。
pub(crate) fn now_secs_u64() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Unix 秒 → ISO8601 UTC 字符串 `YYYY-MM-DDTHH:MM:SSZ`（Howard Hinnant `civil_from_days` 纯算术算法）。
pub(crate) fn iso_from_unix(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let (h, m, s) = (rem / 3_600, rem % 3_600 / 60, rem % 60);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if mo <= 2 { y + 1 } else { y };
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{m:02}:{s:02}Z")
}

/// 计算任意字节切片或字符串的 SHA-256 小写十六进制摘要（64 字符）。
pub(crate) fn sha256_hex(data: impl AsRef<[u8]>) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data.as_ref());
    format!("{:x}", hasher.finalize())
}

/// 供 `#[serde(default = "crate::util::default_true")]` 复用的默认 `true`。
pub(crate) const fn default_true() -> bool {
    true
}

/// 按 Unicode 字符数截取前 `max_chars` 个字符；超出时在末尾追加 `…`（不去除首尾空白，零 `Vec<char>` 分配）。
pub(crate) fn clip_ellipsis(text: &str, max_chars: usize) -> String {
    match text.char_indices().nth(max_chars) {
        Some((byte_idx, _)) => {
            let mut out = String::with_capacity(byte_idx + '…'.len_utf8());
            out.push_str(&text[..byte_idx]);
            out.push('…');
            out
        }
        None => text.to_string(),
    }
}

/// 先 `trim()` 再按 Unicode 字符数截取前 `max_chars` 个字符；超出时追加 `…`。
pub(crate) fn clip_trimmed_ellipsis(text: &str, max_chars: usize) -> String {
    clip_ellipsis(text.trim(), max_chars)
}

/// 按 Unicode 字符数无后缀截取前 `max_chars` 个字符（零 `Vec<char>` 分配）。
pub(crate) fn head_chars_raw(text: &str, max_chars: usize) -> String {
    match text.char_indices().nth(max_chars) {
        Some((byte_idx, _)) => text[..byte_idx].to_string(),
        None => text.to_string(),
    }
}

/// 按 Unicode 字符数无前缀截取末尾 `max_chars` 个字符（零 `Vec<char>` 分配）。
pub(crate) fn tail_chars_raw(text: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    match text.char_indices().rev().nth(max_chars - 1) {
        Some((byte_idx, _)) => text[byte_idx..].to_string(),
        None => text.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_from_unix_formats_epoch_and_leap_dates() {
        assert_eq!(iso_from_unix(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso_from_unix(951_782_400), "2000-02-29T00:00:00Z");
        assert_eq!(iso_from_unix(1_733_702_400), "2024-12-09T00:00:00Z");
    }

    #[test]
    fn sha256_hex_handles_str_and_bytes() {
        assert_eq!(
            sha256_hex(""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(sha256_hex("Mesa"), sha256_hex(b"Mesa".as_slice()));
    }

    #[test]
    fn utf8_truncation_helpers_respect_multibyte_boundaries() {
        let s = "  中文🙂abc  ";
        assert_eq!(clip_trimmed_ellipsis(s, 3), "中文🙂…");
        assert_eq!(clip_trimmed_ellipsis(s, 6), "中文🙂abc");
        assert_eq!(clip_ellipsis("中文🙂abc", 2), "中文…");
        assert_eq!(clip_ellipsis("中文🙂abc", 0), "…");
        assert_eq!(head_chars_raw("中文🙂abc", 3), "中文🙂");
        assert_eq!(tail_chars_raw("中文🙂abc", 4), "🙂abc");
        assert_eq!(tail_chars_raw("中文🙂abc", 0), "");
        assert_eq!(tail_chars_raw("中文", 5), "中文");
    }

    #[test]
    fn time_and_bool_helpers_return_sane_values() {
        assert!(default_true());
        assert!(now_ms() > 1_700_000_000_000);
        assert!(now_secs() > 1_700_000_000);
    }
}
