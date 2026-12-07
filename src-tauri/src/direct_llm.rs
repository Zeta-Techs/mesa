//! 原生直连网关 LLM 引擎：跳过外部 CLI 冷启动，直接复用长连接池与四大标准协议
//! （OpenAI Chat Completions / Anthropic Messages / OpenAI Responses / Gemini generateContent）
//! 对话、流式出字、传递图片与工具调用，并精准提取 token 用量入账。
//!
//! 合规边界：
//! - 仅面向用户自行配置的 API 密钥 / 中转网关（`AccountType::Api` 或 `gw:<gateway_id>`）；
//! - 官方订阅账号（`AccountType::Official`）、编程套餐端点（`is_coding_plan_url`）与专有协议（Cursor）
//!   绝不走这里，必须回落至未修改的官方 CLI。

use crate::gateway_store::Slot;
use crate::profiles::{AccountType, Gateway, Profile};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::{mpsc, OnceLock};
use std::time::{Duration, Instant};

/// 设置页「直连网关」条目的 ID 前缀（与普通绑定 `profile.id` 共存，向后兼容）
pub const DIRECT_GATEWAY_PREFIX: &str = "gw:";

pub(crate) fn parse_direct_gateway_id(id: &str) -> Option<&str> {
    id.trim()
        .strip_prefix(DIRECT_GATEWAY_PREFIX)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

#[allow(dead_code)]
pub(crate) fn make_direct_gateway_id(gw_id: &str) -> String {
    format!("{DIRECT_GATEWAY_PREFIX}{}", gw_id.trim())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WireKind {
    OpenAiChat,
    AnthropicMessages,
    OpenAiResponses,
    GeminiGenerate,
}

#[derive(Debug, Clone)]
pub(crate) struct DirectTarget {
    /// 来源 id（profile.id 或 gw:<gateway_id>）
    pub source_id: String,
    /// 展示名（用于状态栏 / 侧边答复标注）
    pub display_name: String,
    /// 记账归属 agent（保留原绑定 agent，纯网关直连记 "direct-api"）
    pub usage_agent: String,
    /// 所属网关 id（用于查询视觉能力 / 消费护栏）
    #[allow(dead_code)]
    pub gateway_id: Option<String>,
    pub wire: WireKind,
    pub base_url: String,
    pub model: String,
    pub api_key: Option<String>,
    pub no_auth: bool,
    pub anthropic_bearer: bool,
    pub headers: Vec<(String, String)>,
    pub temperature: Option<f64>,
    pub top_p: Option<f64>,
    pub max_output_tokens: Option<u64>,
    /// 经过轻任务降档后的有效思考档；None = 不发送思考参数
    pub reasoning_effort: Option<String>,
    pub timeout_secs: Option<u64>,
    pub supports_images: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Role {
    User,
    Assistant,
    Tool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(crate) enum ContentPart {
    Text {
        text: String,
    },
    Image {
        mime_type: String,
        base64_data: String,
    },
    ToolUse {
        id: String,
        name: String,
        input: Value,
    },
    ToolResult {
        tool_use_id: String,
        name: String,
        content: String,
        #[serde(default)]
        is_error: bool,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct LlmMessage {
    pub role: Role,
    pub parts: Vec<ContentPart>,
}

impl LlmMessage {
    pub(crate) fn user_text(text: impl Into<String>) -> Self {
        Self {
            role: Role::User,
            parts: vec![ContentPart::Text { text: text.into() }],
        }
    }

    pub(crate) fn assistant_text(text: impl Into<String>) -> Self {
        Self {
            role: Role::Assistant,
            parts: vec![ContentPart::Text { text: text.into() }],
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct ToolDef {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
}

#[derive(Debug, Clone)]
pub(crate) struct LlmRequest {
    pub system: Option<String>,
    pub messages: Vec<LlmMessage>,
    pub tools: Vec<ToolDef>,
    pub stream: bool,
    pub max_tokens_override: Option<u64>,
    pub total_timeout: Duration,
    pub idle_timeout: Duration,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct LlmUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
}

impl LlmUsage {
    pub(crate) fn add(&mut self, other: &LlmUsage) {
        self.input_tokens = self.input_tokens.saturating_add(other.input_tokens);
        self.output_tokens = self.output_tokens.saturating_add(other.output_tokens);
        self.cache_read_tokens = self.cache_read_tokens.saturating_add(other.cache_read_tokens);
        self.cache_write_tokens = self.cache_write_tokens.saturating_add(other.cache_write_tokens);
    }

    pub(crate) fn total(&self) -> u64 {
        self.input_tokens + self.output_tokens + self.cache_read_tokens + self.cache_write_tokens
    }

    pub(crate) fn to_usage_events(&self, model: &str, day: &str) -> Vec<crate::usage::UsageEvent> {
        if self.total() == 0 {
            return Vec::new();
        }
        vec![crate::usage::UsageEvent {
            day: day.to_string(),
            model: model.to_string(),
            input: self.input_tokens,
            output: self.output_tokens,
            cache_read: self.cache_read_tokens,
            cache_write: self.cache_write_tokens,
            ..Default::default()
        }]
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ToolCall {
    pub id: String,
    pub name: String,
    pub input: Value,
}

#[derive(Debug, Clone)]
pub(crate) struct LlmResponse {
    pub text: String,
    pub tool_calls: Vec<ToolCall>,
    pub usage: LlmUsage,
    pub model: String,
    #[allow(dead_code)]
    pub stop_reason: Option<String>,
}

/// 轻推理 / 速答内置功能（翻译、起名、摘要、提交信息、雷达解读、起草专家）：
/// 自动压低思考强度，避免为了起十个字标题或翻两句话消耗大量推理时间。
pub(crate) fn is_light_fn(fn_key: Option<&str>) -> bool {
    matches!(
        fn_key,
        Some("translate" | "summarize" | "commit" | "watch-explain" | "expert-draft")
    )
}

/// 解析本次请求的有效思考档：
/// - 显式传了 `effort_override` 时采用它（`off` 归一为 `none`）；
/// - 轻任务且原本配置了中高思考档时，OpenAI / Responses 降到 `low`，Anthropic / Gemini 不开思考块；
/// - 原本未配置思考档的不主动加字段，避免不支持思考参数的模型/网关返回 400。
pub(crate) fn effective_reasoning_effort(
    wire: WireKind,
    configured: Option<&str>,
    effort_override: Option<&str>,
    light_task: bool,
) -> Option<String> {
    let normalize = |raw: &str| -> Option<String> {
        let t = raw.trim().to_ascii_lowercase();
        if t.is_empty() || t == "default" {
            None
        } else if t == "off" {
            Some("none".to_string())
        } else {
            Some(t)
        }
    };
    if let Some(ov) = effort_override.and_then(normalize) {
        return Some(ov);
    }
    let cfg = configured.and_then(normalize)?;
    if light_task {
        return match wire {
            WireKind::AnthropicMessages | WireKind::GeminiGenerate => None,
            WireKind::OpenAiChat | WireKind::OpenAiResponses => {
                if cfg == "none" || cfg == "minimal" || cfg == "low" {
                    Some(cfg)
                } else {
                    Some("low".to_string())
                }
            }
        };
    }
    Some(cfg)
}

fn wire_for_profile(profile: &Profile) -> Option<WireKind> {
    match profile.agent.as_str() {
        "cursor" => None,
        "claude-code" => Some(WireKind::AnthropicMessages),
        "gemini" | "agy" => Some(WireKind::GeminiGenerate),
        "codex" => Some(WireKind::OpenAiResponses),
        "qwen" | "kimi" if profile.protocol.as_deref() == Some("anthropic") => {
            Some(WireKind::AnthropicMessages)
        }
        "grok" if profile.api_backend.as_deref() == Some("messages") => {
            Some(WireKind::AnthropicMessages)
        }
        "grok" if profile.api_backend.as_deref() == Some("responses") => {
            Some(WireKind::OpenAiResponses)
        }
        _ => Some(WireKind::OpenAiChat),
    }
}

fn default_base_for_profile(profile: &Profile, wire: WireKind) -> &'static str {
    match wire {
        WireKind::OpenAiChat if profile.agent == "codebuddy" => "https://www.codebuddy.ai/v2",
        WireKind::AnthropicMessages => "https://api.anthropic.com/v1",
        WireKind::GeminiGenerate => "https://generativelanguage.googleapis.com/v1beta",
        WireKind::OpenAiChat if profile.agent == "kimi" => "https://api.moonshot.cn/v1",
        WireKind::OpenAiChat if profile.agent == "grok" => "https://api.x.ai/v1",
        WireKind::OpenAiChat | WireKind::OpenAiResponses => "https://api.openai.com/v1",
    }
}

fn resolve_headers(
    header_env: &BTreeMap<String, String>,
    extra_env: Option<&std::collections::HashMap<String, String>>,
) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for (header, env_name) in header_env {
        let val = extra_env
            .and_then(|m| m.get(env_name))
            .cloned()
            .or_else(|| std::env::var(env_name).ok());
        if let Some(v) = val.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
            out.push((header.clone(), v));
        }
    }
    out
}

/// 判断一条 Profile 是否满足直连条件（纯同步校验，不发网络请求）：
/// 官方订阅账号、编程套餐、Cursor 专有协议、自定义 CLI extra_args 一律返回 `Ok(None)` 回落 CLI。
pub(crate) fn target_from_profile(
    profile: &Profile,
    selected_model: Option<&str>,
    effort_override: Option<&str>,
    light_task: bool,
) -> Result<Option<DirectTarget>, String> {
    if profile.account_type == AccountType::Official {
        return Ok(None);
    }
    if profile
        .base_url
        .as_deref()
        .is_some_and(crate::subscription_quota::is_coding_plan_url)
    {
        return Ok(None);
    }
    if !profile.runtime_overrides.extra_args.is_empty() {
        return Ok(None);
    }
    let Some(wire) = wire_for_profile(profile) else {
        return Ok(None);
    };
    let Some(model) = selected_model
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            profile
                .models
                .iter()
                .map(|m| m.trim())
                .find(|m| !m.is_empty())
                .map(str::to_string)
        })
    else {
        return Ok(None);
    };
    let api_key = if profile.no_auth {
        None
    } else {
        crate::profiles::get_key_for_profile(profile)?
            .map(|k| k.trim().to_string())
            .filter(|k| !k.is_empty())
    };
    if api_key.is_none() && !profile.no_auth {
        return Ok(None);
    }
    if let Some(reason) = crate::gateway_balance::check_spend_guard(profile) {
        return Err(reason);
    }
    let mut prof = profile.clone();
    crate::combo::apply_to_profile(&mut prof, Some(&model));
    let base_url = prof
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| default_base_for_profile(&prof, wire))
        .to_string();
    let effort = effective_reasoning_effort(
        wire,
        prof.request_policy.reasoning_effort.as_deref(),
        effort_override,
        light_task,
    );
    let headers = resolve_headers(&prof.request_policy.header_env, Some(&prof.extra_env));
    let supports_images =
        crate::model_registry::model_supports_vision_for(&model, prof.gateway_id.as_deref());
    Ok(Some(DirectTarget {
        source_id: prof.id.clone(),
        display_name: prof.name.clone(),
        usage_agent: prof.agent.clone(),
        gateway_id: prof.gateway_id.clone(),
        wire,
        base_url,
        model,
        api_key,
        no_auth: prof.no_auth,
        anthropic_bearer: matches!(prof.agent.as_str(), "claude-code" | "grok"),
        headers,
        temperature: prof.request_policy.temperature,
        top_p: prof.request_policy.top_p,
        max_output_tokens: prof.request_policy.max_output_tokens,
        reasoning_effort: effort,
        timeout_secs: prof.request_policy.compat.timeout_secs.map(u64::from),
        supports_images,
    }))
}

/// 为直连网关挑选最适配该模型的协议槽与地址
pub(crate) fn pick_gateway_slot_for_model(gw: &Gateway, model: &str) -> Option<(WireKind, String)> {
    let slot_to_wire = |slot: Slot| -> Option<(WireKind, String)> {
        let url = crate::gateway_store::slot_url(&gw.slots, slot)?;
        if crate::subscription_quota::is_coding_plan_url(url) {
            return None;
        }
        let wire = match slot {
            Slot::Openai => WireKind::OpenAiChat,
            Slot::Anthropic => WireKind::AnthropicMessages,
            Slot::Responses => WireKind::OpenAiResponses,
            Slot::Gemini => WireKind::GeminiGenerate,
            Slot::Cursor => return None,
        };
        Some((wire, url.to_string()))
    };
    if let Some(m) = gw.models.iter().find(|m| m.id == model) {
        if let Some(slot_str) = m.catalog_slot.as_deref() {
            if let Some(slot) = Slot::from_str(slot_str) {
                if let Some(hit) = slot_to_wire(slot) {
                    return Some(hit);
                }
            }
        }
    }
    let low = model.to_ascii_lowercase();
    let order: &[Slot] = if low.contains("claude") {
        &[Slot::Anthropic, Slot::Openai, Slot::Responses, Slot::Gemini]
    } else if low.contains("gemini") {
        &[Slot::Gemini, Slot::Openai, Slot::Responses, Slot::Anthropic]
    } else if low.contains("codex") || low.starts_with("o1") || low.starts_with("o3") || low.starts_with("o4") {
        &[Slot::Openai, Slot::Responses, Slot::Anthropic, Slot::Gemini]
    } else {
        &[Slot::Openai, Slot::Anthropic, Slot::Responses, Slot::Gemini]
    };
    order.iter().copied().find_map(slot_to_wire)
}

/// 根据 `Gateway` 构造直连目标（供 `gw:<gateway_id>` 选型使用）
pub(crate) fn target_from_gateway(
    gw: &Gateway,
    selected_model: Option<&str>,
    effort_override: Option<&str>,
    light_task: bool,
) -> Result<DirectTarget, String> {
    let model = selected_model
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            gw.models
                .iter()
                .find(|m| {
                    !m.id.trim().is_empty()
                        && m.status != "stale"
                        && crate::image_gen::model_kind(&m.id) == crate::image_gen::ModelKind::Chat
                })
                .or_else(|| gw.models.iter().find(|m| !m.id.trim().is_empty()))
                .map(|m| m.id.clone())
        })
        .ok_or_else(|| format!("网关「{}」还没有可用的对话模型", gw.name))?;

    let (wire, base_url) = pick_gateway_slot_for_model(gw, &model).ok_or_else(|| {
        format!(
            "网关「{}」没有可用于直连的协议地址（编程套餐或 Cursor 专有协议不可直连）",
            gw.name
        )
    })?;

    let api_key = if gw.no_auth {
        None
    } else {
        crate::profiles::get_key(&gw.id)?
            .map(|k| k.trim().to_string())
            .filter(|k| !k.is_empty())
    };
    if api_key.is_none() && !gw.no_auth {
        return Err(format!("网关「{}」未保存 API 密钥，请先到连接页填写", gw.name));
    }
    if let Some(reason) = crate::gateway_balance::check_gateway_spend_guard(&gw.id, &gw.name) {
        return Err(reason);
    }

    let gm = gw.models.iter().find(|m| m.id == model);
    let effort = effective_reasoning_effort(
        wire,
        gm.and_then(|m| m.reasoning_effort.as_deref()),
        effort_override,
        light_task,
    );
    let headers = resolve_headers(&gw.header_env, None);
    let supports_images = crate::model_registry::model_supports_vision_for(&model, Some(&gw.id));

    Ok(DirectTarget {
        source_id: make_direct_gateway_id(&gw.id),
        display_name: gw.name.clone(),
        usage_agent: "direct-api".into(),
        gateway_id: Some(gw.id.clone()),
        wire,
        base_url,
        model,
        api_key,
        no_auth: gw.no_auth,
        anthropic_bearer: false,
        headers,
        temperature: gm.and_then(|m| m.temperature),
        top_p: gm.and_then(|m| m.top_p),
        max_output_tokens: gm.and_then(|m| m.max_output_tokens),
        reasoning_effort: effort,
        timeout_secs: gw.compat.timeout_secs.map(u64::from),
        supports_images,
    })
}

/// 解析 `gw:<gateway_id>` 为直连目标（按 id 读取网关库）
pub(crate) fn resolve_direct_gateway_target(
    raw_id: &str,
    selected_model: Option<&str>,
    effort_override: Option<&str>,
    light_task: bool,
) -> Result<Option<DirectTarget>, String> {
    let Some(gw_id) = parse_direct_gateway_id(raw_id) else {
        return Ok(None);
    };
    let gateways = crate::profiles::ProfileStore::existing()
        .and_then(|s| s.list_gateways().ok())
        .unwrap_or_default();
    let gw = gateways
        .iter()
        .find(|g| g.id == gw_id)
        .ok_or_else(|| format!("直连网关不存在: {gw_id}（请到设置页重选内置 AI 模型）"))?;
    target_from_gateway(gw, selected_model, effort_override, light_task).map(Some)
}

// ===== URL 与协议请求体构造 =====

pub(crate) fn build_endpoint_url(
    base: &str,
    wire: WireKind,
    model: &str,
    stream: bool,
) -> Result<String, String> {
    let mut url = reqwest::Url::parse(base.trim()).map_err(|e| format!("API 地址格式错误: {e}"))?;
    let path = url.path().trim_end_matches('/').to_string();
    match wire {
        WireKind::OpenAiChat => {
            if !path.ends_with("/chat/completions") {
                let next = if crate::models::ends_with_version_segment(&path) || path.ends_with("/openai") {
                    format!("{path}/chat/completions")
                } else if path.is_empty() {
                    "/v1/chat/completions".to_string()
                } else {
                    format!("{path}/v1/chat/completions")
                };
                url.set_path(&next);
            }
        }
        WireKind::AnthropicMessages => {
            if !path.ends_with("/messages") {
                let next = if crate::models::ends_with_version_segment(&path) {
                    format!("{path}/messages")
                } else if path.is_empty() {
                    "/v1/messages".to_string()
                } else {
                    format!("{path}/v1/messages")
                };
                url.set_path(&next);
            }
        }
        WireKind::OpenAiResponses => {
            if !path.ends_with("/responses") {
                let next = if crate::models::ends_with_version_segment(&path) {
                    format!("{path}/responses")
                } else if path.is_empty() {
                    "/v1/responses".to_string()
                } else {
                    format!("{path}/v1/responses")
                };
                url.set_path(&next);
            }
        }
        WireKind::GeminiGenerate => {
            let action = if stream {
                "streamGenerateContent"
            } else {
                "generateContent"
            };
            let suffix = format!("models/{model}:{action}");
            let next = if crate::models::ends_with_version_segment(&path) {
                format!("{path}/{suffix}")
            } else if path.is_empty() {
                format!("/v1beta/{suffix}")
            } else {
                format!("{path}/v1beta/{suffix}")
            };
            url.set_path(&next);
            if stream {
                url.query_pairs_mut().append_pair("alt", "sse");
            }
        }
    }
    Ok(url.to_string())
}

fn sanitize_gemini_schema(v: &Value) -> Value {
    match v {
        Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (k, val) in map {
                if matches!(k.as_str(), "$schema" | "additionalProperties" | "default" | "const") {
                    continue;
                }
                out.insert(k.clone(), sanitize_gemini_schema(val));
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(sanitize_gemini_schema).collect()),
        other => other.clone(),
    }
}

pub(crate) fn build_request_body(
    target: &DirectTarget,
    req: &LlmRequest,
    include_stream_options: bool,
) -> Value {
    let effective_max = req.max_tokens_override.or(target.max_output_tokens);
    match target.wire {
        WireKind::OpenAiChat => {
            let mut msgs: Vec<Value> = Vec::new();
            if let Some(sys) = req.system.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                msgs.push(json!({ "role": "system", "content": sys }));
            }
            for m in &req.messages {
                match m.role {
                    Role::User => {
                        let has_image = m.parts.iter().any(|p| matches!(p, ContentPart::Image { .. }));
                        if !has_image {
                            let text: String = m
                                .parts
                                .iter()
                                .filter_map(|p| match p {
                                    ContentPart::Text { text } => Some(text.as_str()),
                                    _ => None,
                                })
                                .collect::<Vec<_>>()
                                .join("\n");
                            msgs.push(json!({ "role": "user", "content": text }));
                        } else {
                            let mut arr = Vec::new();
                            for p in &m.parts {
                                match p {
                                    ContentPart::Text { text } if !text.is_empty() => {
                                        arr.push(json!({ "type": "text", "text": text }));
                                    }
                                    ContentPart::Image { mime_type, base64_data } => {
                                        arr.push(json!({
                                            "type": "image_url",
                                            "image_url": { "url": format!("data:{mime_type};base64,{base64_data}") }
                                        }));
                                    }
                                    _ => {}
                                }
                            }
                            msgs.push(json!({ "role": "user", "content": arr }));
                        }
                    }
                    Role::Assistant => {
                        let mut text = String::new();
                        let mut tcs = Vec::new();
                        for p in &m.parts {
                            match p {
                                ContentPart::Text { text: t } => text.push_str(t),
                                ContentPart::ToolUse { id, name, input } => {
                                    tcs.push(json!({
                                        "id": id,
                                        "type": "function",
                                        "function": {
                                            "name": name,
                                            "arguments": serde_json::to_string(input).unwrap_or_else(|_| "{}".into())
                                        }
                                    }));
                                }
                                _ => {}
                            }
                        }
                        let mut obj = json!({ "role": "assistant" });
                        if !text.is_empty() {
                            obj["content"] = json!(text);
                        } else if tcs.is_empty() {
                            obj["content"] = json!("");
                        } else {
                            obj["content"] = Value::Null;
                        }
                        if !tcs.is_empty() {
                            obj["tool_calls"] = Value::Array(tcs);
                        }
                        msgs.push(obj);
                    }
                    Role::Tool => {
                        for p in &m.parts {
                            if let ContentPart::ToolResult { tool_use_id, content, .. } = p {
                                msgs.push(json!({
                                    "role": "tool",
                                    "tool_call_id": tool_use_id,
                                    "content": content,
                                }));
                            }
                        }
                    }
                }
            }
            let mut body = json!({
                "model": target.model,
                "messages": msgs,
                "stream": req.stream,
            });
            if req.stream && include_stream_options {
                body["stream_options"] = json!({ "include_usage": true });
            }
            if !req.tools.is_empty() {
                let tools: Vec<Value> = req
                    .tools
                    .iter()
                    .map(|t| {
                        json!({
                            "type": "function",
                            "function": {
                                "name": t.name,
                                "description": t.description,
                                "parameters": t.input_schema,
                            }
                        })
                    })
                    .collect();
                body["tools"] = Value::Array(tools);
            }
            if let Some(t) = target.temperature {
                body["temperature"] = json!(t);
            }
            if let Some(tp) = target.top_p {
                body["top_p"] = json!(tp);
            }
            if let Some(mt) = effective_max {
                body["max_tokens"] = json!(mt);
            }
            if let Some(eff) = target.reasoning_effort.as_deref() {
                body["reasoning_effort"] = json!(eff);
            }
            body
        }
        WireKind::AnthropicMessages => {
            let mut msgs: Vec<Value> = Vec::new();
            for m in &req.messages {
                let role = match m.role {
                    Role::User | Role::Tool => "user",
                    Role::Assistant => "assistant",
                };
                let mut blocks = Vec::new();
                for p in &m.parts {
                    match p {
                        ContentPart::Text { text } if !text.is_empty() => {
                            blocks.push(json!({ "type": "text", "text": text }));
                        }
                        ContentPart::Image { mime_type, base64_data } => {
                            blocks.push(json!({
                                "type": "image",
                                "source": {
                                    "type": "base64",
                                    "media_type": mime_type,
                                    "data": base64_data,
                                }
                            }));
                        }
                        ContentPart::ToolUse { id, name, input } => {
                            blocks.push(json!({
                                "type": "tool_use",
                                "id": id,
                                "name": name,
                                "input": input,
                            }));
                        }
                        ContentPart::ToolResult {
                            tool_use_id,
                            content,
                            is_error,
                            ..
                        } => {
                            let mut b = json!({
                                "type": "tool_result",
                                "tool_use_id": tool_use_id,
                                "content": content,
                            });
                            if *is_error {
                                b["is_error"] = json!(true);
                            }
                            blocks.push(b);
                        }
                        _ => {}
                    }
                }
                if blocks.is_empty() {
                    continue;
                }
                // Anthropic 要求同角色消息不得连续出现：合并到上一条同角色块
                if let Some(last) = msgs.last_mut() {
                    if last.get("role").and_then(Value::as_str) == Some(role) {
                        if let Some(arr) = last.get_mut("content").and_then(Value::as_array_mut) {
                            arr.extend(blocks);
                            continue;
                        }
                    }
                }
                msgs.push(json!({ "role": role, "content": blocks }));
            }
            let max_tokens = effective_max.unwrap_or(if req.tools.is_empty() { 4096 } else { 8192 });
            let mut body = json!({
                "model": target.model,
                "max_tokens": max_tokens,
                "messages": msgs,
                "stream": req.stream,
            });
            if let Some(sys) = req.system.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                body["system"] = json!(sys);
            }
            if !req.tools.is_empty() {
                let tools: Vec<Value> = req
                    .tools
                    .iter()
                    .map(|t| {
                        json!({
                            "name": t.name,
                            "description": t.description,
                            "input_schema": t.input_schema,
                        })
                    })
                    .collect();
                body["tools"] = Value::Array(tools);
            }
            if let Some(t) = target.temperature {
                body["temperature"] = json!(t);
            }
            if let Some(tp) = target.top_p {
                body["top_p"] = json!(tp);
            }
            body
        }
        WireKind::OpenAiResponses => {
            let mut input_items: Vec<Value> = Vec::new();
            for m in &req.messages {
                match m.role {
                    Role::User => {
                        let mut content = Vec::new();
                        for p in &m.parts {
                            match p {
                                ContentPart::Text { text } if !text.is_empty() => {
                                    content.push(json!({ "type": "input_text", "text": text }));
                                }
                                ContentPart::Image { mime_type, base64_data } => {
                                    content.push(json!({
                                        "type": "input_image",
                                        "image_url": format!("data:{mime_type};base64,{base64_data}")
                                    }));
                                }
                                _ => {}
                            }
                        }
                        if !content.is_empty() {
                            input_items.push(json!({ "role": "user", "content": content }));
                        }
                    }
                    Role::Assistant => {
                        let mut text_blocks = Vec::new();
                        let mut calls = Vec::new();
                        for p in &m.parts {
                            match p {
                                ContentPart::Text { text } if !text.is_empty() => {
                                    text_blocks.push(json!({ "type": "output_text", "text": text }));
                                }
                                ContentPart::ToolUse { id, name, input } => {
                                    calls.push(json!({
                                        "type": "function_call",
                                        "call_id": id,
                                        "name": name,
                                        "arguments": serde_json::to_string(input).unwrap_or_else(|_| "{}".into()),
                                    }));
                                }
                                _ => {}
                            }
                        }
                        if !text_blocks.is_empty() {
                            input_items.push(json!({ "role": "assistant", "content": text_blocks }));
                        }
                        input_items.extend(calls);
                    }
                    Role::Tool => {
                        for p in &m.parts {
                            if let ContentPart::ToolResult { tool_use_id, content, .. } = p {
                                input_items.push(json!({
                                    "type": "function_call_output",
                                    "call_id": tool_use_id,
                                    "output": content,
                                }));
                            }
                        }
                    }
                }
            }
            let mut body = json!({
                "model": target.model,
                "input": input_items,
                "stream": req.stream,
                "store": false,
            });
            if let Some(sys) = req.system.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                body["instructions"] = json!(sys);
            }
            if !req.tools.is_empty() {
                let tools: Vec<Value> = req
                    .tools
                    .iter()
                    .map(|t| {
                        json!({
                            "type": "function",
                            "name": t.name,
                            "description": t.description,
                            "parameters": t.input_schema,
                        })
                    })
                    .collect();
                body["tools"] = Value::Array(tools);
            }
            if let Some(t) = target.temperature {
                body["temperature"] = json!(t);
            }
            if let Some(tp) = target.top_p {
                body["top_p"] = json!(tp);
            }
            if let Some(mt) = effective_max {
                body["max_output_tokens"] = json!(mt);
            }
            if let Some(eff) = target.reasoning_effort.as_deref() {
                body["reasoning"] = json!({ "effort": eff });
            }
            body
        }
        WireKind::GeminiGenerate => {
            let mut contents: Vec<Value> = Vec::new();
            for m in &req.messages {
                let role = match m.role {
                    Role::User | Role::Tool => "user",
                    Role::Assistant => "model",
                };
                let mut parts = Vec::new();
                for p in &m.parts {
                    match p {
                        ContentPart::Text { text } if !text.is_empty() => {
                            parts.push(json!({ "text": text }));
                        }
                        ContentPart::Image { mime_type, base64_data } => {
                            parts.push(json!({
                                "inlineData": {
                                    "mimeType": mime_type,
                                    "data": base64_data,
                                }
                            }));
                        }
                        ContentPart::ToolUse { name, input, .. } => {
                            parts.push(json!({
                                "functionCall": {
                                    "name": name,
                                    "args": input,
                                }
                            }));
                        }
                        ContentPart::ToolResult { name, content, is_error, .. } => {
                            let resp = if *is_error {
                                json!({ "error": content })
                            } else {
                                json!({ "result": content })
                            };
                            parts.push(json!({
                                "functionResponse": {
                                    "name": name,
                                    "response": resp,
                                }
                            }));
                        }
                        _ => {}
                    }
                }
                if parts.is_empty() {
                    continue;
                }
                if let Some(last) = contents.last_mut() {
                    if last.get("role").and_then(Value::as_str) == Some(role) {
                        if let Some(arr) = last.get_mut("parts").and_then(Value::as_array_mut) {
                            arr.extend(parts);
                            continue;
                        }
                    }
                }
                contents.push(json!({ "role": role, "parts": parts }));
            }
            let mut body = json!({ "contents": contents });
            if let Some(sys) = req.system.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                body["systemInstruction"] = json!({ "parts": [{ "text": sys }] });
            }
            if !req.tools.is_empty() {
                let decls: Vec<Value> = req
                    .tools
                    .iter()
                    .map(|t| {
                        json!({
                            "name": t.name,
                            "description": t.description,
                            "parameters": sanitize_gemini_schema(&t.input_schema),
                        })
                    })
                    .collect();
                body["tools"] = json!([{ "functionDeclarations": decls }]);
            }
            let mut gen_cfg = serde_json::Map::new();
            if let Some(t) = target.temperature {
                gen_cfg.insert("temperature".into(), json!(t));
            }
            if let Some(tp) = target.top_p {
                gen_cfg.insert("topP".into(), json!(tp));
            }
            if let Some(mt) = effective_max {
                gen_cfg.insert("maxOutputTokens".into(), json!(mt));
            }
            if !gen_cfg.is_empty() {
                body["generationConfig"] = Value::Object(gen_cfg);
            }
            body
        }
    }
}

// ===== 响应与 SSE 流解析 =====

fn num_u64(v: &Value, key: &str) -> u64 {
    v.get(key).and_then(Value::as_u64).unwrap_or(0)
}

fn parse_json_args(raw: &str) -> Value {
    let t = raw.trim();
    if t.is_empty() {
        return json!({});
    }
    serde_json::from_str::<Value>(t).unwrap_or_else(|_| json!({}))
}

fn parse_openai_usage(u: &Value) -> LlmUsage {
    let prompt = num_u64(u, "prompt_tokens");
    let completion = num_u64(u, "completion_tokens");
    let cached = u
        .pointer("/prompt_tokens_details/cached_tokens")
        .or_else(|| u.get("cache_read_input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_write = num_u64(u, "cache_creation_input_tokens");
    LlmUsage {
        input_tokens: crate::usage::uncached_input(prompt, cached, 0),
        output_tokens: completion,
        cache_read_tokens: cached,
        cache_write_tokens: cache_write,
    }
}

fn parse_responses_usage(u: &Value) -> LlmUsage {
    let input = num_u64(u, "input_tokens");
    let output = num_u64(u, "output_tokens");
    let cached = u
        .pointer("/input_tokens_details/cached_tokens")
        .or_else(|| u.get("cached_input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    LlmUsage {
        input_tokens: crate::usage::uncached_input(input, cached, 0),
        output_tokens: output,
        cache_read_tokens: cached,
        cache_write_tokens: 0,
    }
}

fn parse_anthropic_usage(u: &Value) -> LlmUsage {
    LlmUsage {
        input_tokens: num_u64(u, "input_tokens"),
        output_tokens: num_u64(u, "output_tokens"),
        cache_read_tokens: num_u64(u, "cache_read_input_tokens"),
        cache_write_tokens: num_u64(u, "cache_creation_input_tokens"),
    }
}

fn parse_gemini_usage(u: &Value) -> LlmUsage {
    let prompt = num_u64(u, "promptTokenCount");
    let candidates = num_u64(u, "candidatesTokenCount");
    let thoughts = num_u64(u, "thoughtsTokenCount");
    let cached = num_u64(u, "cachedContentTokenCount");
    LlmUsage {
        input_tokens: crate::usage::uncached_input(prompt, cached, 0),
        output_tokens: candidates.saturating_add(thoughts),
        cache_read_tokens: cached,
        cache_write_tokens: 0,
    }
}

/// 解析非流式完整 JSON 响应
pub(crate) fn parse_non_stream_response(
    wire: WireKind,
    model: &str,
    v: &Value,
) -> Result<LlmResponse, String> {
    match wire {
        WireKind::OpenAiChat => {
            let choice = v
                .pointer("/choices/0")
                .ok_or_else(|| "网关响应缺少 choices 字段".to_string())?;
            let msg = choice.get("message").unwrap_or(&Value::Null);
            let text = match msg.get("content") {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Array(items)) => items
                    .iter()
                    .filter_map(|p| p.get("text").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join(""),
                _ => String::new(),
            };
            let mut tool_calls = Vec::new();
            if let Some(arr) = msg.get("tool_calls").and_then(Value::as_array) {
                for (i, tc) in arr.iter().enumerate() {
                    let name = tc
                        .pointer("/function/name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim();
                    if name.is_empty() {
                        continue;
                    }
                    let id = tc
                        .get("id")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .unwrap_or_else(|| format!("call_{i}"));
                    let args_str = tc
                        .pointer("/function/arguments")
                        .and_then(Value::as_str)
                        .unwrap_or("{}");
                    tool_calls.push(ToolCall {
                        id,
                        name: name.to_string(),
                        input: parse_json_args(args_str),
                    });
                }
            }
            let usage = v.get("usage").map(parse_openai_usage).unwrap_or_default();
            let resp_model = v
                .get("model")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or(model)
                .to_string();
            let stop_reason = choice
                .get("finish_reason")
                .and_then(Value::as_str)
                .map(str::to_string);
            Ok(LlmResponse {
                text,
                tool_calls,
                usage,
                model: resp_model,
                stop_reason,
            })
        }
        WireKind::AnthropicMessages => {
            let mut text = String::new();
            let mut tool_calls = Vec::new();
            if let Some(arr) = v.get("content").and_then(Value::as_array) {
                for (i, block) in arr.iter().enumerate() {
                    match block.get("type").and_then(Value::as_str) {
                        Some("text") => {
                            if let Some(t) = block.get("text").and_then(Value::as_str) {
                                text.push_str(t);
                            }
                        }
                        Some("tool_use") => {
                            let name = block.get("name").and_then(Value::as_str).unwrap_or("").trim();
                            if name.is_empty() {
                                continue;
                            }
                            let id = block
                                .get("id")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                                .map(str::to_string)
                                .unwrap_or_else(|| format!("toolu_{i}"));
                            let input = block.get("input").cloned().unwrap_or_else(|| json!({}));
                            tool_calls.push(ToolCall {
                                id,
                                name: name.to_string(),
                                input,
                            });
                        }
                        _ => {}
                    }
                }
            }
            let usage = v.get("usage").map(parse_anthropic_usage).unwrap_or_default();
            let resp_model = v
                .get("model")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or(model)
                .to_string();
            let stop_reason = v
                .get("stop_reason")
                .and_then(Value::as_str)
                .map(str::to_string);
            Ok(LlmResponse {
                text,
                tool_calls,
                usage,
                model: resp_model,
                stop_reason,
            })
        }
        WireKind::OpenAiResponses => {
            let mut text = String::new();
            let mut tool_calls = Vec::new();
            if let Some(arr) = v.get("output").and_then(Value::as_array) {
                for (i, item) in arr.iter().enumerate() {
                    match item.get("type").and_then(Value::as_str) {
                        Some("message") => {
                            if let Some(content) = item.get("content").and_then(Value::as_array) {
                                for part in content {
                                    if matches!(
                                        part.get("type").and_then(Value::as_str),
                                        Some("output_text" | "text")
                                    ) {
                                        if let Some(t) = part.get("text").and_then(Value::as_str) {
                                            text.push_str(t);
                                        }
                                    }
                                }
                            }
                        }
                        Some("function_call") => {
                            let name = item.get("name").and_then(Value::as_str).unwrap_or("").trim();
                            if name.is_empty() {
                                continue;
                            }
                            let id = item
                                .get("call_id")
                                .or_else(|| item.get("id"))
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                                .map(str::to_string)
                                .unwrap_or_else(|| format!("call_{i}"));
                            let args_str = item
                                .get("arguments")
                                .and_then(Value::as_str)
                                .unwrap_or("{}");
                            tool_calls.push(ToolCall {
                                id,
                                name: name.to_string(),
                                input: parse_json_args(args_str),
                            });
                        }
                        _ => {}
                    }
                }
            }
            if text.is_empty() {
                if let Some(ot) = v.get("output_text").and_then(Value::as_str) {
                    text.push_str(ot);
                }
            }
            let usage = v.get("usage").map(parse_responses_usage).unwrap_or_default();
            let resp_model = v
                .get("model")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or(model)
                .to_string();
            let stop_reason = v.get("status").and_then(Value::as_str).map(str::to_string);
            Ok(LlmResponse {
                text,
                tool_calls,
                usage,
                model: resp_model,
                stop_reason,
            })
        }
        WireKind::GeminiGenerate => {
            let mut text = String::new();
            let mut tool_calls = Vec::new();
            let cand = v.pointer("/candidates/0");
            if let Some(parts) = cand
                .and_then(|c| c.pointer("/content/parts"))
                .and_then(Value::as_array)
            {
                for (i, part) in parts.iter().enumerate() {
                    if part.get("thought").and_then(Value::as_bool) == Some(true) {
                        continue;
                    }
                    if let Some(t) = part.get("text").and_then(Value::as_str) {
                        text.push_str(t);
                    }
                    if let Some(fc) = part.get("functionCall") {
                        let name = fc.get("name").and_then(Value::as_str).unwrap_or("").trim();
                        if !name.is_empty() {
                            let id = fc
                                .get("id")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                                .map(str::to_string)
                                .unwrap_or_else(|| format!("gem_call_{i}"));
                            let input = fc.get("args").cloned().unwrap_or_else(|| json!({}));
                            tool_calls.push(ToolCall {
                                id,
                                name: name.to_string(),
                                input,
                            });
                        }
                    }
                }
            }
            let usage = v
                .get("usageMetadata")
                .map(parse_gemini_usage)
                .unwrap_or_default();
            let stop_reason = cand
                .and_then(|c| c.get("finishReason"))
                .and_then(Value::as_str)
                .map(str::to_string);
            Ok(LlmResponse {
                text,
                tool_calls,
                usage,
                model: model.to_string(),
                stop_reason,
            })
        }
    }
}

/// 逐行 SSE 流聚合器（兼容四大协议）
struct SseAccumulator {
    wire: WireKind,
    model: String,
    text: String,
    usage: LlmUsage,
    stop_reason: Option<String>,
    /// OpenAI Chat / Anthropic / Responses 的分段工具调用缓存
    pending_calls: BTreeMap<usize, (String, String, String)>,
    /// Responses API 的 item_id → 槽位索引
    responses_item_map: BTreeMap<String, usize>,
    /// Gemini 直接给完整 functionCall
    gemini_calls: Vec<ToolCall>,
    error: Option<String>,
}

impl SseAccumulator {
    fn new(wire: WireKind, model: &str) -> Self {
        Self {
            wire,
            model: model.to_string(),
            text: String::new(),
            usage: LlmUsage::default(),
            stop_reason: None,
            pending_calls: BTreeMap::new(),
            responses_item_map: BTreeMap::new(),
            gemini_calls: Vec::new(),
            error: None,
        }
    }

    /// 处理一条 `data: ...` 负载，返回需要推送给前端的新增文本片段
    fn feed_data(&mut self, data: &str) -> Option<String> {
        let trimmed = data.trim();
        if trimmed.is_empty() || trimmed == "[DONE]" {
            return None;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            return None;
        };
        if let Some(err) = v.get("error").filter(|e| !e.is_null()) {
            let msg = err
                .get("message")
                .and_then(Value::as_str)
                .or_else(|| err.as_str())
                .unwrap_or("网关流式返回错误");
            self.error = Some(msg.to_string());
            return None;
        }
        match self.wire {
            WireKind::OpenAiChat => {
                if let Some(m) = v.get("model").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    self.model = m.to_string();
                }
                if let Some(u) = v.get("usage").filter(|x| x.is_object()) {
                    self.usage = parse_openai_usage(u);
                }
                let Some(choice) = v.pointer("/choices/0") else {
                    return None;
                };
                if let Some(r) = choice.get("finish_reason").and_then(Value::as_str) {
                    self.stop_reason = Some(r.to_string());
                }
                let delta = choice.get("delta").unwrap_or(&Value::Null);
                if let Some(tcs) = delta.get("tool_calls").and_then(Value::as_array) {
                    for tc in tcs {
                        let idx = tc.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                        let entry = self
                            .pending_calls
                            .entry(idx)
                            .or_insert_with(|| (String::new(), String::new(), String::new()));
                        if let Some(id) = tc.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                            entry.0 = id.to_string();
                        }
                        if let Some(name) = tc.pointer("/function/name").and_then(Value::as_str) {
                            entry.1.push_str(name);
                        }
                        if let Some(args) = tc.pointer("/function/arguments").and_then(Value::as_str) {
                            entry.2.push_str(args);
                        }
                    }
                }
                if let Some(piece) = delta.get("content").and_then(Value::as_str) {
                    if !piece.is_empty() {
                        self.text.push_str(piece);
                        return Some(piece.to_string());
                    }
                }
                None
            }
            WireKind::AnthropicMessages => match v.get("type").and_then(Value::as_str) {
                Some("message_start") => {
                    if let Some(m) = v.pointer("/message/model").and_then(Value::as_str) {
                        if !m.is_empty() {
                            self.model = m.to_string();
                        }
                    }
                    if let Some(u) = v.pointer("/message/usage") {
                        let parsed = parse_anthropic_usage(u);
                        self.usage.input_tokens = parsed.input_tokens;
                        self.usage.cache_read_tokens = parsed.cache_read_tokens;
                        self.usage.cache_write_tokens = parsed.cache_write_tokens;
                        if parsed.output_tokens > 0 {
                            self.usage.output_tokens = parsed.output_tokens;
                        }
                    }
                    None
                }
                Some("content_block_start") => {
                    let idx = v.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                    if let Some(cb) = v.get("content_block") {
                        if cb.get("type").and_then(Value::as_str) == Some("tool_use") {
                            let id = cb.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                            let name = cb.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                            self.pending_calls.insert(idx, (id, name, String::new()));
                        } else if cb.get("type").and_then(Value::as_str) == Some("text") {
                            if let Some(t) = cb.get("text").and_then(Value::as_str) {
                                if !t.is_empty() {
                                    self.text.push_str(t);
                                    return Some(t.to_string());
                                }
                            }
                        }
                    }
                    None
                }
                Some("content_block_delta") => {
                    let idx = v.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                    let Some(delta) = v.get("delta") else {
                        return None;
                    };
                    match delta.get("type").and_then(Value::as_str) {
                        Some("text_delta") => {
                            let piece = delta.get("text").and_then(Value::as_str).unwrap_or("");
                            if !piece.is_empty() {
                                self.text.push_str(piece);
                                return Some(piece.to_string());
                            }
                            None
                        }
                        Some("input_json_delta") => {
                            if let Some(partial) = delta.get("partial_json").and_then(Value::as_str) {
                                if let Some(entry) = self.pending_calls.get_mut(&idx) {
                                    entry.2.push_str(partial);
                                }
                            }
                            None
                        }
                        _ => None,
                    }
                }
                Some("message_delta") => {
                    if let Some(r) = v.pointer("/delta/stop_reason").and_then(Value::as_str) {
                        self.stop_reason = Some(r.to_string());
                    }
                    if let Some(u) = v.get("usage") {
                        let out = num_u64(u, "output_tokens");
                        if out > 0 {
                            self.usage.output_tokens = out;
                        }
                    }
                    None
                }
                _ => None,
            },
            WireKind::OpenAiResponses => match v.get("type").and_then(Value::as_str) {
                Some("response.output_text.delta") => {
                    let piece = v.get("delta").and_then(Value::as_str).unwrap_or("");
                    if !piece.is_empty() {
                        self.text.push_str(piece);
                        return Some(piece.to_string());
                    }
                    None
                }
                Some("response.output_item.added") => {
                    if let Some(item) = v.get("item") {
                        if item.get("type").and_then(Value::as_str) == Some("function_call") {
                            let idx = v
                                .get("output_index")
                                .and_then(Value::as_u64)
                                .map(|n| n as usize)
                                .unwrap_or_else(|| self.pending_calls.len());
                            let call_id = item
                                .get("call_id")
                                .or_else(|| item.get("id"))
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let name = item.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                            let args = item
                                .get("arguments")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            if let Some(item_id) = item.get("id").and_then(Value::as_str) {
                                self.responses_item_map.insert(item_id.to_string(), idx);
                            }
                            self.pending_calls.insert(idx, (call_id, name, args));
                        }
                    }
                    None
                }
                Some("response.function_call_arguments.delta") => {
                    let idx = v
                        .get("output_index")
                        .and_then(Value::as_u64)
                        .map(|n| n as usize)
                        .or_else(|| {
                            v.get("item_id")
                                .and_then(Value::as_str)
                                .and_then(|id| self.responses_item_map.get(id).copied())
                        });
                    if let (Some(idx), Some(delta)) = (idx, v.get("delta").and_then(Value::as_str)) {
                        if let Some(entry) = self.pending_calls.get_mut(&idx) {
                            entry.2.push_str(delta);
                        }
                    }
                    None
                }
                Some("response.output_item.done") => {
                    if let Some(item) = v.get("item") {
                        if item.get("type").and_then(Value::as_str) == Some("function_call") {
                            let idx = v
                                .get("output_index")
                                .and_then(Value::as_u64)
                                .map(|n| n as usize)
                                .or_else(|| {
                                    item.get("id")
                                        .and_then(Value::as_str)
                                        .and_then(|id| self.responses_item_map.get(id).copied())
                                })
                                .unwrap_or_else(|| self.pending_calls.len());
                            let call_id = item
                                .get("call_id")
                                .or_else(|| item.get("id"))
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let name = item.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                            let args = item
                                .get("arguments")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let entry = self
                                .pending_calls
                                .entry(idx)
                                .or_insert_with(|| (call_id.clone(), name.clone(), String::new()));
                            if !call_id.is_empty() {
                                entry.0 = call_id;
                            }
                            if !name.is_empty() {
                                entry.1 = name;
                            }
                            if !args.is_empty() {
                                entry.2 = args;
                            }
                        }
                    }
                    None
                }
                Some("response.completed") => {
                    if let Some(resp) = v.get("response") {
                        if let Some(m) = resp.get("model").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                            self.model = m.to_string();
                        }
                        if let Some(u) = resp.get("usage") {
                            self.usage = parse_responses_usage(u);
                        }
                        if let Some(st) = resp.get("status").and_then(Value::as_str) {
                            self.stop_reason = Some(st.to_string());
                        }
                        // 部分中转只在 completed 的 output 里一次性给正文，没有提前吐 delta
                        if self.text.is_empty() && self.pending_calls.is_empty() {
                            if let Ok(parsed) = parse_non_stream_response(WireKind::OpenAiResponses, &self.model, resp) {
                                if !parsed.text.is_empty() {
                                    self.text = parsed.text.clone();
                                    return Some(parsed.text);
                                }
                            }
                        }
                    }
                    None
                }
                Some("response.failed") => {
                    let msg = v
                        .pointer("/response/error/message")
                        .and_then(Value::as_str)
                        .unwrap_or("Responses 接口执行失败");
                    self.error = Some(msg.to_string());
                    None
                }
                _ => None,
            },
            WireKind::GeminiGenerate => {
                if let Some(u) = v.get("usageMetadata") {
                    self.usage = parse_gemini_usage(u);
                }
                let Some(cand) = v.pointer("/candidates/0") else {
                    return None;
                };
                if let Some(r) = cand.get("finishReason").and_then(Value::as_str) {
                    self.stop_reason = Some(r.to_string());
                }
                let mut piece = String::new();
                if let Some(parts) = cand.pointer("/content/parts").and_then(Value::as_array) {
                    for part in parts {
                        if part.get("thought").and_then(Value::as_bool) == Some(true) {
                            continue;
                        }
                        if let Some(t) = part.get("text").and_then(Value::as_str) {
                            piece.push_str(t);
                        }
                        if let Some(fc) = part.get("functionCall") {
                            let name = fc.get("name").and_then(Value::as_str).unwrap_or("").trim();
                            if !name.is_empty() {
                                let idx = self.gemini_calls.len();
                                let id = fc
                                    .get("id")
                                    .and_then(Value::as_str)
                                    .filter(|s| !s.is_empty())
                                    .map(str::to_string)
                                    .unwrap_or_else(|| format!("gem_call_{idx}"));
                                let input = fc.get("args").cloned().unwrap_or_else(|| json!({}));
                                self.gemini_calls.push(ToolCall {
                                    id,
                                    name: name.to_string(),
                                    input,
                                });
                            }
                        }
                    }
                }
                if !piece.is_empty() {
                    self.text.push_str(&piece);
                    return Some(piece);
                }
                None
            }
        }
    }

    fn finish(self) -> Result<LlmResponse, String> {
        if let Some(err) = self.error {
            return Err(crate::sessions::redact_sensitive_text(&err));
        }
        let mut tool_calls = self.gemini_calls;
        for (idx, (id, name, args)) in self.pending_calls {
            let name = name.trim().to_string();
            if name.is_empty() {
                continue;
            }
            let id = if id.trim().is_empty() {
                format!("call_{idx}")
            } else {
                id
            };
            tool_calls.push(ToolCall {
                id,
                name,
                input: parse_json_args(&args),
            });
        }
        Ok(LlmResponse {
            text: self.text,
            tool_calls,
            usage: self.usage,
            model: self.model,
            stop_reason: self.stop_reason,
        })
    }
}

// ===== 共享长连接客户端与 HTTP 执行 =====

fn shared_http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .pool_idle_timeout(Duration::from_secs(90))
            .pool_max_idle_per_host(8)
            .tcp_keepalive(Duration::from_secs(30))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

fn outbound_proxy_url() -> Option<String> {
    crate::settings::read_current()
        .outbound_proxy
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty() && crate::settings::validate_outbound_proxy(p).is_ok())
        .map(str::to_string)
}

fn build_proxy_client() -> Result<Option<reqwest::Client>, String> {
    let Some(proxy) = outbound_proxy_url() else {
        return Ok(None);
    };
    let client = reqwest::Client::builder()
        .proxy(reqwest::Proxy::all(&proxy).map_err(|e| format!("出网代理不可用：{e}"))?)
        .connect_timeout(Duration::from_secs(15))
        .pool_idle_timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败: {e}"))?;
    Ok(Some(client))
}

fn url_host(url: &str) -> String {
    reqwest::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()))
        .unwrap_or_default()
}

fn apply_auth_and_headers(
    mut req: reqwest::RequestBuilder,
    target: &DirectTarget,
    url: &str,
) -> reqwest::RequestBuilder {
    let host = url_host(url);
    if !target.no_auth {
        if let Some(k) = target.api_key.as_deref().filter(|k| !k.trim().is_empty()) {
            req = match target.wire {
                WireKind::OpenAiChat | WireKind::OpenAiResponses => req.bearer_auth(k),
                WireKind::AnthropicMessages => {
                    let official_anthropic =
                        host == "api.anthropic.com" || host.ends_with(".anthropic.com");
                    let r = if !official_anthropic && target.anthropic_bearer {
                        req.bearer_auth(k)
                    } else {
                        req.header("x-api-key", k)
                    };
                    r.header("anthropic-version", "2023-06-01")
                }
                WireKind::GeminiGenerate => {
                    let official_google = host.ends_with("googleapis.com");
                    let r = req.header("x-goog-api-key", k);
                    if official_google {
                        r
                    } else {
                        r.bearer_auth(k)
                    }
                }
            };
        } else if target.wire == WireKind::AnthropicMessages {
            req = req.header("anthropic-version", "2023-06-01");
        }
    } else if target.wire == WireKind::AnthropicMessages {
        req = req.header("anthropic-version", "2023-06-01");
    }
    for (h, v) in &target.headers {
        req = req.header(h.as_str(), v.as_str());
    }
    req
}

fn format_http_error(status: reqwest::StatusCode, body: &str, target: &DirectTarget) -> String {
    let clean = crate::sessions::redact_sensitive_text(body.trim());
    let extracted = serde_json::from_str::<Value>(&clean).ok().and_then(|v| {
        v.pointer("/error/message")
            .or_else(|| v.get("message"))
            .or_else(|| v.pointer("/error/msg"))
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    });
    let detail = extracted.unwrap_or_else(|| clean.chars().take(240).collect());
    match status.as_u16() {
        401 | 403 => format!(
            "网关「{}」拒绝了密钥（HTTP {}）：{}",
            target.display_name, status, detail
        ),
        404 => format!(
            "网关「{}」端点或模型 {} 不存在（HTTP 404）：{}",
            target.display_name, target.model, detail
        ),
        429 => format!("网关「{}」请求频率受限（HTTP 429）：{}", target.display_name, detail),
        _ => format!("网关「{}」返回 HTTP {}：{}", target.display_name, status, detail),
    }
}

enum StreamEvent {
    Delta(String),
    Done(Result<LlmResponse, String>),
}

async fn send_once(
    target: &DirectTarget,
    req: &LlmRequest,
    stream: bool,
    include_stream_options: bool,
) -> Result<reqwest::Response, String> {
    let url = build_endpoint_url(&target.base_url, target.wire, &target.model, stream)?;
    let mut r = req.clone();
    r.stream = stream;
    let body = build_request_body(target, &r, include_stream_options);
    let client = shared_http_client();
    let started = Instant::now();
    let build = |c: &reqwest::Client| apply_auth_and_headers(c.post(&url).json(&body), target, &url);
    match build(client).send().await {
        Ok(resp) => Ok(resp),
        Err(e) if e.is_connect() || (e.is_timeout() && started.elapsed() < Duration::from_secs(20)) => {
            if let Some(via) = build_proxy_client()? {
                build(&via).send().await.map_err(|e2| {
                    format!(
                        "连不上网关「{}」（直连和出网代理都不通）：{}",
                        target.display_name,
                        crate::sessions::redact_sensitive_text(&e2.to_string())
                    )
                })
            } else {
                Err(format!(
                    "连不上网关「{}」：{}",
                    target.display_name,
                    crate::sessions::redact_sensitive_text(&e.to_string())
                ))
            }
        }
        Err(e) => Err(format!(
            "请求网关「{}」失败：{}",
            target.display_name,
            crate::sessions::redact_sensitive_text(&e.to_string())
        )),
    }
}

async fn run_http_stream_task(
    target: DirectTarget,
    req: LlmRequest,
    tx: mpsc::Sender<StreamEvent>,
) {
    let res = run_http_inner(&target, &req, &tx).await;
    let _ = tx.send(StreamEvent::Done(res));
}

async fn run_http_inner(
    target: &DirectTarget,
    req: &LlmRequest,
    tx: &mpsc::Sender<StreamEvent>,
) -> Result<LlmResponse, String> {
    let want_stream = req.stream;
    let mut resp = send_once(target, req, want_stream, want_stream).await?;
    // OpenAI 兼容网关偶发不认 stream_options：收到 400 且开了 stream_options 时自动不带它重试一次
    if want_stream
        && target.wire == WireKind::OpenAiChat
        && resp.status() == reqwest::StatusCode::BAD_REQUEST
    {
        let err_body = resp.text().await.unwrap_or_default();
        if err_body.to_ascii_lowercase().contains("stream_options") {
            resp = send_once(target, req, true, false).await?;
        } else {
            return Err(format_http_error(reqwest::StatusCode::BAD_REQUEST, &err_body, target));
        }
    }
    let status = resp.status();
    if !status.is_success() {
        let err_body = resp.text().await.unwrap_or_default();
        return Err(format_http_error(status, &err_body, target));
    }
    let ct = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let is_sse = want_stream && (ct.contains("text/event-stream") || ct.is_empty());

    if !is_sse {
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| format!("读取网关响应失败：{}", crate::sessions::redact_sensitive_text(&e.to_string())))?;
        let text_body = String::from_utf8_lossy(&bytes);
        // 某些中转即便 Content-Type 不是 event-stream，仍按 SSE 返回
        if want_stream && text_body.trim_start().starts_with("data:") {
            let mut acc = SseAccumulator::new(target.wire, &target.model);
            for line in text_body.lines() {
                if let Some(payload) = line.trim().strip_prefix("data:") {
                    if let Some(delta) = acc.feed_data(payload) {
                        let _ = tx.send(StreamEvent::Delta(delta));
                    }
                }
            }
            return acc.finish();
        }
        let v: Value = serde_json::from_str(text_body.trim()).map_err(|e| {
            let preview: String = text_body.trim().chars().take(180).collect();
            format!("网关返回不是有效 JSON（{e}）：{}", crate::sessions::redact_sensitive_text(&preview))
        })?;
        let parsed = parse_non_stream_response(target.wire, &target.model, &v)?;
        if want_stream && !parsed.text.is_empty() {
            let _ = tx.send(StreamEvent::Delta(parsed.text.clone()));
        }
        return Ok(parsed);
    }

    let mut acc = SseAccumulator::new(target.wire, &target.model);
    let mut buf: Vec<u8> = Vec::new();
    let mut saw_sse_data = false;
    let mut raw_fallback = Vec::new();

    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("读取流式响应中断：{}", crate::sessions::redact_sensitive_text(&e.to_string())))?
    {
        if !saw_sse_data && raw_fallback.len() < 1024 * 1024 {
            raw_fallback.extend_from_slice(&chunk);
        }
        buf.extend_from_slice(&chunk);
        while let Some(pos) = buf.iter().position(|b| *b == b'\n') {
            let line_bytes: Vec<u8> = buf.drain(..=pos).collect();
            let line = String::from_utf8_lossy(&line_bytes);
            let trimmed = line.trim();
            if let Some(payload) = trimmed.strip_prefix("data:") {
                saw_sse_data = true;
                if let Some(delta) = acc.feed_data(payload) {
                    let _ = tx.send(StreamEvent::Delta(delta));
                }
            }
        }
    }
    if !buf.is_empty() {
        let tail = String::from_utf8_lossy(&buf);
        if let Some(payload) = tail.trim().strip_prefix("data:") {
            saw_sse_data = true;
            if let Some(delta) = acc.feed_data(payload) {
                let _ = tx.send(StreamEvent::Delta(delta));
            }
        }
    }
    if !saw_sse_data && !raw_fallback.is_empty() {
        let raw_text = String::from_utf8_lossy(&raw_fallback);
        if let Ok(v) = serde_json::from_str::<Value>(raw_text.trim()) {
            let parsed = parse_non_stream_response(target.wire, &target.model, &v)?;
            if !parsed.text.is_empty() {
                let _ = tx.send(StreamEvent::Delta(parsed.text.clone()));
            }
            return Ok(parsed);
        }
    }
    acc.finish()
}

/// 同步阻塞入口（在 `spawn_blocking` 线程上调用）：
/// - 底层在 Tokio 线程池跑 `reqwest` 流式请求；
/// - 调用线程每 80ms 轮询取消标记、空闲超时与总超时，取消瞬间 `task.abort()` 立刻断连；
/// - 文本增量通过 `on_delta` 实时回调（无需 `'static` / `Send`）。
pub(crate) fn complete_blocking(
    target: &DirectTarget,
    req: LlmRequest,
    cancel: Option<&crate::process::CaptureHandle>,
    mut on_delta: Option<&mut dyn FnMut(&str)>,
) -> Result<LlmResponse, String> {
    let total_timeout = target
        .timeout_secs
        .map(Duration::from_secs)
        .map(|t| t.max(req.total_timeout))
        .unwrap_or(req.total_timeout);
    let idle_timeout = target
        .timeout_secs
        .map(Duration::from_secs)
        .map(|t| t.max(req.idle_timeout))
        .unwrap_or(req.idle_timeout);

    let (tx, rx) = mpsc::channel::<StreamEvent>();
    let target_owned = target.clone();
    let task = tauri::async_runtime::spawn(run_http_stream_task(target_owned, req, tx));
    let started = Instant::now();
    let mut last_activity = Instant::now();

    loop {
        if cancel.is_some_and(|h| h.is_cancelled()) || crate::process::shutting_down() {
            task.abort();
            return Err("任务已取消".into());
        }
        if started.elapsed() > total_timeout {
            task.abort();
            return Err(format!("AI 调用超时（{}s）", total_timeout.as_secs()));
        }
        if last_activity.elapsed() > idle_timeout {
            task.abort();
            return Err(format!("AI 调用超时（{}s 没有新输出）", idle_timeout.as_secs()));
        }
        match rx.recv_timeout(Duration::from_millis(80)) {
            Ok(StreamEvent::Delta(delta)) => {
                last_activity = Instant::now();
                if let Some(h) = cancel {
                    h.touch();
                }
                if let Some(cb) = on_delta.as_deref_mut() {
                    cb(&delta);
                }
            }
            Ok(StreamEvent::Done(res)) => return res,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                return if cancel.is_some_and(|h| h.is_cancelled()) {
                    Err("任务已取消".into())
                } else {
                    Err("直连请求意外中断".into())
                };
            }
        }
    }
}

/// 把文本增量包装成 `project_assistant::StreamState::handle_line` 兼容的通用增量事件，
/// 让复用 `on_line` 的调用方（研讨 / 侧边提问 / 项目助手第二档）零改动直接获得实时流式出字。
pub(crate) fn stream_delta_compat_line(delta: &str) -> String {
    json!({
        "type": "stream_event",
        "event": {
            "type": "content_block_delta",
            "delta": { "type": "text_delta", "text": delta }
        }
    })
    .to_string()
}

/// 便捷入口：一次性纯文本调用，同时自动登记 Run / 取消句柄 / 记账 / 费用回传。
#[allow(clippy::too_many_arguments)]
pub(crate) fn run_oneshot_prompt(
    target: &DirectTarget,
    fn_key: Option<&str>,
    prompt: &str,
    total_timeout: Duration,
    idle_timeout: Duration,
    on_delta: Option<&mut dyn FnMut(&str)>,
    cost_out: Option<&mut Option<f64>>,
    on_run_started: impl FnOnce(&str),
) -> Result<String, String> {
    let reuse = format!("headless:ai-prompt:{}", fn_key.unwrap_or("generic"));
    let run = crate::runs::open_headless(
        &target.usage_agent,
        &target.source_id,
        "",
        &reuse,
        false,
        "discuss",
    )?;
    if let Err(error) =
        crate::runs::claim_start(&run.id).and_then(|_| crate::runs::mark_started(&run.id))
    {
        let _ = crate::runs::close_run_with_result(
            &run.id,
            None,
            "failed",
            None,
            Some("直连 Run 状态登记失败"),
        );
        return Err(error);
    }
    let handle = match crate::process::register_capture_handle(&run.id) {
        Ok(h) => h,
        Err(error) => {
            let _ = crate::runs::close_run_with_result(
                &run.id,
                None,
                "failed",
                None,
                Some("直连取消句柄登记失败"),
            );
            return Err(error);
        }
    };
    on_run_started(&run.id);

    let req = LlmRequest {
        system: None,
        messages: vec![LlmMessage::user_text(prompt)],
        tools: Vec::new(),
        stream: on_delta.is_some(),
        max_tokens_override: None,
        total_timeout,
        idle_timeout,
    };
    let call_res = complete_blocking(target, req, Some(&handle), on_delta);
    drop(handle);

    let result = call_res.and_then(|resp| {
        let today = crate::usage::today_local();
        let events = resp.usage.to_usage_events(&resp.model, &today);
        if let Some(out) = cost_out {
            *out = crate::usage::events_cost_usd(&events);
        }
        if !events.is_empty() {
            if let Err(e) = crate::usage::record_ephemeral_usage(
                &target.usage_agent,
                &format!("ephemeral-{}", run.id),
                "",
                false,
                &events,
            ) {
                eprintln!("[direct_llm] {e}");
            }
        }
        let text = resp.text.trim().to_string();
        if text.is_empty() {
            Err("AI 返回为空（无文本输出）".into())
        } else {
            Ok(text)
        }
    });

    let status = if result.is_ok() {
        "completed"
    } else if result.as_ref().err().is_some_and(|e| e.contains("已取消")) {
        "stopped"
    } else {
        "failed"
    };
    let closed = crate::runs::close_run_with_result(
        &run.id,
        None,
        status,
        None,
        result.is_err().then_some("直连模型调用失败"),
    );
    closed.map_err(|e| format!("模型调用已结束，但运行状态保存失败：{e}"))?;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profiles::{GatewayCompat, GatewayModel, ProtocolSlots, RequestPolicy};

    fn mock_http_server(
        content_type: &'static str,
        body: &'static str,
        status: u16,
    ) -> (String, std::thread::JoinHandle<String>) {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let addr = server.server_addr().to_ip().unwrap();
        let url = format!("http://{addr}");
        let handle = std::thread::spawn(move || {
            let mut req = server.recv().unwrap();
            let mut req_body = String::new();
            let _ = req.as_reader().read_to_string(&mut req_body);
            let header = tiny_http::Header::from_bytes(&b"Content-Type"[..], content_type.as_bytes()).unwrap();
            let resp = tiny_http::Response::from_string(body)
                .with_status_code(status)
                .with_header(header);
            let _ = req.respond(resp);
            req_body
        });
        (url, handle)
    }

    fn base_target(wire: WireKind, base_url: String, model: &str) -> DirectTarget {
        DirectTarget {
            source_id: "gw:test".into(),
            display_name: "测试网关".into(),
            usage_agent: "direct-api".into(),
            gateway_id: Some("test".into()),
            wire,
            base_url,
            model: model.into(),
            api_key: Some("sk-test-123".into()),
            no_auth: false,
            anthropic_bearer: false,
            headers: Vec::new(),
            temperature: None,
            top_p: None,
            max_output_tokens: None,
            reasoning_effort: None,
            timeout_secs: None,
            supports_images: true,
        }
    }

    #[test]
    fn endpoint_urls_handle_version_segments_across_all_four_wires() {
        assert_eq!(
            build_endpoint_url("https://relay.example.com", WireKind::OpenAiChat, "gpt-4o-mini", false).unwrap(),
            "https://relay.example.com/v1/chat/completions"
        );
        assert_eq!(
            build_endpoint_url("https://open.bigmodel.cn/api/paas/v4", WireKind::OpenAiChat, "glm-5", false).unwrap(),
            "https://open.bigmodel.cn/api/paas/v4/chat/completions"
        );
        assert_eq!(
            build_endpoint_url("https://api.anthropic.com", WireKind::AnthropicMessages, "claude-sonnet", false).unwrap(),
            "https://api.anthropic.com/v1/messages"
        );
        assert_eq!(
            build_endpoint_url("https://relay.example.com/v1", WireKind::OpenAiResponses, "gpt-5", true).unwrap(),
            "https://relay.example.com/v1/responses"
        );
        assert_eq!(
            build_endpoint_url("https://generativelanguage.googleapis.com", WireKind::GeminiGenerate, "gemini-2.5-flash", true).unwrap(),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse"
        );
        assert_eq!(
            build_endpoint_url("https://generativelanguage.googleapis.com/v1beta", WireKind::GeminiGenerate, "gemini-2.5-flash", false).unwrap(),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"
        );
    }

    #[test]
    fn light_task_caps_effort_without_injecting_for_unconfigured_models() {
        assert_eq!(effective_reasoning_effort(WireKind::OpenAiChat, None, None, true), None);
        assert_eq!(
            effective_reasoning_effort(WireKind::OpenAiChat, Some("high"), None, true).as_deref(),
            Some("low")
        );
        assert_eq!(
            effective_reasoning_effort(WireKind::AnthropicMessages, Some("high"), None, true),
            None
        );
        assert_eq!(
            effective_reasoning_effort(WireKind::OpenAiResponses, Some("high"), Some("off"), false).as_deref(),
            Some("none")
        );
    }

    #[test]
    fn official_and_coding_plan_profiles_are_never_eligible_for_direct_http() {
        let mut p = Profile {
            id: "p1".into(),
            agent: "claude-code".into(),
            name: "官方".into(),
            account_type: AccountType::Official,
            no_auth: false,
            protocol: None,
            api_backend: None,
            base_url: None,
            models: vec!["claude-sonnet-4-6".into()],
            role_models: Default::default(),
            extra_env: Default::default(),
            request_policy: RequestPolicy::default(),
            key_hint: None,
            model: None,
            last_used_at: None,
            has_key: false,
            gateway_id: None,
            slot_missing: false,
            connection_status: String::new(),
            model_sync_status: String::new(),
            model_sync_note: None,
            provider_override: None,
            official_ref: None,
            runtime_overrides: Default::default(),
        };
        assert!(target_from_profile(&p, None, None, true).unwrap().is_none());

        p.account_type = AccountType::Api;
        p.no_auth = true;
        p.base_url = Some("https://open.bigmodel.cn/api/coding/paas/v4".into());
        assert!(target_from_profile(&p, None, None, true).unwrap().is_none());

        p.agent = "cursor".into();
        p.base_url = Some("https://relay.example.com/v1".into());
        assert!(target_from_profile(&p, None, None, true).unwrap().is_none());
    }

    #[test]
    fn pick_gateway_slot_matches_model_family_and_skips_coding_plan() {
        let gw = Gateway {
            id: "g1".into(),
            name: "多槽网关".into(),
            no_auth: true,
            key_hint: None,
            wallet_user_id: None,
            wallet_key_hint: None,
            slots: ProtocolSlots {
                anthropic: Some("https://relay.example.com".into()),
                openai: Some("https://relay.example.com/v1".into()),
                responses: Some("https://relay.example.com/v1".into()),
                gemini: Some("https://relay.example.com".into()),
                cursor: None,
            },
            header_env: Default::default(),
            compat: GatewayCompat::default(),
            models: vec![GatewayModel {
                id: "claude-haiku-4-5".into(),
                source: "fetched".into(),
                status: "available".into(),
                last_seen_at: None,
                catalog_slot: None,
                temperature: None,
                top_p: None,
                max_output_tokens: None,
                reasoning_effort: None,
            }],
            catalog_fetched_at: None,
            catalog_from_slot: None,
            last_probe: Vec::new(),
            slot_probes: Vec::new(),
            revision: String::new(),
        };
        let (wire, _) = pick_gateway_slot_for_model(&gw, "claude-haiku-4-5").unwrap();
        assert_eq!(wire, WireKind::AnthropicMessages);
        let (wire2, _) = pick_gateway_slot_for_model(&gw, "gemini-2.5-flash").unwrap();
        assert_eq!(wire2, WireKind::GeminiGenerate);
        let (wire3, _) = pick_gateway_slot_for_model(&gw, "deepseek-chat").unwrap();
        assert_eq!(wire3, WireKind::OpenAiChat);
    }

    #[test]
    fn mock_openai_sse_streams_text_tool_calls_and_usage() {
        let sse = concat!(
            "data: {\"model\":\"gpt-4o-mini\",\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"世界\",\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"function\":{\"name\":\"read_file\",\"arguments\":\"{\\\"path\\\":\"}}]}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"a.md\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n",
            "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":100,\"completion_tokens\":25,\"prompt_tokens_details\":{\"cached_tokens\":40}}}\n\n",
            "data: [DONE]\n\n"
        );
        let (url, h) = mock_http_server("text/event-stream", sse, 200);
        let target = base_target(WireKind::OpenAiChat, url, "gpt-4o-mini");
        let req = LlmRequest {
            system: Some("sys".into()),
            messages: vec![LlmMessage::user_text("hi")],
            tools: Vec::new(),
            stream: true,
            max_tokens_override: None,
            total_timeout: Duration::from_secs(10),
            idle_timeout: Duration::from_secs(10),
        };
        let mut deltas = Vec::new();
        let mut cb = |d: &str| deltas.push(d.to_string());
        let resp = complete_blocking(&target, req, None, Some(&mut cb)).unwrap();
        let _ = h.join().unwrap();
        assert_eq!(resp.text, "你好世界");
        assert_eq!(deltas, vec!["你好", "世界"]);
        assert_eq!(resp.tool_calls.len(), 1);
        assert_eq!(resp.tool_calls[0].name, "read_file");
        assert_eq!(resp.tool_calls[0].input["path"], "a.md");
        assert_eq!(resp.usage.input_tokens, 60);
        assert_eq!(resp.usage.cache_read_tokens, 40);
        assert_eq!(resp.usage.output_tokens, 25);
    }

    #[test]
    fn mock_anthropic_sse_streams_text_tool_use_and_usage() {
        let sse = concat!(
            "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"model\":\"claude-haiku-4-5\",\"usage\":{\"input_tokens\":50,\"cache_read_input_tokens\":10,\"cache_creation_input_tokens\":5}}}\n\n",
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"翻好了\"}}\n\n",
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_1\",\"name\":\"project_overview\"}}\n\n",
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{}\"}}\n\n",
            "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":18}}\n\n"
        );
        let (url, h) = mock_http_server("text/event-stream", sse, 200);
        let target = base_target(WireKind::AnthropicMessages, url, "claude-haiku-4-5");
        let req = LlmRequest {
            system: None,
            messages: vec![LlmMessage::user_text("hi")],
            tools: Vec::new(),
            stream: true,
            max_tokens_override: None,
            total_timeout: Duration::from_secs(10),
            idle_timeout: Duration::from_secs(10),
        };
        let mut streamed = String::new();
        let mut cb = |d: &str| streamed.push_str(d);
        let resp = complete_blocking(&target, req, None, Some(&mut cb)).unwrap();
        let _ = h.join().unwrap();
        assert_eq!(resp.text, "翻好了");
        assert_eq!(streamed, "翻好了");
        assert_eq!(resp.tool_calls.len(), 1);
        assert_eq!(resp.tool_calls[0].id, "toolu_1");
        assert_eq!(resp.tool_calls[0].name, "project_overview");
        assert_eq!(resp.usage.input_tokens, 50);
        assert_eq!(resp.usage.cache_read_tokens, 10);
        assert_eq!(resp.usage.cache_write_tokens, 5);
        assert_eq!(resp.usage.output_tokens, 18);
    }

    #[test]
    fn mock_responses_and_gemini_parse_non_stream_and_sse() {
        let resp_sse = concat!(
            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"结论\"}\n\n",
            "data: {\"type\":\"response.output_item.added\",\"output_index\":1,\"item\":{\"type\":\"function_call\",\"id\":\"fc_1\",\"call_id\":\"call_r1\",\"name\":\"grep_files\"}}\n\n",
            "data: {\"type\":\"response.function_call_arguments.delta\",\"output_index\":1,\"delta\":\"{\\\"query\\\":\\\"abc\\\"}\"}\n\n",
            "data: {\"type\":\"response.completed\",\"response\":{\"model\":\"gpt-5-mini\",\"status\":\"completed\",\"usage\":{\"input_tokens\":80,\"output_tokens\":12,\"input_tokens_details\":{\"cached_tokens\":30}}}}\n\n"
        );
        let (url, h) = mock_http_server("text/event-stream", resp_sse, 200);
        let target = base_target(WireKind::OpenAiResponses, url, "gpt-5-mini");
        let req = LlmRequest {
            system: None,
            messages: vec![LlmMessage::user_text("hi")],
            tools: Vec::new(),
            stream: true,
            max_tokens_override: None,
            total_timeout: Duration::from_secs(10),
            idle_timeout: Duration::from_secs(10),
        };
        let resp = complete_blocking(&target, req, None, None).unwrap();
        let _ = h.join().unwrap();
        assert_eq!(resp.text, "结论");
        assert_eq!(resp.tool_calls[0].id, "call_r1");
        assert_eq!(resp.tool_calls[0].input["query"], "abc");
        assert_eq!(resp.usage.input_tokens, 50);
        assert_eq!(resp.usage.cache_read_tokens, 30);

        let gem_json = r#"{"candidates":[{"content":{"parts":[{"thought":true,"text":"先想想"},{"text":"译文"},{"functionCall":{"name":"read_file","args":{"path":"README.md"}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":90,"candidatesTokenCount":15,"cachedContentTokenCount":20}}"#;
        let (url2, h2) = mock_http_server("application/json", gem_json, 200);
        let target2 = base_target(WireKind::GeminiGenerate, url2, "gemini-2.5-flash");
        let req2 = LlmRequest {
            system: None,
            messages: vec![LlmMessage::user_text("hi")],
            tools: Vec::new(),
            stream: false,
            max_tokens_override: None,
            total_timeout: Duration::from_secs(10),
            idle_timeout: Duration::from_secs(10),
        };
        let resp2 = complete_blocking(&target2, req2, None, None).unwrap();
        let _ = h2.join().unwrap();
        assert_eq!(resp2.text, "译文");
        assert_eq!(resp2.tool_calls[0].name, "read_file");
        assert_eq!(resp2.usage.input_tokens, 70);
        assert_eq!(resp2.usage.cache_read_tokens, 20);
        assert_eq!(resp2.usage.output_tokens, 15);
    }
}
