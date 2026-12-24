//! 网关兼容选项（请求超时、不发实验性请求头、不发思考参数）→ 各家的键。启动注入与「设为全局」共用；
//! 各家默认多久断、键管哪一段见 docs/agent-integration-matrix.md §17。

use crate::profiles::GatewayCompat;
use serde_json::{json, Map, Value};

/// 请求超时的两个键缺一不可：只写前一个，网关 5 分钟没回第一个字节照样断开重发（2.1.358 慢网关实测，
/// 2026-12-24：只写 API_TIMEOUT_MS=600000 在 305 秒断；两个都写等到 330 秒的回复）
pub(crate) const CLAUDE_TIMEOUT_KEYS: [&str; 2] = ["API_TIMEOUT_MS", "CLAUDE_STREAM_IDLE_TIMEOUT_MS"];

/// 网关兼容选项 → Claude Code 的 env：(键, 开着时的值)。超时没设时不动用户自己的（它也可能是用户的全局偏好）
pub(crate) fn claude_compat_env(c: &GatewayCompat) -> [(&'static str, Option<String>); 4] {
    let timeout = c.timeout_ms().map(|ms| ms.to_string());
    [
        (CLAUDE_TIMEOUT_KEYS[0], timeout.clone()),
        (CLAUDE_TIMEOUT_KEYS[1], timeout),
        ("CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS", c.no_experimental_betas.then(|| "1".to_string())),
        ("CLAUDE_CODE_DISABLE_THINKING", c.no_thinking.then(|| "1".to_string())),
    ]
}

/// Qwen 开始回复后多久没动静就断（默认 4 分钟）
pub(crate) fn qwen_stream_timeout_env(c: &GatewayCompat) -> Option<(String, String)> {
    c.timeout_ms().map(|ms| ("QWEN_STREAM_IDLE_TIMEOUT_MS".into(), ms.to_string()))
}

/// Qwen 模型条目 `generationConfig` 里等第一个字节的上限（默认 2 分钟）
pub(crate) fn qwen_entry_timeout(generation_config: &mut Map<String, Value>, c: &GatewayCompat) {
    if let Some(ms) = c.timeout_ms() {
        generation_config.insert("timeout".into(), json!(ms));
    }
}

/// OpenCode provider options：等响应头、两段输出之间的上限（默认各 5 分钟）。不写 `timeout`，那是整个请求的总时长
pub(crate) fn opencode_timeout_options(options: &mut Map<String, Value>, c: &GatewayCompat) {
    if let Some(ms) = c.timeout_ms() {
        for k in ["headerTimeout", "chunkTimeout"] {
            options.insert(k.into(), json!(ms));
        }
    }
}
