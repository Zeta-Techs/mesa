//! 思考档按档超时查表、流式思考进度与限流遥测解析、引擎层无头续聊参数构造（独立体验批，2026-12-14）。
//!
//! 挂载在 `ai.rs` 下作为 `pub(crate) mod ai_effort`，统一为无头问答、项目只读巡检、
//! 项目助手持久会话与多栏协作提供按档位自适应的超时预算，避免 `xhigh`/`max` 深度思考被 240s 误杀。

use serde::{Deserialize, Serialize};
use std::time::Duration;

/// 按思考档位查得的无头调用超时预算。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct EffortTimeouts {
    /// 流式有进展时的总时长护栏
    pub total_cap: Duration,
    /// 流式无新输出时的静默看门狗窗口
    pub idle_cap: Duration,
    /// 非流式一次性调用的总超时
    pub non_streaming_cap: Duration,
}

/// 归一化思考档名（小写去空格），兼容 `extra` / `extra_high` 别名。
pub(crate) fn normalize_effort_tier(raw: Option<&str>) -> Option<&'static str> {
    let s = raw?.trim().to_ascii_lowercase();
    match s.as_str() {
        "none" => Some("none"),
        "minimal" => Some("minimal"),
        "low" => Some("low"),
        "medium" => Some("medium"),
        "high" => Some("high"),
        "xhigh" | "extra" | "extra_high" => Some("xhigh"),
        "max" => Some("max"),
        "ultra" => Some("ultra"),
        _ => None,
    }
}

/// 按思考档查表返回超时预算：`is_inspect` 区分需要读文件/跑只读工具的深度巡检与轻问答。
/// - `low`/`minimal`/`none`：保持原有 120s/240s 快速失败；
/// - `high`：允许 8 分钟静默思考与 25 分钟总长；
/// - `xhigh`：允许 10 分钟静默思考与 35 分钟总长（不再被 240s 掐断）；
/// - `max`/`ultra`：允许 15 分钟静默思考与 45 分钟总长。
pub(crate) fn timeouts_for_effort(effort: Option<&str>, is_inspect: bool) -> EffortTimeouts {
    match (normalize_effort_tier(effort), is_inspect) {
        (Some("none" | "minimal" | "low"), false) => EffortTimeouts {
            total_cap: Duration::from_secs(600),
            idle_cap: Duration::from_secs(120),
            non_streaming_cap: Duration::from_secs(120),
        },
        (Some("none" | "minimal" | "low"), true) => EffortTimeouts {
            total_cap: Duration::from_secs(600),
            idle_cap: Duration::from_secs(240),
            non_streaming_cap: Duration::from_secs(240),
        },
        (Some("medium") | None, false) => EffortTimeouts {
            total_cap: Duration::from_secs(600),
            idle_cap: Duration::from_secs(180),
            non_streaming_cap: Duration::from_secs(180),
        },
        (Some("medium") | None, true) => EffortTimeouts {
            total_cap: Duration::from_secs(900),
            idle_cap: Duration::from_secs(300),
            non_streaming_cap: Duration::from_secs(300),
        },
        (Some("high"), false) => EffortTimeouts {
            total_cap: Duration::from_secs(1200),
            idle_cap: Duration::from_secs(360),
            non_streaming_cap: Duration::from_secs(360),
        },
        (Some("high"), true) => EffortTimeouts {
            total_cap: Duration::from_secs(1500),
            idle_cap: Duration::from_secs(480),
            non_streaming_cap: Duration::from_secs(600),
        },
        (Some("xhigh"), false) => EffortTimeouts {
            total_cap: Duration::from_secs(1800),
            idle_cap: Duration::from_secs(480),
            non_streaming_cap: Duration::from_secs(600),
        },
        (Some("xhigh"), true) => EffortTimeouts {
            total_cap: Duration::from_secs(2100),
            idle_cap: Duration::from_secs(600),
            non_streaming_cap: Duration::from_secs(900),
        },
        (Some("max" | "ultra"), false) => EffortTimeouts {
            total_cap: Duration::from_secs(2400),
            idle_cap: Duration::from_secs(600),
            non_streaming_cap: Duration::from_secs(900),
        },
        (Some("max" | "ultra"), true) => EffortTimeouts {
            total_cap: Duration::from_secs(2700),
            idle_cap: Duration::from_secs(900),
            non_streaming_cap: Duration::from_secs(1200),
        },
        // 兜底（不应触发，因为 normalize_effort_tier 已穷举）
        (_, false) => EffortTimeouts {
            total_cap: Duration::from_secs(600),
            idle_cap: Duration::from_secs(180),
            non_streaming_cap: Duration::from_secs(180),
        },
        (_, true) => EffortTimeouts {
            total_cap: Duration::from_secs(900),
            idle_cap: Duration::from_secs(300),
            non_streaming_cap: Duration::from_secs(300),
        },
    }
}

/// 流式输出中捕获的额度 / 限流信号（供界面角标与受控恢复票据消费）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StreamRateLimit {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub utilization_pct: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// 思考 token 增量或绝对计数值。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ThinkingTokenUpdate {
    /// 增量估算（如 thinking_delta 文本片）
    Delta(u64),
    /// 服务端上报的当前累计思考 token
    Absolute(u64),
}

fn estimate_tokens_from_text(text: &str) -> u64 {
    let chars = text.chars().count() as u64;
    if chars == 0 {
        return 0;
    }
    // 中英混排按约 3 字符 ≈ 1 token 保守折算，至少记 1
    chars.div_ceil(3)
}

/// 从各家流式 JSON 事件中提取思考进度 token（支持 Claude `stream-json` 与 Codex `--json`）。
pub(crate) fn extract_thinking_tokens(v: &serde_json::Value) -> Option<ThinkingTokenUpdate> {
    let kind = v.get("type").and_then(|t| t.as_str()).unwrap_or("");
    match kind {
        "stream_event" => {
            let ev = v.get("event")?;
            match ev.get("type").and_then(|t| t.as_str()) {
                Some("content_block_delta") => {
                    let delta = ev.get("delta")?;
                    if delta.get("type").and_then(|t| t.as_str()) == Some("thinking_delta") {
                        let chunk = delta
                            .get("thinking")
                            .or_else(|| delta.get("text"))
                            .and_then(|t| t.as_str())
                            .unwrap_or("");
                        let est = estimate_tokens_from_text(chunk);
                        if est > 0 {
                            return Some(ThinkingTokenUpdate::Delta(est));
                        }
                    }
                    None
                }
                Some("message_delta") => {
                    let usage = ev.get("usage")?;
                    if let Some(n) = usage
                        .get("thinking_tokens")
                        .or_else(|| usage.get("reasoning_tokens"))
                        .and_then(|x| x.as_u64())
                        .filter(|&n| n > 0)
                    {
                        return Some(ThinkingTokenUpdate::Absolute(n));
                    }
                    None
                }
                _ => None,
            }
        }
        "assistant" => {
            if let Some(n) = v
                .get("message")
                .and_then(|m| m.get("usage"))
                .and_then(|u| u.get("thinking_tokens").or_else(|| u.get("reasoning_tokens")))
                .and_then(|x| x.as_u64())
                .filter(|&n| n > 0)
            {
                return Some(ThinkingTokenUpdate::Absolute(n));
            }
            None
        }
        "item.completed" | "item.updated" => {
            let item = v.get("item")?;
            if item.get("type").and_then(|t| t.as_str()) == Some("reasoning") {
                if let Some(n) = item.get("reasoning_tokens").and_then(|x| x.as_u64()).filter(|&n| n > 0) {
                    return Some(ThinkingTokenUpdate::Absolute(n));
                }
                let text = item.get("text").and_then(|t| t.as_str()).unwrap_or("");
                let est = estimate_tokens_from_text(text);
                if est > 0 {
                    return Some(ThinkingTokenUpdate::Delta(est));
                }
            }
            None
        }
        "turn.completed" | "result" => {
            let usage = v.get("usage")?;
            let n = usage
                .get("reasoning_tokens")
                .or_else(|| usage.get("thinking_tokens"))
                .or_else(|| {
                    usage
                        .get("output_tokens_details")
                        .and_then(|d| d.get("reasoning_tokens"))
                })
                .and_then(|x| x.as_u64())
                .filter(|&n| n > 0)?;
            Some(ThinkingTokenUpdate::Absolute(n))
        }
        _ => {
            let n = v
                .get("thinking_tokens")
                .or_else(|| v.get("thinkingTokens"))
                .or_else(|| v.get("reasoning_tokens"))
                .and_then(|x| x.as_u64())
                .filter(|&n| n > 0)?;
            Some(ThinkingTokenUpdate::Absolute(n))
        }
    }
}

/// 把累计思考 token 格式化为简洁可读的中文实时进度提示。
pub(crate) fn format_thinking_step(tokens: u64) -> String {
    if tokens >= 10_000 {
        format!("正在深度思考（约 {:.1} 万 tokens）", tokens as f64 / 10_000.0)
    } else if tokens >= 1_000 {
        format!("正在深度思考（约 {} tokens）", (tokens / 100) * 100)
    } else {
        format!("正在思考（约 {} tokens）", tokens.max(1))
    }
}

/// 从 Claude `rate_limit_event` 或 Codex / 通用限流事件中提取额度水位与重置时间。
pub(crate) fn extract_rate_limit_event(v: &serde_json::Value) -> Option<StreamRateLimit> {
    let kind = v.get("type").and_then(|t| t.as_str()).unwrap_or("");
    if kind == "rate_limit_event" {
        let info = v.get("rate_limit_info").or_else(|| v.get("rateLimitInfo")).unwrap_or(v);
        let status = info
            .get("status")
            .and_then(|x| x.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let resets_at = info
            .get("resetsAt")
            .or_else(|| info.get("resets_at"))
            .and_then(|x| {
                x.as_str()
                    .map(|s| s.trim().to_string())
                    .or_else(|| x.as_i64().map(|ts| ts.to_string()))
            })
            .filter(|s| !s.is_empty());
        let utilization_pct = info
            .get("utilization")
            .or_else(|| info.get("utilization_pct"))
            .or_else(|| info.get("utilizationPct"))
            .and_then(|x| x.as_f64())
            .map(|u| if u <= 1.0 && u >= 0.0 { (u * 1000.0).round() / 10.0 } else { u });
        let reason = info
            .get("overageDisabledReason")
            .or_else(|| info.get("overageStatus"))
            .or_else(|| info.get("rateLimitType"))
            .and_then(|x| x.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        if status.is_some() || resets_at.is_some() || utilization_pct.is_some() || reason.is_some() {
            return Some(StreamRateLimit {
                status,
                resets_at,
                utilization_pct,
                reason,
            });
        }
        return None;
    }

    if matches!(kind, "error" | "turn.failed") {
        let msg = v
            .get("message")
            .or_else(|| v.get("error").and_then(|e| e.get("message")))
            .or_else(|| v.get("error"))
            .and_then(|x| x.as_str())
            .unwrap_or("");
        let low = msg.to_ascii_lowercase();
        if low.contains("rate limit")
            || low.contains("usage limit")
            || low.contains("too many requests")
            || low.contains("429")
        {
            let resets_at = extract_try_again_hint(msg);
            return Some(StreamRateLimit {
                status: Some("rejected".into()),
                resets_at,
                utilization_pct: Some(100.0),
                reason: Some(msg.chars().take(160).collect()),
            });
        }
    }
    None
}

fn extract_try_again_hint(msg: &str) -> Option<String> {
    let low = msg.to_ascii_lowercase();
    for marker in ["try again at ", "resets at ", "reset at "] {
        if let Some(pos) = low.find(marker) {
            let tail = msg[pos + marker.len()..].trim();
            let piece: String = tail
                .chars()
                .take_while(|c| *c != '.' && *c != '\n' && *c != ';')
                .collect();
            let clean = piece.trim();
            if !clean.is_empty() && clean.len() <= 64 {
                return Some(clean.to_string());
            }
        }
    }
    None
}

/// 引擎层无头续聊参数构造器：校验 `session_id` 合法性（防参数注入），输出对应 CLI 的续聊参数前缀。
pub(crate) fn headless_resume_args(agent: &str, session_id: &str) -> Result<Vec<String>, String> {
    let sid = session_id.trim();
    if sid.is_empty()
        || sid.len() > 128
        || sid.starts_with('-')
        || !sid
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':'))
    {
        return Err("无头续聊会话编号格式不合法".into());
    }
    match agent {
        "claude-code" => Ok(vec!["--resume".into(), sid.to_string()]),
        "codex" => Ok(vec![
            "exec".into(),
            "resume".into(),
            "--skip-git-repo-check".into(),
            sid.to_string(),
        ]),
        "kimi" => Ok(vec!["--session".into(), sid.to_string()]),
        other => Err(format!("{other} 暂不支持无头引擎级会话续聊")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn effort_timeout_table_scales_cleanly_for_xhigh_and_max() {
        let low = timeouts_for_effort(Some("low"), true);
        let high = timeouts_for_effort(Some("high"), true);
        let xhigh = timeouts_for_effort(Some("xhigh"), true);
        let max = timeouts_for_effort(Some("max"), true);

        assert_eq!(low.idle_cap.as_secs(), 240);
        assert!(high.idle_cap.as_secs() >= 480);
        assert!(xhigh.idle_cap.as_secs() >= 600, "xhigh 不得在 240s 被误杀");
        assert!(xhigh.non_streaming_cap.as_secs() >= 900);
        assert!(max.idle_cap.as_secs() >= 900);
        assert!(max.total_cap.as_secs() >= 2700);
        assert_eq!(normalize_effort_tier(Some("MAX")), Some("max"));
        assert_eq!(normalize_effort_tier(Some("extra_high")), Some("xhigh"));
    }

    #[test]
    fn parses_claude_and_codex_thinking_tokens_and_rate_limit_events() {
        let thinking_ev = serde_json::json!({
            "type": "stream_event",
            "event": {
                "type": "content_block_delta",
                "delta": { "type": "thinking_delta", "thinking": "Checking pseudopotential cutoff and spin polarization for VN slab." }
            }
        });
        assert!(matches!(
            extract_thinking_tokens(&thinking_ev),
            Some(ThinkingTokenUpdate::Delta(n)) if n >= 15
        ));

        let codex_done = serde_json::json!({
            "type": "turn.completed",
            "usage": { "output_tokens_details": { "reasoning_tokens": 18400 } }
        });
        assert_eq!(
            extract_thinking_tokens(&codex_done),
            Some(ThinkingTokenUpdate::Absolute(18400))
        );
        assert_eq!(format_thinking_step(18400), "正在深度思考（约 1.8 万 tokens）");

        let claude_rl = serde_json::json!({
            "type": "rate_limit_event",
            "rate_limit_info": {
                "status": "allowed_warning",
                "resetsAt": 1765700000,
                "utilization": 0.82,
                "rateLimitType": "seven_day"
            }
        });
        let rl = extract_rate_limit_event(&claude_rl).expect("claude rate limit parsed");
        assert_eq!(rl.status.as_deref(), Some("allowed_warning"));
        assert_eq!(rl.utilization_pct, Some(82.0));
        assert_eq!(rl.resets_at.as_deref(), Some("1765700000"));

        let codex_rl = serde_json::json!({
            "type": "error",
            "message": "You have hit your usage limit. Please try again at 2:11 PM."
        });
        let rl2 = extract_rate_limit_event(&codex_rl).expect("codex rate limit parsed");
        assert_eq!(rl2.status.as_deref(), Some("rejected"));
        assert_eq!(rl2.resets_at.as_deref(), Some("2:11 PM"));
    }

    #[test]
    fn headless_resume_args_validates_session_id_and_blocks_flag_injection() {
        assert_eq!(
            headless_resume_args("claude-code", "01a25f67-37a8").unwrap(),
            vec!["--resume", "01a25f67-37a8"]
        );
        assert_eq!(
            headless_resume_args("codex", "01a25f67-37a8").unwrap(),
            vec!["exec", "resume", "--skip-git-repo-check", "01a25f67-37a8"]
        );
        assert!(headless_resume_args("claude-code", "--dangerously-skip-permissions").is_err());
        assert!(headless_resume_args("claude-code", "bad id with spaces").is_err());
        assert!(headless_resume_args("unknown-cli", "valid-id").is_err());
    }
}
