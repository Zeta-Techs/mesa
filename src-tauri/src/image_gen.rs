//! 出图模型（2026-10-23）：模型分类（哪些不能当对话模型）+ 按厂商选接口出图。
//!
//! - 分类：网关的 `/models` 目录把出图 / 视频 / 向量 / 语音模型和对话模型混在一起列，
//!   只有个别网关标了端点类型，所以按模型名判断。规则与前端 `src/model-kinds.ts` 互为镜像，
//!   两侧测试共读 `tests/fixtures/model-kinds.json`，改一侧必须同改另一侧。
//! - 出图：连接页「出图模型」选定网关 + 模型（存在设置里）；Gemini 系走原生 generateContent，
//!   不通再退对话接口取图；其余（gpt-image / Grok / 豆包 Seedream / 通义万相 / CogView …）
//!   走 OpenAI 出图接口 `/images/generations`。
//! - Agent 侧：随包 `mesa_helper image …` 调本模块（helper_image_cli），密钥由 helper 从
//!   keys.json 现取，不进 Agent 的环境变量；Mesa 启动 PTY 时只注入 `MESA_IMAGE_TOOL`（helper 路径）。

use base64::Engine;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

// ===== 模型分类 =====

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelKind {
    Chat,
    Image,
    Video,
    Embedding,
    Rerank,
    Audio,
    Moderation,
}

impl ModelKind {
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn as_str(self) -> &'static str {
        match self {
            ModelKind::Chat => "chat",
            ModelKind::Image => "image",
            ModelKind::Video => "video",
            ModelKind::Embedding => "embedding",
            ModelKind::Rerank => "rerank",
            ModelKind::Audio => "audio",
            ModelKind::Moderation => "moderation",
        }
    }
}

/// 模型名拆词：去掉 `厂商/` 前缀，小写，按 `-` `_` `:` 空格等切开；`.` 留在词里（wan2.6、flux.1）
fn tokens(id: &str) -> Vec<String> {
    let base = id.rsplit('/').next().unwrap_or(id).to_lowercase();
    base.split(|c: char| !(c.is_ascii_alphanumeric() || c == '.'))
        .filter(|t| !t.is_empty())
        .map(str::to_string)
        .collect()
}

fn any_exact(toks: &[String], words: &[&str]) -> bool {
    toks.iter().any(|t| words.contains(&t.as_str()))
}

fn any_prefix(toks: &[String], prefixes: &[&str]) -> bool {
    toks.iter().any(|t| prefixes.iter().any(|p| t.starts_with(p)))
}

/// 判定顺序有讲究：视频先于出图（grok-imagine-video、wanx2.1-t2v），重排先于向量（bge-reranker）
pub fn model_kind(id: &str) -> ModelKind {
    let t = tokens(id);
    if any_exact(&t, &["video", "videos", "t2v", "i2v", "r2v", "kf2v", "s2v", "animate", "vace"])
        || any_prefix(&t, &["sora", "veo", "kling", "seedance", "hailuo", "vidu", "cogvideo", "runway", "pika"])
    {
        return ModelKind::Video;
    }
    if any_exact(&t, &["image", "images", "imageedit", "t2i", "i2i", "imagine", "banana", "diffusion"])
        || any_prefix(
            &t,
            &[
                "imagen", "seedream", "seededit", "cogview", "flux", "dall", "midjourney", "ideogram",
                "recraft", "kolors", "hidream", "jimeng", "wanx", "sdxl", "sd3",
            ],
        )
    {
        return ModelKind::Image;
    }
    if any_prefix(&t, &["rerank"]) {
        return ModelKind::Rerank;
    }
    if any_exact(&t, &["embedding", "embeddings", "embed"]) || any_prefix(&t, &["bge", "m3e"]) {
        return ModelKind::Embedding;
    }
    if any_exact(&t, &["tts", "whisper", "transcribe", "asr", "speech"])
        || any_prefix(&t, &["cosyvoice", "paraformer", "sambert", "sensevoice"])
    {
        return ModelKind::Audio;
    }
    if any_exact(&t, &["moderation"]) {
        return ModelKind::Moderation;
    }
    ModelKind::Chat
}

/// 能「只给一句话就出图」的模型：出图类里去掉改图 / 图生图 / 图片翻译（要先给一张图）
pub fn is_image_gen_model(id: &str) -> bool {
    if model_kind(id) != ModelKind::Image {
        return false;
    }
    let t = tokens(id);
    let wan_edit_only =
        any_prefix(&t, &["wan"]) && any_exact(&t, &["image"]) && !any_exact(&t, &["t2i"]);
    !(wan_edit_only
        || any_exact(&t, &["edit", "imageedit", "i2i", "mt"])
        || any_prefix(&t, &["seededit"]))
}

/// 启动 Agent 前的闸（agents::validate_launch_compatibility）：非对话模型给出白话原因
pub fn non_chat_launch_error(model: &str) -> Option<String> {
    let what = match model_kind(model) {
        ModelKind::Chat => return None,
        ModelKind::Image => {
            return Some(format!(
                "{model} 是出图模型，不能用来和 Agent 对话。换一个对话模型启动；要出图，到连接页左栏「出图模型」选它，Agent 就能调用它出图"
            ))
        }
        ModelKind::Video => "视频模型",
        ModelKind::Embedding => "向量模型",
        ModelKind::Rerank => "重排模型",
        ModelKind::Audio => "语音模型",
        ModelKind::Moderation => "审核模型",
    };
    Some(format!("{model} 是{what}，不能用来和 Agent 对话，换一个对话模型启动"))
}

// ===== 接口选择 =====

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Protocol {
    /// POST {base}/images/generations（OpenAI 出图接口；绝大多数厂商与中转兼容）
    OpenAiImages,
    /// POST {base}/v1beta/models/{m}:generateContent，失败再退 /chat/completions
    Gemini,
}

impl Protocol {
    pub fn label(self) -> &'static str {
        match self {
            Protocol::OpenAiImages => "OpenAI 出图接口",
            Protocol::Gemini => "Gemini 原生接口",
        }
    }
}

pub fn protocol_for(model: &str) -> Protocol {
    let t = tokens(model);
    if t.first().is_some_and(|f| f == "gemini") || any_exact(&t, &["banana"]) {
        Protocol::Gemini
    } else {
        Protocol::OpenAiImages
    }
}

/// OpenAI 风格资源地址：base 已带版本段（/v1、/api/v3、/api/paas/v4）或 /openai（Gemini 兼容入口）直接挂，否则补 /v1
fn openai_url(base: &str, resource: &str) -> String {
    let base = base.trim().trim_end_matches('/');
    if crate::models::ends_with_version_segment(base) || base.ends_with("/openai") {
        format!("{base}/{resource}")
    } else {
        format!("{base}/v1/{resource}")
    }
}

fn gemini_url(base: &str, model: &str) -> String {
    let base = crate::models::strip_trailing_version_segment(base.trim().trim_end_matches('/'));
    format!("{}/v1beta/models/{model}:generateContent", base.trim_end_matches('/'))
}

/// 尺寸 `宽x高`（也认 `*` `×`）→ (宽, 高)；`auto`、`2K` 之类返回 None
fn parse_size(size: &str) -> Option<(f64, f64)> {
    let (w, h) = size.trim().to_lowercase().split_once(['x', '*', '×']).map(|(w, h)| {
        (w.trim().parse::<f64>().ok(), h.trim().parse::<f64>().ok())
    })?;
    let (w, h) = (w?, h?);
    (w > 0.0 && h > 0.0).then_some((w, h))
}

/// 尺寸 `宽x高` → Gemini 支持的最接近画幅；解析不了返回 None（不传，用模型默认）
fn aspect_ratio(size: &str) -> Option<&'static str> {
    let (w, h) = parse_size(size)?;
    const RATIOS: &[(&str, f64)] = &[
        ("1:1", 1.0),
        ("2:3", 2.0 / 3.0),
        ("3:2", 1.5),
        ("3:4", 0.75),
        ("4:3", 4.0 / 3.0),
        ("4:5", 0.8),
        ("5:4", 1.25),
        ("9:16", 9.0 / 16.0),
        ("16:9", 16.0 / 9.0),
        ("21:9", 21.0 / 9.0),
    ];
    let r = w / h;
    RATIOS
        .iter()
        .min_by(|a, b| (a.1 - r).abs().total_cmp(&(b.1 - r).abs()))
        .map(|(name, _)| *name)
}

/// 按 `--size` 的宽高比（没给按方图）把长边放到指定像素，边长取 16 的倍数
fn scaled_size(size: Option<&str>, long_edge: u32) -> String {
    let (w, h) = size.and_then(parse_size).unwrap_or((1.0, 1.0));
    let long = long_edge as f64;
    let short = |r: f64| (((long * r) / 16.0).round() as u32 * 16).max(16);
    if w >= h {
        format!("{long_edge}x{}", short(h / w))
    } else {
        format!("{}x{long_edge}", short(w / h))
    }
}

// ===== 出图选项（画质 / 分辨率 / 透明背景） =====

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Quality {
    Low,
    Medium,
    High,
}

impl Quality {
    fn parse(s: &str) -> Option<Self> {
        match s.trim().to_lowercase().as_str() {
            "low" => Some(Self::Low),
            "medium" => Some(Self::Medium),
            "high" => Some(Self::High),
            _ => None,
        }
    }
    fn as_str(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Resolution {
    K1,
    K2,
    K4,
}

impl Resolution {
    fn parse(s: &str) -> Option<Self> {
        match s.trim().to_lowercase().as_str() {
            "1k" => Some(Self::K1),
            "2k" => Some(Self::K2),
            "4k" => Some(Self::K4),
            _ => None,
        }
    }
    /// Gemini imageSize 与火山方舟 size 的写法
    fn label(self) -> &'static str {
        match self {
            Self::K1 => "1K",
            Self::K2 => "2K",
            Self::K4 => "4K",
        }
    }
    fn long_edge(self) -> u32 {
        match self {
            Self::K1 => 1024,
            Self::K2 => 2048,
            Self::K4 => 4096,
        }
    }
}

/// 出图参数口径分家：同是 OpenAI 出图接口，各家认的选项字段不一样
#[derive(Debug, Clone, Copy, PartialEq)]
enum Family {
    /// gpt-image / chatgpt-image 系：quality low/medium/high、background transparent
    GptImage,
    /// dall-e-3 / CogView：quality standard/hd
    StandardHd,
    /// 豆包 Seedream / SeedEdit：size 认 1K/2K/4K；watermark 默认 true（右下角「AI生成」，2026-10-30 实测）
    Seedream,
    Other,
}

fn family(model: &str) -> Family {
    let t = tokens(model);
    if t.first().is_some_and(|f| f == "gpt" || f == "chatgpt")
        && t.get(1).is_some_and(|s| s == "image")
    {
        Family::GptImage
    } else if any_prefix(&t, &["dall", "cogview"]) {
        Family::StandardHd
    } else if any_prefix(&t, &["seedream", "seededit"]) {
        Family::Seedream
    } else {
        Family::Other
    }
}

/// gpt-image-1 / 1.5 / 1-mini 仅支持最大 1536（1024x1024 / 1536x1024 / 1024x1536），
/// 给 --resolution 2k/4k 硬算 2048x1360 只会吃 400 并误伤 --quality / --transparent
fn is_gpt_image_1(model: &str) -> bool {
    let t = tokens(model);
    t.first().is_some_and(|f| f == "gpt")
        && t.get(1).is_some_and(|s| s == "image")
        && t.get(2).is_some_and(|v| v == "1" || v.starts_with("1."))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DropOption {
    Resolution,
    Quality,
    Transparent,
    Size,
    SingleN,
}

impl DropOption {
    fn label(self) -> &'static str {
        match self {
            Self::Resolution => "分辨率",
            Self::Quality => "画质",
            Self::Transparent => "透明背景",
            Self::Size => "画幅",
            Self::SingleN => "批量出图（已拆成逐张并发）",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct OpenAiFlags {
    resolution: bool,
    quality: bool,
    transparent: bool,
    size: bool,
    /// 网关只认 n=1 时拆成多路单张并发
    single_n: bool,
}

impl OpenAiFlags {
    fn all() -> Self {
        Self { resolution: true, quality: true, transparent: true, size: true, single_n: false }
    }
    #[cfg(test)]
    fn none() -> Self {
        Self { resolution: false, quality: false, transparent: false, size: true, single_n: false }
    }
}

/// 落到 OpenAI 出图接口的字段。`active` = 本次实际发出的可降级选项：网关不认时按报错提示逐项退让，不误删其余有效选项
struct OpenAiOptions {
    size: Option<String>,
    fields: Vec<(&'static str, serde_json::Value)>,
    active: Vec<DropOption>,
    notes: Vec<String>,
}

fn openai_options(model: &str, req: &GenRequest, flags: OpenAiFlags) -> OpenAiOptions {
    let fam = family(model);
    let raw_size = req.size.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let mut o = OpenAiOptions {
        size: if flags.size { raw_size } else { None },
        fields: Vec::new(),
        active: Vec::new(),
        notes: Vec::new(),
    };
    if fam == Family::Seedream {
        o.fields.push(("watermark", serde_json::json!(false)));
    }
    if let Some(res) = req.resolution.filter(|_| flags.resolution) {
        if !(is_gpt_image_1(model) && matches!(res, Resolution::K2 | Resolution::K4)) {
            o.size = Some(match (&o.size, fam) {
                (None, Family::Seedream) => res.label().to_string(),
                (size, _) => scaled_size(size.as_deref(), res.long_edge()),
            });
            o.active.push(DropOption::Resolution);
        }
    }
    if o.size.is_some() && !o.active.contains(&DropOption::Resolution) {
        o.active.push(DropOption::Size);
    }
    if flags.quality {
        match (req.quality, fam) {
            (None, _) => {}
            (Some(q), Family::GptImage) => {
                o.fields.push(("quality", serde_json::json!(q.as_str())));
                o.active.push(DropOption::Quality);
            }
            (Some(q), Family::StandardHd) => {
                o.fields.push(("quality", serde_json::json!(if q == Quality::High { "hd" } else { "standard" })));
                o.active.push(DropOption::Quality);
            }
            (Some(_), _) => o.notes.push(format!("{model} 没有画质档位，--quality 没生效")),
        }
    }
    if flags.transparent && req.transparent {
        if fam == Family::GptImage {
            o.fields.push(("background", serde_json::json!("transparent")));
            o.fields.push(("output_format", serde_json::json!("png")));
            o.active.push(DropOption::Transparent);
        } else {
            o.notes.push(format!("{model} 不支持透明背景，出的是普通底色；要透明底请换 gpt-image 系模型"));
        }
    }
    o
}

/// 网关报 4xx 参数不认时选出最该先撤掉的那一项：优先按报错关键字定向撤，认不出再按优先级逐项退
fn next_drop_option(opts: &OpenAiOptions, flags: &OpenAiFlags, err: &str, n: u32) -> Option<DropOption> {
    let has = |d: DropOption| opts.active.contains(&d);
    let can_split_n = n > 1 && !flags.single_n;
    let low = err.to_ascii_lowercase();
    if (low.contains("background") || low.contains("transparent") || low.contains("output_format"))
        && has(DropOption::Transparent)
    {
        return Some(DropOption::Transparent);
    }
    if low.contains("quality") && has(DropOption::Quality) {
        return Some(DropOption::Quality);
    }
    if low.contains("size")
        || low.contains("resolution")
        || low.contains("dimension")
        || low.contains("width")
        || low.contains("height")
    {
        if has(DropOption::Resolution) {
            return Some(DropOption::Resolution);
        }
        if has(DropOption::Size) {
            return Some(DropOption::Size);
        }
    }
    if can_split_n
        && (low.contains("n=1")
            || low.contains("n must be 1")
            || low.contains("only 1")
            || low.contains("batch")
            || low.contains("parameter 'n'")
            || low.contains("parameter \"n\"")
            || low.contains("invalid n"))
    {
        return Some(DropOption::SingleN);
    }
    for d in [DropOption::Resolution, DropOption::Quality, DropOption::Transparent, DropOption::Size] {
        if has(d) {
            return Some(d);
        }
    }
    can_split_n.then_some(DropOption::SingleN)
}

/// 单条 HTTP 错误是否为请求参数/端点被拒（4xx 且非认证/权限/限流）
fn is_http_4xx_rejection(err: &str) -> bool {
    err.starts_with("HTTP 4") && !["HTTP 401", "HTTP 403", "HTTP 429"].iter().any(|p| err.starts_with(p))
}

/// 网关明确拒了这次请求（参数不认之类），去掉可选参数值得再试；认证、限流、审核拒绝、超时不算。
/// 改图双接口合并报错（`改图接口：…；出图接口带图：…`）时，两段都属于 4xx 拒收才允许继续退参数
fn rejected_request(err: &str) -> bool {
    if let Some(rest) = err.strip_prefix("改图接口：") {
        if let Some((a, b)) = rest.split_once("；出图接口带图：") {
            return (is_http_4xx_rejection(a) || a.starts_with("HTTP 501")) && is_http_4xx_rejection(b);
        }
    }
    is_http_4xx_rejection(err)
}

/// `/images/edits` 失败后是否值得改走 `POST /images/generations` 带图（仅端点/方法/参数不认，认证/限流/审核/超时不盲目重发）
fn should_try_gen_edit_fallback(err: &str) -> bool {
    is_http_4xx_rejection(err) || err.starts_with("HTTP 501")
}

// ===== 解析各家返回 =====

#[derive(Debug, PartialEq)]
enum Piece {
    Bytes(Vec<u8>),
    Url(String),
}

fn decode_b64(s: &str) -> Option<Vec<u8>> {
    let clean: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    base64::engine::general_purpose::STANDARD
        .decode(clean.as_bytes())
        .ok()
        .filter(|b| !b.is_empty())
}

/// data:image/...;base64,xxx 或 http(s) 地址
fn piece_from_ref(r: &str) -> Option<Piece> {
    let r = r.trim();
    if let Some(rest) = r.strip_prefix("data:") {
        let (_, data) = rest.split_once(";base64,")?;
        return decode_b64(data).map(Piece::Bytes);
    }
    if r.starts_with("https://") || r.starts_with("http://") {
        return Some(Piece::Url(r.to_string()));
    }
    None
}

/// OpenAI 出图接口：data[].b64_json | data[].url
fn parse_openai_images(v: &serde_json::Value) -> Vec<Piece> {
    let Some(arr) = v.get("data").and_then(|d| d.as_array()) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            if let Some(b) = item.get("b64_json").and_then(|b| b.as_str()) {
                return decode_b64(b).map(Piece::Bytes);
            }
            item.get("url").and_then(|u| u.as_str()).and_then(piece_from_ref)
        })
        .collect()
}

/// Gemini 原生：candidates[].content.parts[].inlineData{data}（兼容 snake 写法）；
/// 跳过带 `thought: true` 的思考过程部件，避免把中间草图当正图落盘
fn parse_gemini(v: &serde_json::Value) -> Vec<Piece> {
    let mut out = Vec::new();
    for cand in v.get("candidates").and_then(|c| c.as_array()).into_iter().flatten() {
        let parts = cand.pointer("/content/parts").and_then(|p| p.as_array());
        for part in parts.into_iter().flatten() {
            if part.get("thought").and_then(|b| b.as_bool()) == Some(true) {
                continue;
            }
            let inline = part.get("inlineData").or_else(|| part.get("inline_data"));
            if let Some(data) = inline.and_then(|i| i.get("data")).and_then(|d| d.as_str()) {
                if let Some(bytes) = decode_b64(data) {
                    out.push(Piece::Bytes(bytes));
                }
            }
        }
    }
    out
}

/// Gemini 原生 HTTP 200 但没出图时的原因：返回 `(人话说明, 是否安全审核明确拒画)`。
/// 明确拒画时不再浪费一次 `/chat/completions` 退路，直接把真实拒因告诉用户
fn gemini_refusal(v: &serde_json::Value) -> Option<(String, bool)> {
    const BLOCK_REASONS: &[&str] = &[
        "SAFETY",
        "IMAGE_SAFETY",
        "PROHIBITED_CONTENT",
        "IMAGE_PROHIBITED_CONTENT",
        "BLOCKLIST",
        "RECITATION",
        "SPII",
    ];
    if let Some(reason) = v
        .pointer("/promptFeedback/blockReason")
        .or_else(|| v.pointer("/prompt_feedback/block_reason"))
        .and_then(|r| r.as_str())
        .filter(|r| !r.is_empty() && *r != "BLOCK_REASON_UNSPECIFIED")
    {
        return Some((
            format!("描述没过模型的内容安全审核（{reason}），被拒了。换个说法、去掉可能被误判的词再试"),
            true,
        ));
    }
    let mut texts = Vec::new();
    for cand in v.get("candidates").and_then(|c| c.as_array()).into_iter().flatten() {
        if let Some(fr) = cand
            .get("finishReason")
            .or_else(|| cand.get("finish_reason"))
            .and_then(|r| r.as_str())
        {
            if BLOCK_REASONS.iter().any(|b| fr.eq_ignore_ascii_case(b)) {
                return Some((
                    format!("生成结果没过模型的内容安全审核（{fr}），被拒了。换个说法再试"),
                    true,
                ));
            }
        }
        let parts = cand.pointer("/content/parts").and_then(|p| p.as_array());
        for part in parts.into_iter().flatten() {
            if part.get("thought").and_then(|b| b.as_bool()) == Some(true) {
                continue;
            }
            if let Some(t) = part.get("text").and_then(|t| t.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                texts.push(t);
            }
        }
    }
    if !texts.is_empty() {
        return Some((format!("模型没出图，回复：{}", preview(&texts.join(" "))), false));
    }
    None
}

/// 对话接口里带回的图：message.images[].image_url.url（OpenRouter 形状）或正文里的
/// markdown 图片 `![..](data:… / https://…)`（New API 转 Gemini 的形状，2026-10-23 实测）；
/// 严格只匹配 `![...](...)`，避免误抓普通超链接 `[说明](https://...)` 导致下载 HTML 报错
fn parse_chat_images(v: &serde_json::Value) -> Vec<Piece> {
    let mut out = Vec::new();
    let Some(msg) = v.pointer("/choices/0/message") else {
        return out;
    };
    for img in msg.get("images").and_then(|i| i.as_array()).into_iter().flatten() {
        let url = img
            .pointer("/image_url/url")
            .or_else(|| img.get("url"))
            .and_then(|u| u.as_str());
        if let Some(p) = url.and_then(piece_from_ref) {
            out.push(p);
        }
    }
    if !out.is_empty() {
        return out;
    }
    let content = match msg.get("content") {
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(serde_json::Value::Array(parts)) => parts
            .iter()
            .filter_map(|p| {
                p.pointer("/image_url/url")
                    .and_then(|u| u.as_str())
                    .map(|u| format!("![]({u})"))
                    .or_else(|| p.get("text").and_then(|t| t.as_str()).map(str::to_string))
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    };
    let mut rest = content.as_str();
    while let Some(bang) = rest.find("![") {
        let after_bang = &rest[bang + 2..];
        let Some(close_bracket) = after_bang.find(']') else {
            break;
        };
        let after_bracket = &after_bang[close_bracket + 1..];
        if let Some(after_paren) = after_bracket.strip_prefix('(') {
            let end = after_paren.find(')').unwrap_or(after_paren.len());
            if let Some(p) = piece_from_ref(&after_paren[..end]) {
                out.push(p);
            }
            rest = &after_paren[end..];
        } else {
            rest = after_bracket;
        }
    }
    out
}

/// 按文件头认图片格式；认不出的不当图片（防止把网关错误页存成 .png）
pub fn image_ext(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        Some("png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("jpg")
    } else if bytes.len() > 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("webp")
    } else if bytes.starts_with(b"GIF8") {
        Some("gif")
    } else {
        None
    }
}

fn mime_of(ext: &str) -> &'static str {
    match ext {
        "jpg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => "image/png",
    }
}

/// 从文件头读宽高（png / jpg / webp / gif），读不出返回 None；只用来核对要的分辨率到没到
fn image_dims(b: &[u8]) -> Option<(u32, u32)> {
    let be16 = |i: usize| Some(u16::from_be_bytes([*b.get(i)?, *b.get(i + 1)?]) as u32);
    let le16 = |i: usize| Some(u16::from_le_bytes([*b.get(i)?, *b.get(i + 1)?]) as u32);
    let le24 = |i: usize| Some(le16(i)? | (*b.get(i + 2)? as u32) << 16);
    match image_ext(b)? {
        "png" => {
            let w = u32::from_be_bytes(b.get(16..20)?.try_into().ok()?);
            let h = u32::from_be_bytes(b.get(20..24)?.try_into().ok()?);
            Some((w, h))
        }
        "gif" => Some((le16(6)?, le16(8)?)),
        "webp" => match b.get(12..16)? {
            b"VP8X" => Some((le24(24)? + 1, le24(27)? + 1)),
            b"VP8L" => {
                let v = u32::from_le_bytes(b.get(21..25)?.try_into().ok()?);
                Some(((v & 0x3FFF) + 1, ((v >> 14) & 0x3FFF) + 1))
            }
            _ => Some((le16(26)? & 0x3FFF, le16(28)? & 0x3FFF)),
        },
        _ => {
            // JPEG：逐段找 SOF（C0–CF，除 C4 / C8 / CC）
            let mut i = 2;
            while i + 9 < b.len() {
                if b[i] != 0xFF {
                    return None;
                }
                let marker = b[i + 1];
                if (0xC0..=0xCF).contains(&marker) && ![0xC4, 0xC8, 0xCC].contains(&marker) {
                    return Some((be16(i + 7)?, be16(i + 5)?));
                }
                i += 2 + be16(i + 2)? as usize;
            }
            None
        }
    }
}

/// PNG 里透明（alpha < 250）像素的占比；不是 PNG 或解不开返回 None，没有 alpha 通道返回 0
fn png_transparent_share(bytes: &[u8]) -> Option<f64> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().ok()?;
    let mut buf = vec![0; reader.output_buffer_size()?];
    let info = reader.next_frame(&mut buf).ok()?;
    let samples = match info.color_type {
        png::ColorType::Rgba => 4,
        png::ColorType::GrayscaleAlpha => 2,
        _ => return Some(0.0),
    };
    let px = &buf[..info.buffer_size()];
    let total = px.len() / samples;
    let clear = px.chunks_exact(samples).filter(|p| p[samples - 1] < 250).count();
    (total > 0).then(|| clear as f64 / total as f64)
}

/// 这次实际生效、要核对的出图要求（网关拒收被去掉的选项不在里面）
struct Wanted<'a> {
    size: Option<&'a str>,
    resolution: Option<Resolution>,
    transparent: bool,
}

/// 网关接了参数不等于照做（2026-10-30 实测：gpt-image-2 在中转上不论 --size 都出 1254x1254）：
/// 按实际出的图核对画幅、分辨率、透明底，对不上的写进 note，免得 Agent 把不合要求的图当成品交出去
fn check_images(images: &[GenImage], want: &Wanted) -> Vec<String> {
    let mut notes = Vec::new();
    let Some(first) = images.first() else {
        return notes;
    };
    if let Some((w, h)) = image_dims(&first.bytes) {
        let (w, h) = (w as f64, h as f64);
        if let Some((rw, rh)) = want.size.and_then(parse_size) {
            if ((w / h) / (rw / rh) - 1.0).abs() > 0.08 {
                notes.push(format!(
                    "要的画幅是 {}，实际出的是 {w}x{h}：这个模型（或网关）不按 --size 出画幅，要指定画幅请换模型",
                    want.size.unwrap_or_default().trim()
                ));
            }
        }
        if let Some(res) = want.resolution {
            if w.max(h) * 10.0 < res.long_edge() as f64 * 9.0 {
                notes.push(format!("要的是 {}，模型实际只出了 {w}x{h}（这个模型到不了这档，要更大请换模型）", res.label()));
            }
        }
    }
    if want.transparent {
        match png_transparent_share(&first.bytes) {
            _ if first.ext != "png" => notes.push(format!("透明底没成：模型回的是 {} 图，没有透明通道", first.ext)),
            Some(share) if share == 0.0 => notes.push("透明底没成：图里没有透明像素".into()),
            _ => {}
        }
    }
    notes
}

// ===== 解析配置 =====

/// 一次出图要用的连接：网关地址、密钥、Header，与模型
pub struct Target {
    pub gateway_id: String,
    pub gateway_name: String,
    pub no_auth: bool,
    pub openai_base: Option<String>,
    pub gemini_base: Option<String>,
    pub headers: Vec<(String, String)>,
    pub model: String,
}

fn target_from_gateway(gw: &crate::profiles::Gateway, model: &str) -> Target {
    use crate::gateway_store::{slot_url, Slot};
    let pick = |order: &[Slot]| {
        order
            .iter()
            .find_map(|s| slot_url(&gw.slots, *s))
            .map(str::to_string)
    };
    let openai_base = pick(&[Slot::Openai, Slot::Responses, Slot::Anthropic]).or_else(|| {
        // 仅填了 Gemini 槽（如官方 Google API）且要调 Imagen 时，退用 Gemini OpenAI 兼容端点
        slot_url(&gw.slots, Slot::Gemini).map(|g| {
            let root = crate::models::strip_trailing_version_segment(g.trim().trim_end_matches('/'));
            format!("{}/v1beta/openai", root.trim_end_matches('/'))
        })
    });
    Target {
        gateway_id: gw.id.clone(),
        gateway_name: gw.name.clone(),
        no_auth: gw.no_auth,
        openai_base,
        gemini_base: pick(&[Slot::Gemini, Slot::Openai, Slot::Responses]),
        // Header 值 = Mesa 进程环境变量（网关只存变量名，同 agents.rs apply_request_policy_env）
        headers: gw
            .header_env
            .iter()
            .filter_map(|(h, var)| {
                std::env::var(var)
                    .ok()
                    .filter(|v| !v.is_empty())
                    .map(|v| (h.clone(), v))
            })
            .collect(),
        model: model.to_string(),
    }
}

fn gateway_has_model(gw: &crate::profiles::Gateway, model: &str) -> bool {
    gw.models.iter().any(|m| m.id == model && m.status != "stale")
}

/// 模型挑选：显式指定的模型优先在默认网关找，找不到再去别的网关目录里找；
/// 都没有就仍用默认网关（目录可能不全，让网关自己回话）
fn resolve_target_in(
    gateways: &[crate::profiles::Gateway],
    default_gateway: Option<&str>,
    default_model: Option<&str>,
    model_override: Option<&str>,
) -> Result<Target, String> {
    let default_gw = default_gateway.and_then(|id| gateways.iter().find(|g| g.id == id));
    let model = model_override
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .or(default_model.map(str::trim).filter(|m| !m.is_empty()));
    let Some(model) = model else {
        return Err(NOT_CONFIGURED.into());
    };
    if let Some(gw) = default_gw.filter(|g| gateway_has_model(g, model)) {
        return Ok(target_from_gateway(gw, model));
    }
    if let Some(gw) = gateways.iter().find(|g| gateway_has_model(g, model)) {
        return Ok(target_from_gateway(gw, model));
    }
    if let Some(gw) = default_gw {
        return Ok(target_from_gateway(gw, model));
    }
    if default_gateway.is_some() {
        return Err("设置里选的出图网关已经不在了：到 Mesa 连接页左栏「出图模型」重新选一个".into());
    }
    Err(format!(
        "没有哪个网关的模型目录里有 {model}：到 Mesa 连接页左栏「出图模型」选一个网关"
    ))
}

const NOT_CONFIGURED: &str =
    "还没配置出图模型：到 Mesa 连接页左栏「出图模型」选一个（各家网关目录里的出图模型都能选）";

pub fn resolve_target(model_override: Option<&str>) -> Result<Target, String> {
    let chat = crate::image_gen_chat::current_tab().and_then(|t| crate::image_gen_chat::choice_for_tab(&t));
    let s = crate::settings::read_current();
    let gateways = crate::gateway_store::load_gateways()?;
    resolve_target_for_chat(
        &gateways,
        s.image_gen_gateway_id.as_deref(),
        s.image_gen_model.as_deref(),
        chat.as_ref(),
        model_override,
    )
}

/// 顺序 `--model` > 这个对话在输入框胶囊里选的（image_gen_chat.rs）> 连接页默认。
/// 对话选的网关已删：按模型名去别的网关目录找，不报「设置里选的网关不在了」
fn resolve_target_for_chat(
    gateways: &[crate::profiles::Gateway],
    default_gateway: Option<&str>,
    default_model: Option<&str>,
    chat: Option<&crate::image_gen_chat::ChatChoice>,
    model_override: Option<&str>,
) -> Result<Target, String> {
    let overridden = model_override.is_some_and(|m| !m.trim().is_empty());
    match chat.filter(|c| !overridden && !c.model.trim().is_empty()) {
        Some(c) => {
            let gw = gateways
                .iter()
                .any(|g| g.id == c.gateway_id)
                .then_some(c.gateway_id.as_str());
            resolve_target_in(gateways, gw, Some(c.model.as_str()), None)
        }
        None => resolve_target_in(gateways, default_gateway, default_model, model_override),
    }
}

// ===== 请求 =====

#[derive(Default)]
pub struct GenRequest {
    pub prompt: String,
    pub size: Option<String>,
    pub n: u32,
    /// 改图：在这几张图上改（--image，可多张）；空 = 文生图
    pub images: Vec<InputImage>,
    pub quality: Option<Quality>,
    pub resolution: Option<Resolution>,
    pub transparent: bool,
}

/// 改图的输入图：字节 + 按文件头认出的格式
pub struct InputImage {
    pub bytes: Vec<u8>,
    pub ext: &'static str,
}

impl InputImage {
    fn data_url(&self) -> String {
        format!(
            "data:{};base64,{}",
            mime_of(self.ext),
            base64::engine::general_purpose::STANDARD.encode(&self.bytes)
        )
    }
}

/// 改图输入单张上限（与聊天层读图同档）
const INPUT_IMAGE_CAP: u64 = 20 * 1024 * 1024;
/// 一次最多带几张参考图
const INPUT_IMAGE_MAX: usize = 4;

/// 读一张改图输入：只认真图片（按文件头），超限拒绝
pub fn load_input_image(path: &Path) -> Result<InputImage, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("读不了图片 {}: {e}", path.display()))?;
    if meta.len() > INPUT_IMAGE_CAP {
        return Err(format!("图片 {} 超过 20 MB", path.display()));
    }
    let bytes = std::fs::read(path).map_err(|e| format!("读不了图片 {}: {e}", path.display()))?;
    let ext = image_ext(&bytes).ok_or_else(|| format!("{} 不是 png / jpg / webp / gif 图片", path.display()))?;
    Ok(InputImage { bytes, ext })
}

/// 豆包 Seedream / SeedEdit 的改图是出图接口里带 `image` 字段（火山方舟口径），不走 /images/edits
fn edits_via_generations(model: &str) -> bool {
    let t = tokens(model);
    any_prefix(&t, &["seedream", "seededit"])
}

/// 手拼 multipart/form-data（/images/edits 用；不为这一处给 reqwest 加 multipart 特性）
fn multipart_body(fields: &[(&str, String)], files: &[(&str, &InputImage)]) -> (String, Vec<u8>) {
    let boundary = format!("mesa-{}", uuid::Uuid::new_v4().simple());
    let mut body = Vec::new();
    for (name, value) in fields {
        body.extend_from_slice(
            format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n").as_bytes(),
        );
    }
    for (i, (name, img)) in files.iter().enumerate() {
        body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"; filename=\"image-{}.{}\"\r\nContent-Type: {}\r\n\r\n",
                i + 1,
                img.ext,
                mime_of(img.ext)
            )
            .as_bytes(),
        );
        body.extend_from_slice(&img.bytes);
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    (format!("multipart/form-data; boundary={boundary}"), body)
}

pub struct GenImage {
    pub bytes: Vec<u8>,
    pub ext: &'static str,
}

pub struct GenOutcome {
    pub images: Vec<GenImage>,
    pub protocol: Protocol,
    /// 走了退路（Gemini 原生不通改用对话接口）时说一句
    pub note: Option<String>,
}

fn preview(text: &str) -> String {
    let flat: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let red = crate::sessions::redact_sensitive_text(&flat);
    if red.chars().count() > 300 {
        format!("{}…", red.chars().take(300).collect::<String>())
    } else {
        red
    }
}

/// 内容被模型方的安全审核拦下：认错误码，认不出再看原文里的常见说法
fn safety_blocked(code: Option<&str>, msg: &str) -> bool {
    let code_hit = code.is_some_and(|c| {
        ["moderation_blocked", "content_policy_violation", "content_filter", "safety"]
            .iter()
            .any(|k| c.eq_ignore_ascii_case(k) || c.to_ascii_lowercase().contains(k))
    });
    let m = msg.to_ascii_lowercase();
    code_hit
        || ["safety system", "content policy", "moderation", "safety_violations", "content_filter"]
            .iter()
            .any(|k| m.contains(k))
}

/// 网关回的错误：优先取 error.message，再退原文开头（脱敏）。
/// 安全审核拒绝不以「HTTP 4」开头，免得被当成参数不认去掉参数重发
fn error_text(status: reqwest::StatusCode, body: &str) -> String {
    let v = serde_json::from_str::<serde_json::Value>(body).ok();
    let pick = |ptrs: &[&str]| {
        v.as_ref()
            .and_then(|v| ptrs.iter().find_map(|p| v.pointer(p)).and_then(|m| m.as_str()).map(str::to_string))
    };
    let msg = pick(&["/error/message", "/message", "/msg"]);
    let code = pick(&["/error/code", "/code"]);
    let raw = format!("HTTP {}：{}", status.as_u16(), preview(msg.as_deref().unwrap_or(body)));
    if status.is_client_error() && safety_blocked(code.as_deref(), msg.as_deref().unwrap_or(body)) {
        format!("描述没过模型的内容安全审核，被拒了（不是连接或参数问题）。换个说法、去掉可能被误判的词再试。原文：{raw}")
    } else {
        raw
    }
}

fn outbound_proxy_url() -> Option<String> {
    if cfg!(test) {
        return None;
    }
    let s = crate::settings::read_current();
    s.outbound_proxy
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty() && crate::settings::validate_outbound_proxy(p).is_ok())
        .map(str::to_string)
}

fn proxy_client(timeout_secs: u64) -> Result<Option<reqwest::Client>, String> {
    let Some(proxy) = outbound_proxy_url() else {
        return Ok(None);
    };
    let client = reqwest::Client::builder()
        .proxy(reqwest::Proxy::all(&proxy).map_err(|e| format!("出网代理不可用：{e}"))?)
        .timeout(Duration::from_secs(timeout_secs))
        .connect_timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败: {e}"))?;
    Ok(Some(client))
}

async fn post_json(
    client: &reqwest::Client,
    url: &str,
    target: &Target,
    key: Option<&str>,
    body: &serde_json::Value,
    gemini: bool,
    wait_secs: u64,
) -> Result<serde_json::Value, String> {
    send_with_proxy(client, wait_secs, target, key, gemini, |c| c.post(url).json(body)).await
}

async fn post_multipart(
    client: &reqwest::Client,
    url: &str,
    target: &Target,
    key: Option<&str>,
    (content_type, body): (String, Vec<u8>),
    wait_secs: u64,
) -> Result<serde_json::Value, String> {
    send_with_proxy(client, wait_secs, target, key, false, |c| {
        c.post(url)
            .header(reqwest::header::CONTENT_TYPE, content_type.as_str())
            .body(body.clone())
    })
    .await
}

/// 发请求并解析 JSON：直连在建连阶段失败或建连超时（< 20 秒）且设置里配了出网代理时，自动经代理重试一次；
/// 长时间出图等待超时（5 / 10 分钟）不经代理重发，避免白等两轮
async fn send_with_proxy<F>(
    client: &reqwest::Client,
    wait_secs: u64,
    target: &Target,
    key: Option<&str>,
    gemini: bool,
    build: F,
) -> Result<serde_json::Value, String>
where
    F: Fn(&reqwest::Client) -> reqwest::RequestBuilder,
{
    let apply = |mut req: reqwest::RequestBuilder| {
        if let Some(k) = key {
            req = req.bearer_auth(k);
            if gemini {
                req = req.header("x-goog-api-key", k);
            }
        }
        for (h, v) in &target.headers {
            req = req.header(h.as_str(), v.as_str());
        }
        req
    };
    let started = Instant::now();
    let resp = match apply(build(client)).send().await {
        Ok(r) => r,
        Err(e) if e.is_connect() || (e.is_timeout() && started.elapsed() < Duration::from_secs(20)) => {
            if let Some(via) = proxy_client(wait_secs)? {
                apply(build(&via)).send().await.map_err(|e2| {
                    if e2.is_timeout() {
                        "经出网代理等到超时网关还没出图，已放弃（4K 最多等 10 分钟，其余 5 分钟）".to_string()
                    } else {
                        format!("连不上网关（直连和出网代理都不通）：{}", preview(&e2.to_string()))
                    }
                })?
            } else {
                return Err(format!(
                    "连不上网关：{}（若需走代理，请到 Mesa 设置 → 网络 填出网代理）",
                    preview(&e.to_string())
                ));
            }
        }
        Err(e) if e.is_timeout() => {
            return Err("等到超时网关还没出图，已放弃（4K 最多等 10 分钟，其余 5 分钟）".to_string());
        }
        Err(e) => return Err(format!("连不上网关：{}", preview(&e.to_string()))),
    };
    let status = resp.status();
    let bytes = crate::storage::response_bytes(resp, 64 * 1024 * 1024).await?;
    let text = String::from_utf8_lossy(&bytes);
    if !status.is_success() {
        return Err(error_text(status, &text));
    }
    serde_json::from_str(&text).map_err(|_| format!("网关回的不是 JSON：{}", preview(&text)))
}

/// 拿图片地址：签名地址不带任何鉴权头（密钥不发给第三方存储）。
/// 先直连；连不上且设置里配了出网代理，再经代理拿一次（imgen.x.ai 国内直连超时，2026-10-23 实测）
async fn download(client: &reqwest::Client, url: &str) -> Result<Vec<u8>, String> {
    let direct = client
        .get(url)
        .timeout(Duration::from_secs(90))
        .send()
        .await;
    let resp = match direct {
        Ok(r) => r,
        Err(e) if e.is_connect() || e.is_timeout() => {
            let Some(via) = proxy_client(90)? else {
                return Err(format!(
                    "下载图片失败（连不上 {}；要走代理的话到 Mesa 设置 → 网络 填出网代理）",
                    host_of(url)
                ));
            };
            via.get(url)
                .send()
                .await
                .map_err(|e| format!("下载图片失败（直连和出网代理都不通）：{}", preview(&e.to_string())))?
        }
        Err(e) => return Err(format!("下载图片失败：{}", preview(&e.to_string()))),
    };
    if !resp.status().is_success() {
        return Err(format!("下载图片失败：HTTP {}", resp.status().as_u16()));
    }
    crate::storage::response_bytes(resp, 64 * 1024 * 1024).await
}

fn host_of(url: &str) -> String {
    reqwest::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .unwrap_or_else(|| "图片地址".into())
}

async fn materialize(client: &reqwest::Client, pieces: Vec<Piece>) -> Result<Vec<GenImage>, String> {
    let mut out = Vec::new();
    for p in pieces {
        let bytes = match p {
            Piece::Bytes(b) => b,
            Piece::Url(u) => download(client, &u).await?,
        };
        let Some(ext) = image_ext(&bytes) else {
            return Err("网关回的内容不是图片".into());
        };
        out.push(GenImage { bytes, ext });
    }
    Ok(out)
}

pub async fn generate(target: &Target, req: &GenRequest) -> Result<GenOutcome, String> {
    let prompt = req.prompt.trim();
    if prompt.is_empty() {
        return Err("出图要一段描述（--prompt）".into());
    }
    // 只读取钥、不拿配置锁：helper 在 Agent 沙箱里被调起，Windows 上 Codex 沙箱不许写
    // Mesa 配置目录，开 locks/profiles.lock 就是「拒绝访问 (os error 5)」
    let key = if target.no_auth {
        None
    } else {
        Some(crate::profiles::read_key_file_only(&target.gateway_id)?.ok_or_else(|| {
            format!("网关「{}」没存密钥：到 Mesa 连接页补上", target.gateway_name)
        })?)
    };
    let n = req.n.clamp(1, 4);
    // 4K 图慢（2026-10-30 实测 gemini-nano-banana-2.1 4K 一张 218 秒），放宽到 10 分钟
    let wait = if req.resolution == Some(Resolution::K4) { 600 } else { 300 };
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(wait))
        // 连接阶段单独限时：直连不通时尽快改走出网代理
        .connect_timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败: {e}"))?;
    let protocol = protocol_for(&target.model);
    let mut want = Wanted { size: req.size.as_deref(), resolution: req.resolution, transparent: req.transparent };
    match protocol {
        Protocol::OpenAiImages => {
            let base = target
                .openai_base
                .as_deref()
                .ok_or_else(|| format!("网关「{}」没填 OpenAI 地址", target.gateway_name))?;
            let mut flags = OpenAiFlags::all();
            let first = openai_options(&target.model, req, flags);
            let mut notes = first.notes.clone();
            if !first.active.contains(&DropOption::Transparent) {
                want.transparent = false; // 不支持的已在 note 里说过
            }
            let mut opts = first;
            let mut dropped_notes: Vec<String> = Vec::new();
            let mut first_err: Option<(String, &'static str)> = None;
            let images = loop {
                let res = if flags.single_n && n > 1 {
                    let results = join_all(
                        (0..n)
                            .map(|_| {
                                Box::pin(openai_request(&client, target, key.as_deref(), req, base, &opts, 1, wait))
                                    as BoxFut<'_, Result<serde_json::Value, String>>
                            })
                            .collect(),
                    )
                    .await;
                    let mut all = Vec::new();
                    let mut partial_err = None;
                    for r in results {
                        match r {
                            Ok(v) => all.extend(materialize(&client, parse_openai_images(&v)).await?),
                            Err(e) => {
                                partial_err.get_or_insert(e);
                            }
                        }
                    }
                    if all.is_empty() {
                        Err(partial_err.unwrap_or_else(|| "网关回话里没有图片".into()))
                    } else {
                        if let (true, Some(e)) = ((all.len() as u32) < n, &partial_err) {
                            notes.push(format!("要 {n} 张只出了 {} 张，其余失败：{e}", all.len()));
                        }
                        Ok(all)
                    }
                } else {
                    match openai_request(&client, target, key.as_deref(), req, base, &opts, n, wait).await {
                        Ok(v) => {
                            let imgs = materialize(&client, parse_openai_images(&v)).await?;
                            if imgs.is_empty() {
                                Err(format!("网关回话里没有图片：{}", preview(&v.to_string())))
                            } else {
                                Ok(imgs)
                            }
                        }
                        Err(e) => Err(e),
                    }
                };
                match res {
                    Ok(imgs) => break imgs,
                    Err(e) if rejected_request(&e) && dropped_notes.len() < 4 => {
                        let Some(drop_opt) = next_drop_option(&opts, &flags, &e, n) else {
                            return Err(match first_err {
                                Some((e0, label)) => format!("带{label}：{e0}；退让后：{e}"),
                                None => e,
                            });
                        };
                        first_err.get_or_insert((e.clone(), drop_opt.label()));
                        match drop_opt {
                            DropOption::Resolution => {
                                flags.resolution = false;
                                want.resolution = None;
                                dropped_notes.push(format!("网关不认分辨率参数（{e}），已按原画幅/默认分辨率出图"));
                            }
                            DropOption::Quality => {
                                flags.quality = false;
                                dropped_notes.push(format!("网关不认画质参数（{e}），已去掉画质参数重试"));
                            }
                            DropOption::Transparent => {
                                flags.transparent = false;
                                want.transparent = false;
                                dropped_notes.push(format!("网关不认透明背景参数（{e}），已按普通底色重试"));
                            }
                            DropOption::Size => {
                                flags.size = false;
                                want.size = None;
                                dropped_notes.push(format!("网关不认画幅参数（{e}），已按模型默认画幅重试"));
                            }
                            DropOption::SingleN => {
                                flags.single_n = true;
                                dropped_notes.push("网关不支持一次出多张，已拆成逐张并发出图".into());
                            }
                        }
                        opts = openai_options(&target.model, req, flags);
                    }
                    Err(e) => {
                        return Err(match first_err {
                            Some((e0, label)) => format!("带{label}：{e0}；退让后：{e}"),
                            None => e,
                        });
                    }
                }
            };
            notes.extend(dropped_notes);
            notes.extend(check_images(&images, &want));
            Ok(GenOutcome { images, protocol, note: join_notes(notes) })
        }
        Protocol::Gemini => {
            let mut notes = Vec::new();
            if req.quality.is_some() {
                notes.push(format!("{} 没有画质档位，--quality 没生效；要更清晰用 --resolution", target.model));
            }
            if req.transparent {
                notes.push(format!("{} 不支持透明背景，出的是普通底色；要透明底请换 gpt-image 系模型", target.model));
                want.transparent = false;
            }
            let mut images = Vec::new();
            let mut native_err = None;
            let mut blocked_by_safety = false;
            if let Some(base) = target.gemini_base.as_deref() {
                // 原生接口一次一张：要几张就同时发几次；带分辨率被拒时去掉重发被拒的那几张（老模型不认 imageSize）
                let url = gemini_url(base, &target.model);
                let mut sized = req.resolution.is_some();
                let mut pending = n;
                loop {
                    let body = gemini_body(prompt, req, sized);
                    let results = join_all(
                        (0..pending)
                            .map(|_| Box::pin(post_json(&client, &url, target, key.as_deref(), &body, true, wait)) as BoxFut<'_, Result<serde_json::Value, String>>)
                            .collect(),
                    )
                    .await;
                    let mut rejected = None;
                    pending = 0;
                    for r in results {
                        match r {
                            Ok(v) => {
                                let pieces = parse_gemini(&v);
                                if pieces.is_empty() {
                                    if let Some((reason, is_safety)) = gemini_refusal(&v) {
                                        if is_safety {
                                            blocked_by_safety = true;
                                        }
                                        native_err.get_or_insert(reason);
                                    }
                                } else {
                                    images.extend(materialize(&client, pieces).await?);
                                }
                            }
                            Err(e) if sized && rejected_request(&e) => {
                                pending += 1;
                                rejected.get_or_insert(e);
                            }
                            Err(e) => {
                                if e.starts_with("描述没过模型的内容安全审核") {
                                    blocked_by_safety = true;
                                }
                                native_err.get_or_insert(e);
                            }
                        }
                    }
                    match rejected {
                        Some(e) => {
                            notes.push(format!("网关不认分辨率参数（{e}），已去掉按模型默认出图"));
                            want.resolution = None;
                            sized = false;
                        }
                        None => break,
                    }
                }
            }
            if !images.is_empty() {
                if let (true, Some(e)) = ((images.len() as u32) < n, &native_err) {
                    notes.push(format!("要 {n} 张只出了 {} 张，其余失败：{e}", images.len()));
                }
                notes.extend(check_images(&images, &want));
                return Ok(GenOutcome { images, protocol, note: join_notes(notes) });
            }
            if blocked_by_safety {
                return Err(native_err.unwrap_or_else(|| "描述没过模型的内容安全审核，被拒了".into()));
            }
            // 退路：OpenAI 兼容的对话接口（多数中转把 Gemini 出图挂在这里）
            let Some(base) = target.openai_base.as_deref() else {
                return Err(native_err.unwrap_or_else(|| "Gemini 原生接口没回图片".into()));
            };
            let content = if req.images.is_empty() {
                serde_json::json!(prompt)
            } else {
                let mut parts = vec![serde_json::json!({ "type": "text", "text": prompt })];
                for img in &req.images {
                    parts.push(serde_json::json!({ "type": "image_url", "image_url": { "url": img.data_url() } }));
                }
                serde_json::json!(parts)
            };
            let chat = serde_json::json!({
                "model": target.model,
                "messages": [{ "role": "user", "content": content }],
            });
            let url = openai_url(base, "chat/completions");
            let results = join_all(
                (0..n)
                    .map(|_| Box::pin(post_json(&client, &url, target, key.as_deref(), &chat, false, wait)) as BoxFut<'_, Result<serde_json::Value, String>>)
                    .collect(),
            )
            .await;
            let mut fallback = Vec::new();
            let mut chat_err = None;
            for r in results {
                match r {
                    Ok(v) => fallback.extend(materialize(&client, parse_chat_images(&v)).await?),
                    Err(e) => {
                        chat_err.get_or_insert(e);
                    }
                }
            }
            if fallback.is_empty() {
                return Err(match (native_err, chat_err) {
                    (Some(a), Some(b)) => format!("Gemini 原生接口：{a}；对话接口：{b}"),
                    (Some(a), None) => a,
                    (None, Some(b)) => b,
                    _ => "Gemini 原生接口和对话接口都没回图片（这个模型可能不出图）".into(),
                });
            }
            notes.insert(0, "Gemini 原生接口不通，改用对话接口取的图".into());
            if req.resolution.is_some() || req.size.is_some() {
                notes.push("对话接口带不了画幅和分辨率，按模型默认出的".into());
            }
            if let (true, Some(e)) = ((fallback.len() as u32) < n, &chat_err) {
                notes.push(format!("要 {n} 张只出了 {} 张，其余失败：{e}", fallback.len()));
            }
            want.size = None;
            want.resolution = None;
            notes.extend(check_images(&fallback, &want));
            Ok(GenOutcome { images: fallback, protocol, note: join_notes(notes) })
        }
    }
}

type BoxFut<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

/// 几个请求同时等，按原顺序交回结果（不另起任务、不借用 futures 依赖的最小 join_all）
async fn join_all<T>(mut futs: Vec<BoxFut<'_, T>>) -> Vec<T> {
    let mut out: Vec<Option<T>> = futs.iter().map(|_| None).collect();
    std::future::poll_fn(|cx| {
        let mut pending = false;
        for (fut, slot) in futs.iter_mut().zip(out.iter_mut()) {
            if slot.is_none() {
                match fut.as_mut().poll(cx) {
                    std::task::Poll::Ready(v) => *slot = Some(v),
                    std::task::Poll::Pending => pending = true,
                }
            }
        }
        if pending { std::task::Poll::Pending } else { std::task::Poll::Ready(()) }
    })
    .await;
    out.into_iter().flatten().collect()
}

fn join_notes(notes: Vec<String>) -> Option<String> {
    (!notes.is_empty()).then(|| notes.join("；"))
}

/// OpenAI 出图接口一次请求：文生图走 generations；改图走 edits（multipart），仅在端点/方法/参数被拒时退回 generations 带 image 字段；
/// 豆包是 generations 带 image（火山方舟口径）
#[allow(clippy::too_many_arguments)]
async fn openai_request(
    client: &reqwest::Client,
    target: &Target,
    key: Option<&str>,
    req: &GenRequest,
    base: &str,
    opts: &OpenAiOptions,
    count: u32,
    wait_secs: u64,
) -> Result<serde_json::Value, String> {
    let n = count.clamp(1, 4);
    let prompt = req.prompt.trim();
    let mut body = serde_json::json!({ "model": target.model, "prompt": prompt, "n": n });
    if let Some(size) = &opts.size {
        body["size"] = serde_json::json!(size);
    }
    for (k, v) in &opts.fields {
        body[*k] = v.clone();
    }
    // 改图带的参考图写进出图接口的 image 字段（data URL；一张给字符串、多张给数组）
    let with_images = |mut body: serde_json::Value| {
        let urls: Vec<String> = req.images.iter().map(InputImage::data_url).collect();
        body["image"] = if urls.len() == 1 { serde_json::json!(urls[0]) } else { serde_json::json!(urls) };
        body
    };
    let gen_url = openai_url(base, "images/generations");
    if req.images.is_empty() {
        return post_json(client, &gen_url, target, key, &body, false, wait_secs).await;
    }
    if edits_via_generations(&target.model) {
        return post_json(client, &gen_url, target, key, &with_images(body), false, wait_secs).await;
    }
    let mut fields = vec![("model", target.model.clone()), ("prompt", prompt.to_string()), ("n", n.to_string())];
    if let Some(size) = &opts.size {
        fields.push(("size", size.clone()));
    }
    for (k, v) in &opts.fields {
        fields.push((k, v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string())));
    }
    let name = if req.images.len() == 1 { "image" } else { "image[]" };
    let files: Vec<(&str, &InputImage)> = req.images.iter().map(|i| (name, i)).collect();
    let edits_url = openai_url(base, "images/edits");
    match post_multipart(client, &edits_url, target, key, multipart_body(&fields, &files), wait_secs).await {
        Ok(v) => Ok(v),
        Err(edit_err) if should_try_gen_edit_fallback(&edit_err) => {
            post_json(client, &gen_url, target, key, &with_images(body), false, wait_secs)
                .await
                .map_err(|e| format!("改图接口：{edit_err}；出图接口带图：{e}"))
        }
        Err(edit_err) => Err(edit_err),
    }
}

/// Gemini 原生请求体：画幅取 --size 最接近的比例，分辨率写 imageSize（sized=false 时不带）
fn gemini_body(prompt: &str, req: &GenRequest, sized: bool) -> serde_json::Value {
    let mut config = serde_json::json!({ "responseModalities": ["TEXT", "IMAGE"] });
    let mut image_config = serde_json::Map::new();
    if let Some(ar) = req.size.as_deref().and_then(aspect_ratio) {
        image_config.insert("aspectRatio".into(), serde_json::json!(ar));
    }
    if let Some(res) = req.resolution.filter(|_| sized) {
        image_config.insert("imageSize".into(), serde_json::json!(res.label()));
    }
    if !image_config.is_empty() {
        config["imageConfig"] = serde_json::Value::Object(image_config);
    }
    let mut parts = vec![serde_json::json!({ "text": prompt })];
    for img in &req.images {
        parts.push(serde_json::json!({ "inlineData": {
            "mimeType": mime_of(img.ext),
            "data": base64::engine::general_purpose::STANDARD.encode(&img.bytes),
        } }));
    }
    serde_json::json!({
        "contents": [{ "role": "user", "parts": parts }],
        "generationConfig": config,
    })
}

// ===== 落盘 =====

/// 写图片：扩展名按实际格式改正（不把 jpg 存成 .png）；目标已存在时加 -2、-3，不覆盖；
/// 多张时依次加 -1、-2
pub fn save_images(images: &[GenImage], out: &Path) -> Result<Vec<PathBuf>, String> {
    let dir = out.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    std::fs::create_dir_all(dir).map_err(|e| format!("创建目录 {} 失败: {e}", dir.display()))?;
    let stem = out
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("image")
        .to_string();
    let mut saved = Vec::new();
    for (i, img) in images.iter().enumerate() {
        let base = if images.len() > 1 { format!("{stem}-{}", i + 1) } else { stem.clone() };
        let mut path = dir.join(format!("{base}.{}", img.ext));
        let mut k = 2;
        while path.exists() {
            path = dir.join(format!("{base}-{k}.{}", img.ext));
            k += 1;
        }
        std::fs::write(&path, &img.bytes).map_err(|e| format!("写入 {} 失败: {e}", path.display()))?;
        saved.push(path);
    }
    Ok(saved)
}

// ===== helper 定位与 PTY 注入 =====

/// 随包 helper（mesa_helper）的路径。试跑 `image --probe` 认得出图子命令才算数（旧 helper 不认）。
pub fn helper_exe() -> Option<PathBuf> {
    use std::sync::OnceLock;
    static CACHE: OnceLock<Option<PathBuf>> = OnceLock::new();
    CACHE.get_or_init(|| find_bundled_helper("image")).clone()
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct HelperFileSig {
    len: u64,
    mtime_ns: i128,
}

#[derive(Clone)]
enum CachedHelperEntry {
    Found { path: PathBuf, sig: HelperFileSig },
    Missing { probed_at: std::time::Instant },
}

fn helper_file_sig(path: &Path) -> Option<HelperFileSig> {
    let md = std::fs::metadata(path).ok()?;
    if !md.is_file() || md.len() == 0 {
        return None;
    }
    let mtime_ns = md
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as i128)
        .unwrap_or(0);
    Some(HelperFileSig {
        len: md.len(),
        mtime_ns,
    })
}

fn cached_helper_lookup(
    cache: &std::sync::Mutex<std::collections::HashMap<String, CachedHelperEntry>>,
    mode: &str,
    negative_ttl: Option<std::time::Duration>,
    probe: impl FnOnce(&str) -> Option<PathBuf>,
) -> Option<PathBuf> {
    {
        let guard = cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = guard.get(mode) {
            match entry {
                CachedHelperEntry::Found { path, sig } => {
                    if helper_file_sig(path).as_ref() == Some(sig) {
                        return Some(path.clone());
                    }
                }
                CachedHelperEntry::Missing { probed_at } => {
                    if negative_ttl.is_none_or(|ttl| probed_at.elapsed() < ttl) {
                        return None;
                    }
                }
            }
        }
    }
    // 探测子进程期间不持锁，避免不同 mode 或并发请求互相等待
    let found = probe(mode);
    let next = match &found {
        Some(path) => helper_file_sig(path)
            .map(|sig| CachedHelperEntry::Found { path: path.clone(), sig })
            .unwrap_or_else(|| CachedHelperEntry::Missing { probed_at: std::time::Instant::now() }),
        None => CachedHelperEntry::Missing { probed_at: std::time::Instant::now() },
    };
    let mut guard = cache.lock().unwrap_or_else(|e| e.into_inner());
    guard.insert(mode.to_string(), next);
    found
}

/// 找随包 helper 并试跑 `<mode> --probe`（带按 mode 的进程内缓存 + 文件指纹校验）。
/// 打包版：与主程序同目录（Tauri sidecar 去掉 triple 后缀）。开发态：target/debug/mesa_helper(.exe)
/// 会被 tauri-build 用 binaries/ 里的 sidecar 覆盖——没打过包是 0 字节占位，打过包是那次的旧 release
/// （Mac 实测 2026-10-26：开发版一直用着前一天打包的 helper），所以开发态先找 deps/ 里 cargo 刚建的真身：
/// Windows 上名字不带哈希，macOS / Linux 是 `mesa_helper-<哈希>`（cargo test 的测试壳同名，试跑认不出来跳过），
/// 按修改时间新的先试。测试二进制本身就在 deps/，再往上找一层。
/// 命中缓存后仅做一次 metadata 指纹比对（零子进程）；开发态重编或删掉 helper 会自动失效重探。
pub(crate) fn find_bundled_helper(mode: &str) -> Option<PathBuf> {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};
    static PROBE_CACHE: OnceLock<Mutex<HashMap<String, CachedHelperEntry>>> = OnceLock::new();
    let cache = PROBE_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    // 打包版 sidecar 在进程期不会凭空出现，None 永久缓存；开发态 15s 后重探，兼顾热编后免重启
    let negative_ttl = cfg!(debug_assertions).then(|| std::time::Duration::from_secs(15));
    cached_helper_lookup(cache, mode, negative_ttl, probe_bundled_helper_uncached)
}

fn probe_bundled_helper_uncached(mode: &str) -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    let ext = if cfg!(windows) { ".exe" } else { "" };
    let triple = env!("TAURI_ENV_TARGET_TRIPLE");
    let names = [format!("mesa_helper{ext}"), format!("mesa_helper-{triple}{ext}")];
    let mut candidates: Vec<PathBuf> = Vec::new();
    for (d, scan_deps) in helper_search_dirs(dir, cfg!(debug_assertions)) {
        if scan_deps {
            candidates.extend(cargo_built_helpers(&d, ext));
        }
        candidates.extend(names.iter().map(|n| d.join(n)));
    }
    let mut seen = std::collections::HashSet::new();
    candidates.retain(|p| seen.insert(p.clone()));
    candidates.into_iter().find(|p| {
        std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.len() > 0)
            && crate::process::background_command(p)
                .args([mode, "--probe"])
                .stdin(std::process::Stdio::null())
                .output()
                .is_ok_and(|o| o.status.success() && String::from_utf8_lossy(&o.stdout).trim() == "ok")
    })
}

/// 找 helper 的目录，近的在前；`bool` 表示要不要按 cargo 产物名扫一遍（只在开发态的 `deps/`）。
/// 打包版 sidecar 就在可执行文件旁边（或上一级）。开发态 `cargo build --bin mesa_helper` 的成品在 `target/<profile>/`：
/// 老布局 lib 测试程序在 `target/<profile>/deps/`；Rust 1.100 起的新布局落在 `target/<profile>/build/<包>/<哈希>/out/`，
/// 只看旁边一两层就找不到，金丝雀里六家走 stdio 桥的原生检查全红（2026-12-09 CI 实证）。开发态因此认出 `build/` 回到 `<profile>`。
fn helper_search_dirs(exe_dir: &Path, dev: bool) -> Vec<(PathBuf, bool)> {
    let deps = if exe_dir.ends_with("deps") { exe_dir.to_path_buf() } else { exe_dir.join("deps") };
    let mut out = Vec::new();
    if dev {
        out.push((deps.clone(), true));
    }
    out.push((exe_dir.to_path_buf(), false));
    out.push((deps, false));
    if let Some(parent) = exe_dir.parent() {
        out.push((parent.to_path_buf(), false));
    }
    if dev {
        // 新布局 …/<profile>/build/<包>/<哈希>/out/：回到 <profile>
        let profile = exe_dir
            .ancestors()
            .take(5)
            .find(|a| a.file_name().is_some_and(|n| n == "build"))
            .and_then(Path::parent);
        if let Some(profile) = profile {
            out.push((profile.to_path_buf(), false));
            let profile_deps = profile.join("deps");
            if profile_deps.is_dir() {
                out.push((profile_deps, true));
            }
        }
    }
    let mut seen = std::collections::HashSet::new();
    out.retain(|(d, scan)| seen.insert((d.clone(), *scan)));
    out
}

/// deps/ 里 cargo 建出来的 helper：`mesa_helper(.exe)` 或 `mesa_helper-<哈希>(.exe)`，新的在前
fn cargo_built_helpers(deps: &Path, ext: &str) -> Vec<PathBuf> {
    let Ok(rd) = std::fs::read_dir(deps) else {
        return Vec::new();
    };
    let mut found: Vec<(std::time::SystemTime, PathBuf)> = rd
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            let stem = if ext.is_empty() { name.as_str() } else { name.strip_suffix(ext)? };
            let rest = stem.strip_prefix("mesa_helper")?;
            let hash = rest.strip_prefix('-').unwrap_or(rest);
            // .d / .o / .pdb 这些编译中间物名字里带点，不是十六进制
            if !(rest.is_empty() || (rest.starts_with('-') && hash.chars().all(|c| c.is_ascii_hexdigit()))) {
                return None;
            }
            Some((e.metadata().ok()?.modified().ok()?, e.path()))
        })
        .collect();
    found.sort_by(|a, b| b.0.cmp(&a.0));
    found.into_iter().map(|(_, p)| p).collect()
}

/// 注入 Agent 进程的变量名：值是 helper 路径，技能 image-gen 按它调出图
pub const TOOL_ENV: &str = "MESA_IMAGE_TOOL";

// ===== helper 命令行入口 =====

const CLI_USAGE: &str = "用法：mesa_helper image --prompt \"描述\" --out 路径.png [--model 模型] [--size 1024x1024] [--n 1]\n\
     \x20                [--quality low|medium|high] [--resolution 1k|2k|4k] [--transparent]\n\
     \x20     mesa_helper image --prompt-file 描述.txt --out 路径.png …   （长描述写进文件，避开命令行转义；开头 # 行是备注，不发给模型）\n\
     \x20     mesa_helper image --image 原图.png --prompt \"要怎么改\" --out 新图.png   （改图：在原图上改，--image 可给多张）\n\
     \x20     mesa_helper image --list   （列出设置里的出图模型和各网关可用的出图模型）";

struct CliArgs {
    prompt: Option<String>,
    prompt_file: Option<String>,
    out: Option<String>,
    model: Option<String>,
    size: Option<String>,
    n: u32,
    images: Vec<String>,
    quality: Option<Quality>,
    resolution: Option<Resolution>,
    transparent: bool,
    list: bool,
}

/// 描述文件开头以 # 起头的行是留档备注（模型、画幅、底图），不发给模型
fn prompt_from_file(text: &str) -> String {
    let body: Vec<&str> = text.lines().skip_while(|l| l.trim_start().starts_with('#') || l.trim().is_empty()).collect();
    body.join("\n").trim().to_string()
}

fn parse_cli(args: &[String]) -> Result<CliArgs, String> {
    let mut a = CliArgs {
        prompt: None,
        prompt_file: None,
        out: None,
        model: None,
        size: None,
        n: 1,
        images: Vec::new(),
        quality: None,
        resolution: None,
        transparent: false,
        list: false,
    };
    let mut it = args.iter();
    while let Some(flag) = it.next() {
        let mut val = || it.next().cloned().ok_or_else(|| format!("{flag} 后面缺值"));
        match flag.as_str() {
            "--prompt" => a.prompt = Some(val()?),
            "--prompt-file" => a.prompt_file = Some(val()?),
            "--out" => a.out = Some(val()?),
            "--model" => a.model = Some(val()?),
            "--size" => a.size = Some(val()?),
            "--n" => a.n = val()?.parse().map_err(|_| "--n 要填 1–4 的数字".to_string())?,
            "--image" => a.images.push(val()?),
            "--quality" => {
                a.quality = Some(Quality::parse(&val()?).ok_or("--quality 要填 low / medium / high")?)
            }
            "--resolution" => {
                a.resolution = Some(Resolution::parse(&val()?).ok_or("--resolution 要填 1k / 2k / 4k")?)
            }
            "--transparent" => a.transparent = true,
            "--list" => a.list = true,
            "-h" | "--help" => return Err(CLI_USAGE.into()),
            other => return Err(format!("不认识的参数 {other}\n{CLI_USAGE}")),
        }
    }
    Ok(a)
}

fn list_text_for(
    gateways: &[crate::profiles::Gateway],
    default_model: Option<&str>,
    default_gateway: Option<&str>,
    chat: Option<&crate::image_gen_chat::ChatChoice>,
) -> String {
    let gateway_name = |id: &str| {
        gateways
            .iter()
            .find(|x| x.id == id)
            .map(|x| x.name.clone())
            .unwrap_or_else(|| "（已删除的网关）".into())
    };
    let mut lines = Vec::new();
    // 对话里选过就写在第一行：不加 --model 时用它
    if let Some(c) = chat.filter(|c| !c.model.trim().is_empty()) {
        lines.push(format!(
            "本对话选的出图模型：{}（网关「{}」）——不加 --model 就用它",
            c.model,
            gateway_name(&c.gateway_id)
        ));
    }
    match (default_model, default_gateway) {
        (Some(m), Some(g)) => {
            lines.push(format!("默认出图模型：{m}（网关「{}」）", gateway_name(g)));
        }
        _ => lines.push(NOT_CONFIGURED.into()),
    }
    for c in candidates_from(gateways) {
        lines.push(format!("网关「{}」可用：{}", c.gateway_name, c.models.join("、")));
    }
    for c in edit_only_models_from(gateways) {
        lines.push(format!(
            "网关「{}」仅改图可用（须带 --image）：{}",
            c.gateway_name,
            c.models.join("、")
        ));
    }
    lines.join("\n")
}

fn list_text() -> String {
    let s = crate::settings::read_current();
    let gateways = crate::gateway_store::load_gateways().unwrap_or_default();
    let chat = crate::image_gen_chat::current_tab().and_then(|t| crate::image_gen_chat::choice_for_tab(&t));
    list_text_for(
        &gateways,
        s.image_gen_model.as_deref(),
        s.image_gen_gateway_id.as_deref(),
        chat.as_ref(),
    )
}

/// `mesa_helper image …` 的实现；返回进程退出码。成功时每张图一行 `saved: 绝对路径`
pub fn helper_image_cli(args: &[String]) -> i32 {
    if args.first().map(String::as_str) == Some("--probe") {
        println!("ok");
        return 0;
    }
    let a = match parse_cli(args) {
        Ok(a) => a,
        Err(e) => {
            eprintln!("{e}");
            return 2;
        }
    };
    if a.list {
        println!("{}", list_text());
        return 0;
    }
    let prompt = match (&a.prompt, &a.prompt_file) {
        (Some(p), _) => p.clone(),
        (None, Some(f)) => match std::fs::read_to_string(f) {
            Ok(t) => prompt_from_file(&t),
            Err(e) => {
                eprintln!("读不了描述文件 {f}: {e}");
                return 2;
            }
        },
        (None, None) => {
            eprintln!("缺描述：--prompt 或 --prompt-file\n{CLI_USAGE}");
            return 2;
        }
    };
    let Some(out) = a.out.clone() else {
        eprintln!("缺输出路径：--out\n{CLI_USAGE}");
        return 2;
    };
    let target = match resolve_target(a.model.as_deref()) {
        Ok(t) => t,
        Err(e) => {
            eprintln!("{e}");
            return 1;
        }
    };
    if a.images.len() > INPUT_IMAGE_MAX {
        eprintln!("--image 最多 {INPUT_IMAGE_MAX} 张");
        return 2;
    }
    let mut images = Vec::new();
    for p in &a.images {
        match load_input_image(Path::new(p)) {
            Ok(img) => images.push(img),
            Err(e) => {
                eprintln!("{e}");
                return 2;
            }
        }
    }
    let req = GenRequest {
        prompt,
        size: a.size.clone(),
        n: a.n,
        images,
        quality: a.quality,
        resolution: a.resolution,
        transparent: a.transparent,
    };
    // 记这次调用（聊天据此认出「这一轮调用过出图工具」、图下写模型名）；不记描述原文
    let call_id = uuid::Uuid::new_v4().simple().to_string();
    let call = |phase: &str, paths: Vec<String>| crate::image_gen_chat::ImageCall {
        id: call_id.clone(),
        tab: crate::image_gen_chat::current_tab(),
        at: crate::image_gen_chat::now_ms(),
        phase: phase.into(),
        model: target.model.clone(),
        gateway_name: target.gateway_name.clone(),
        paths,
    };
    crate::image_gen_chat::record_call(&call("start", Vec::new()));
    let started = Instant::now();
    let result = tauri::async_runtime::block_on(generate(&target, &req));
    match result.and_then(|o| save_images(&o.images, Path::new(&out)).map(|p| (o, p))) {
        Ok((outcome, paths)) => {
            let saved: Vec<PathBuf> = paths
                .into_iter()
                .map(|p| crate::paths::strip_verbatim(std::fs::canonicalize(&p).unwrap_or(p)))
                .collect();
            crate::image_gen_chat::record_call(&call(
                "done",
                saved.iter().map(|p| p.to_string_lossy().into_owned()).collect(),
            ));
            println!(
                "model: {}（网关「{}」，{}，{:.1} 秒）",
                target.model,
                target.gateway_name,
                outcome.protocol.label(),
                started.elapsed().as_secs_f64()
            );
            if let Some(note) = outcome.note {
                println!("note: {note}");
            }
            for (abs, img) in saved.iter().zip(&outcome.images) {
                println!("saved: {}", abs.display());
                if let Some((w, h)) = image_dims(&img.bytes) {
                    println!("size: {w}x{h}");
                }
            }
            0
        }
        Err(e) => {
            crate::image_gen_chat::record_call(&call("failed", Vec::new()));
            eprintln!("出图失败（{}，网关「{}」）：{e}", target.model, target.gateway_name);
            1
        }
    }
}

// ===== Tauri 命令 =====

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageGenGatewayDto {
    pub gateway_id: String,
    pub gateway_name: String,
    pub models: Vec<String>,
}

fn candidates_from(gateways: &[crate::profiles::Gateway]) -> Vec<ImageGenGatewayDto> {
    gateways
        .iter()
        .filter_map(|g| {
            let mut models: Vec<String> = g
                .models
                .iter()
                .filter(|m| m.status != "stale" && is_image_gen_model(&m.id))
                .map(|m| m.id.clone())
                .collect();
            models.sort();
            models.dedup();
            (!models.is_empty()).then(|| ImageGenGatewayDto {
                gateway_id: g.id.clone(),
                gateway_name: g.name.clone(),
                models,
            })
        })
        .collect()
}

/// 仅支持改图 / 图生图的模型（`mesa_helper image --list` 另行列出，方便改图时挑模型；不进默认文生图选择器）
fn edit_only_models_from(gateways: &[crate::profiles::Gateway]) -> Vec<ImageGenGatewayDto> {
    gateways
        .iter()
        .filter_map(|g| {
            let mut models: Vec<String> = g
                .models
                .iter()
                .filter(|m| {
                    m.status != "stale"
                        && model_kind(&m.id) == ModelKind::Image
                        && !is_image_gen_model(&m.id)
                })
                .map(|m| m.id.clone())
                .collect();
            models.sort();
            models.dedup();
            (!models.is_empty()).then(|| ImageGenGatewayDto {
                gateway_id: g.id.clone(),
                gateway_name: g.name.clone(),
                models,
            })
        })
        .collect()
}

/// 各网关目录里能出图的模型（设置页下拉用）
#[tauri::command]
pub async fn image_gen_candidates() -> Result<Vec<ImageGenGatewayDto>, String> {
    Ok(candidates_from(&crate::gateway_store::load_gateways()?))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageGenStatusDto {
    /// Agent 能不能调：随包 helper 找到且认出图子命令
    pub helper_ready: bool,
}

#[tauri::command]
pub async fn image_gen_status() -> ImageGenStatusDto {
    let ready = tauri::async_runtime::spawn_blocking(|| helper_exe().is_some())
        .await
        .unwrap_or(false);
    ImageGenStatusDto { helper_ready: ready }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageGenTestDto {
    pub data_url: String,
    pub protocol: String,
    pub elapsed_ms: u64,
    pub note: Option<String>,
    /// 实际出的宽高（读不出时为空），对比时看清各家默认出多大
    pub width: Option<u32>,
    pub height: Option<u32>,
}

/// 连接页「试出与对比」：按网关 + 模型 + 用户写的描述出一张，图只回前端预览、不落盘（对比时前端并行调多次）
#[tauri::command]
pub async fn image_gen_test(
    gateway_id: String,
    model: String,
    prompt: Option<String>,
) -> Result<ImageGenTestDto, String> {
    let gateways = crate::gateway_store::load_gateways()?;
    let gw = gateways
        .iter()
        .find(|g| g.id == gateway_id)
        .ok_or("这个网关已经不在了")?;
    let target = target_from_gateway(gw, model.trim());
    let req = GenRequest {
        prompt: prompt
            .filter(|p| !p.trim().is_empty())
            .unwrap_or_else(|| "A small ceramic cup of tea on a wooden desk, soft morning light, simple composition".into()),
        n: 1,
        ..Default::default()
    };
    let started = Instant::now();
    let outcome = generate(&target, &req).await?;
    let img = outcome.images.first().ok_or("网关没回图片")?;
    let dims = image_dims(&img.bytes);
    Ok(ImageGenTestDto {
        data_url: format!(
            "data:{};base64,{}",
            mime_of(img.ext),
            base64::engine::general_purpose::STANDARD.encode(&img.bytes)
        ),
        protocol: outcome.protocol.label().into(),
        elapsed_ms: started.elapsed().as_millis() as u64,
        note: outcome.note,
        width: dims.map(|d| d.0),
        height: dims.map(|d| d.1),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profiles::{Gateway, GatewayModel, ProtocolSlots};

    #[derive(serde::Deserialize)]
    struct Case {
        id: String,
        kind: String,
        gen: bool,
    }

    /// 与前端 tests/model-kinds.test.ts 共读同一份样例：两侧判定不得分叉
    #[test]
    fn model_kinds_match_shared_fixture() {
        let cases: Vec<Case> =
            serde_json::from_str(include_str!("../../tests/fixtures/model-kinds.json")).unwrap();
        assert!(cases.len() > 40);
        for c in cases {
            assert_eq!(model_kind(&c.id).as_str(), c.kind, "{} 的类别", c.id);
            assert_eq!(is_image_gen_model(&c.id), c.gen, "{} 能否直接出图", c.id);
        }
    }

    #[test]
    fn launch_gate_blocks_non_chat_models_with_reason() {
        assert_eq!(non_chat_launch_error("gpt-6-astra"), None);
        assert!(non_chat_launch_error("gpt-image-2.5").unwrap().contains("出图模型"));
        assert!(non_chat_launch_error("text-embedding-3-large").unwrap().contains("向量模型"));
    }

    #[test]
    fn protocol_picks_gemini_native_only_for_gemini_family() {
        assert_eq!(protocol_for("gemini-3.1-flash-image"), Protocol::Gemini);
        assert_eq!(protocol_for("google/gemini-2.5-flash-image-preview"), Protocol::Gemini);
        assert_eq!(protocol_for("imagen-4.0-generate-001"), Protocol::OpenAiImages);
        assert_eq!(protocol_for("gpt-image-2.5"), Protocol::OpenAiImages);
        assert_eq!(protocol_for("doubao-seedream-4-0-250828"), Protocol::OpenAiImages);
    }

    #[test]
    fn endpoint_urls_follow_version_segment() {
        assert_eq!(
            openai_url("https://ent.zetatechs.com/v1", "images/generations"),
            "https://ent.zetatechs.com/v1/images/generations"
        );
        assert_eq!(
            openai_url("https://open.bigmodel.cn/api/paas/v4/", "images/generations"),
            "https://open.bigmodel.cn/api/paas/v4/images/generations"
        );
        assert_eq!(
            openai_url("https://api.x.ai", "images/generations"),
            "https://api.x.ai/v1/images/generations"
        );
        assert_eq!(
            gemini_url("https://ent.zetatechs.com/v1", "gemini-3-pro-image"),
            "https://ent.zetatechs.com/v1beta/models/gemini-3-pro-image:generateContent"
        );
        assert_eq!(
            gemini_url("https://generativelanguage.googleapis.com", "gemini-3-pro-image"),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro-image:generateContent"
        );
    }

    #[test]
    fn aspect_ratio_snaps_to_nearest_supported() {
        assert_eq!(aspect_ratio("1024x1024"), Some("1:1"));
        assert_eq!(aspect_ratio("1536x1024"), Some("3:2"));
        assert_eq!(aspect_ratio("1080×1920"), Some("9:16"));
        assert_eq!(aspect_ratio("auto"), None);
    }

    const PNG_1PX: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

    #[test]
    fn parses_three_vendor_response_shapes() {
        // OpenAI / gpt-image：b64_json；Grok / 豆包 / 万相：url（2026-10-23 实测形状）
        let v = serde_json::json!({"data": [{"b64_json": PNG_1PX}, {"url": "https://imgen.x.ai/a.jpg", "mime_type": "image/jpeg"}]});
        let p = parse_openai_images(&v);
        assert!(matches!(&p[0], Piece::Bytes(b) if image_ext(b) == Some("png")));
        assert_eq!(p[1], Piece::Url("https://imgen.x.ai/a.jpg".into()));
        // Gemini 原生
        let g = serde_json::json!({"candidates": [{"content": {"parts": [{"text": "here"}, {"inlineData": {"mimeType": "image/png", "data": PNG_1PX}}]}}]});
        assert_eq!(parse_gemini(&g).len(), 1);
        // 对话接口：markdown data URL（New API 转 Gemini）与 OpenRouter images 字段
        let c = serde_json::json!({"choices": [{"message": {"content": format!("好的 ![image](data:image/png;base64,{PNG_1PX}) 完")}}]});
        assert_eq!(parse_chat_images(&c).len(), 1);
        let o = serde_json::json!({"choices": [{"message": {"content": "", "images": [{"image_url": {"url": format!("data:image/png;base64,{PNG_1PX}")}}]}}]});
        assert_eq!(parse_chat_images(&o).len(), 1);
        // 只有文字没有图
        let none = serde_json::json!({"choices": [{"message": {"content": "I can't draw that"}}]});
        assert!(parse_chat_images(&none).is_empty());
    }

    #[test]
    fn non_image_bytes_are_rejected() {
        assert_eq!(image_ext(b"<html>error</html>"), None);
        assert_eq!(image_ext(&[0xFF, 0xD8, 0xFF, 0xE0]), Some("jpg"));
    }

    #[test]
    fn save_images_fixes_extension_and_never_overwrites() {
        let dir = tempfile_dir();
        let png = decode_b64(PNG_1PX).unwrap();
        let imgs = [GenImage { bytes: png.clone(), ext: "png" }];
        let a = save_images(&imgs, &dir.join("figs/cover.jpg")).unwrap();
        assert!(a[0].ends_with("figs/cover.png"));
        let b = save_images(&imgs, &dir.join("figs/cover.png")).unwrap();
        assert!(b[0].ends_with("figs/cover-2.png"));
        let two = [GenImage { bytes: png.clone(), ext: "png" }, GenImage { bytes: png, ext: "png" }];
        let c = save_images(&two, &dir.join("figs/set.png")).unwrap();
        assert!(c[0].ends_with("figs/set-1.png") && c[1].ends_with("figs/set-2.png"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 开发态 deps/ 里的 helper：Mac / Linux 名字带哈希、Windows 不带；编译中间物不算；新建的先试
    #[test]
    fn cargo_built_helpers_lists_real_bins_newest_first() {
        let dir = tempfile_dir();
        let at = |name: &str, secs: u64| {
            let f = std::fs::File::create(dir.join(name)).unwrap();
            f.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(secs)).unwrap();
        };
        at("mesa_helper-31a0242152ca0ba9", 100);
        at("mesa_helper-422438eb79283cce", 200);
        at("mesa_helper-31a0242152ca0ba9.d", 300);
        at("mesa_helper-31a0242152ca0ba9.1rs77tp51.rcgu.o", 300);
        at("mesa_helper_other", 300);
        at("mesa_helper.exe", 50);
        at("mesa_helper.pdb", 300);
        let names = |ext: &str| -> Vec<String> {
            cargo_built_helpers(&dir, ext)
                .iter()
                .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
                .collect()
        };
        assert_eq!(names(""), ["mesa_helper-422438eb79283cce", "mesa_helper-31a0242152ca0ba9"]);
        assert_eq!(names(".exe"), ["mesa_helper.exe"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Rust 1.100 新布局：lib 测试程序在 `target/debug/build/ccode/<哈希>/out/`，helper 成品在 `target/debug/`，
    /// 开发态要找得到；打包版只看旁边与上一级，不往上乱找
    #[test]
    fn helper_search_dirs_reach_profile_dir_in_new_cargo_layout() {
        let profile = PathBuf::from("/w/src-tauri/target/debug");
        let new_layout = profile.join("build").join("ccode").join("89aafd277d65ddca").join("out");
        let dirs = |exe_dir: &Path, dev: bool| -> Vec<PathBuf> {
            helper_search_dirs(exe_dir, dev).into_iter().map(|(d, _)| d).collect()
        };
        assert!(dirs(&new_layout, true).contains(&profile), "开发态要找到 target/debug");
        assert!(!dirs(&new_layout, false).contains(&profile), "打包版不往上找");
        // 老布局：测试程序在 deps/，先扫 deps/ 里的 cargo 产物，再看 target/debug
        let old_layout = profile.join("deps");
        let old = helper_search_dirs(&old_layout, true);
        assert_eq!(old[0], (old_layout.clone(), true));
        assert!(old.iter().any(|(d, _)| d == &profile));
        assert!(!old.iter().any(|(d, _)| d == &PathBuf::from("/w/src-tauri/target")), "老布局不往上乱找");
        // 打包版：sidecar 在可执行文件旁边
        let bundle = PathBuf::from("/Applications/Mesa.app/Contents/MacOS");
        assert_eq!(dirs(&bundle, false)[0], bundle);
    }

    /// 沙箱里配置目录不可写（这里用同名文件占住 locks/ 模拟）：取密钥不能去开锁文件
    #[test]
    fn generate_reads_key_without_config_lock() {
        let dir = tempfile_dir();
        let _root = crate::storage::redirect_config_root(&dir);
        std::fs::write(dir.join("locks"), b"").unwrap();
        std::fs::write(dir.join("keys.json"), b"{}").unwrap();
        let target = target_from_gateway(&gw("a", &[("gpt-image-1", "ready")]), "gpt-image-1");
        let req = GenRequest { prompt: "cat".into(), n: 1, ..Default::default() };
        let err = tauri::async_runtime::block_on(generate(&target, &req)).err().unwrap();
        assert!(err.contains("没存密钥"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn tempfile_dir() -> PathBuf {
        let d = std::env::temp_dir().join(format!("mesa-image-gen-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn gw(id: &str, models: &[(&str, &str)]) -> Gateway {
        Gateway {
            id: id.into(),
            name: format!("网关{id}"),
            no_auth: false,
            key_hint: None,
            slots: ProtocolSlots {
                openai: Some(format!("https://{id}.example/v1")),
                ..Default::default()
            },
            header_env: Default::default(),
            models: models
                .iter()
                .map(|(m, status)| GatewayModel {
                    id: (*m).into(),
                    source: "fetched".into(),
                    status: (*status).into(),
                    last_seen_at: None,
                    catalog_slot: None,
                    temperature: None,
                    top_p: None,
                    max_output_tokens: None,
                    reasoning_effort: None,
                })
                .collect(),
            catalog_fetched_at: None,
            catalog_from_slot: None,
            last_probe: Vec::new(),
            slot_probes: Vec::new(),
            revision: String::new(),
            wallet_user_id: None,
            wallet_key_hint: None,
            compat: Default::default(),
        }
    }

    #[test]
    fn resolve_prefers_default_gateway_then_any_catalog() {
        let gws = vec![
            gw("a", &[("gpt-image-2.5", "available")]),
            gw("b", &[("grok-imagine-image", "available"), ("gpt-image-2.5", "available")]),
            gw("c", &[("qwen-image", "stale")]),
        ];
        // 默认：设置里的网关 + 模型
        let t = resolve_target_in(&gws, Some("b"), Some("gpt-image-2.5"), None).unwrap();
        assert_eq!((t.gateway_id.as_str(), t.model.as_str()), ("b", "gpt-image-2.5"));
        // 指定别家的模型：默认网关没有就去别的网关找
        let t = resolve_target_in(&gws, Some("a"), Some("gpt-image-2.5"), Some("grok-imagine-image")).unwrap();
        assert_eq!(t.gateway_id, "b");
        // 目录里谁都没有（或只剩已下架的）：仍走默认网关，让网关自己回话
        let t = resolve_target_in(&gws, Some("a"), Some("gpt-image-2.5"), Some("qwen-image")).unwrap();
        assert_eq!(t.gateway_id, "a");
        // 没配置
        assert!(resolve_target_in(&gws, None, None, None).err().unwrap().contains("还没配置出图模型"));
        // 默认网关被删了
        assert!(resolve_target_in(&gws, Some("gone"), Some("x-image"), None).err().unwrap().contains("已经不在了"));
        // 没配置但显式指定了目录里有的模型：照样能用
        let t = resolve_target_in(&gws, None, None, Some("grok-imagine-image")).unwrap();
        assert_eq!(t.gateway_id, "b");
    }

    #[test]
    fn chat_choice_sits_between_explicit_model_and_default() {
        use crate::image_gen_chat::ChatChoice;
        let gws = vec![
            gw("a", &[("gpt-image-2.5", "available")]),
            gw("b", &[("grok-imagine-image", "available"), ("gpt-image-2.5", "available")]),
        ];
        let chat = ChatChoice {
            gateway_id: "b".into(),
            model: "gpt-image-2.5".into(),
            ..Default::default()
        };
        // 对话里选了：不加 --model 用它（连同它的网关），连接页默认让位
        let t = resolve_target_for_chat(&gws, Some("a"), Some("gpt-image-2.5"), Some(&chat), None).unwrap();
        assert_eq!((t.gateway_id.as_str(), t.model.as_str()), ("b", "gpt-image-2.5"));
        // 显式 --model 仍最优先
        let t = resolve_target_for_chat(&gws, Some("a"), Some("gpt-image-2.5"), Some(&chat), Some("grok-imagine-image")).unwrap();
        assert_eq!((t.gateway_id.as_str(), t.model.as_str()), ("b", "grok-imagine-image"));
        // 没选：照旧连接页默认
        let t = resolve_target_for_chat(&gws, Some("a"), Some("gpt-image-2.5"), None, None).unwrap();
        assert_eq!(t.gateway_id, "a");
        // 对话选的网关已删：按模型名去别的网关找，不报「设置里选的网关不在了」
        let gone = ChatChoice { gateway_id: "gone".into(), model: "grok-imagine-image".into(), ..Default::default() };
        let t = resolve_target_for_chat(&gws, None, None, Some(&gone), None).unwrap();
        assert_eq!((t.gateway_id.as_str(), t.model.as_str()), ("b", "grok-imagine-image"));
        // 没配默认、对话里选了：照样能用
        let t = resolve_target_for_chat(&gws, None, None, Some(&chat), None).unwrap();
        assert_eq!(t.model, "gpt-image-2.5");
    }

    #[test]
    fn list_puts_chat_choice_first() {
        use crate::image_gen_chat::ChatChoice;
        let g = gw("b", &[("grok-imagine-image", "available")]);
        let chat = ChatChoice { gateway_id: "b".into(), model: "grok-imagine-image".into(), ..Default::default() };
        let txt = list_text_for(std::slice::from_ref(&g), Some("gpt-image-2.5"), Some("a"), Some(&chat));
        let first = txt.lines().next().unwrap();
        assert!(first.starts_with("本对话选的出图模型：grok-imagine-image（网关「网关b」）"), "{first}");
        assert!(txt.lines().nth(1).unwrap().starts_with("默认出图模型：gpt-image-2.5（网关「（已删除的网关）」）"));
        let plain = list_text_for(&[g], Some("grok-imagine-image"), Some("b"), None);
        assert!(plain.starts_with("默认出图模型：grok-imagine-image（网关「网关b」）"));
    }

    #[test]
    fn candidates_list_only_text_to_image_models() {
        let gws = vec![
            gw("a", &[("gpt-6-astra", "available"), ("gpt-image-2.5", "available"), ("qwen-image-edit", "available"), ("sora-2", "available")]),
            gw("b", &[("deepseek-v4", "available")]),
            gw("c", &[("cogview-4", "stale")]),
        ];
        let c = candidates_from(&gws);
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].models, vec!["gpt-image-2.5".to_string()]);
    }

    #[test]
    fn cli_parses_flags_and_rejects_unknown() {
        let args: Vec<String> = ["--prompt", "a cat", "--out", "figures/cat.png", "--model", "gpt-image-2.5", "--n", "2"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let a = parse_cli(&args).unwrap();
        assert_eq!(a.prompt.as_deref(), Some("a cat"));
        assert_eq!(a.n, 2);
        assert!(parse_cli(&["--bogus".to_string()]).is_err());
        assert!(parse_cli(&["--out".to_string()]).is_err());
        let edit: Vec<String> = ["--image", "a.png", "--image", "b.jpg", "--prompt", "x"].iter().map(|s| s.to_string()).collect();
        assert_eq!(parse_cli(&edit).unwrap().images, vec!["a.png".to_string(), "b.jpg".to_string()]);
    }

    #[test]
    fn prompt_file_skips_leading_note_lines() {
        let t = "# gpt-image-2.5 · --size 1536x1024\n# 底图 figures/a.png\n\nKeep everything else the same.\n# not a note\n";
        assert_eq!(prompt_from_file(t), "Keep everything else the same.\n# not a note");
        assert_eq!(prompt_from_file("a cat\n"), "a cat");
    }

    #[test]
    fn options_translate_per_vendor_and_note_unsupported() {
        let req = |q, r, t, size: Option<&str>| GenRequest {
            prompt: "x".into(),
            size: size.map(str::to_string),
            n: 1,
            quality: q,
            resolution: r,
            transparent: t,
            ..Default::default()
        };
        let field = |o: &OpenAiOptions, k: &str| o.fields.iter().find(|(f, _)| *f == k).map(|(_, v)| v.clone());
        // gpt-image-2.5 / chatgpt-image-latest：画质原样、透明底 = background + png；分辨率按画幅放长边
        let r = req(Some(Quality::High), Some(Resolution::K2), true, Some("1536x1024"));
        let o = openai_options("gpt-image-2.5", &r, OpenAiFlags::all());
        assert_eq!(field(&o, "quality"), Some(serde_json::json!("high")));
        assert_eq!(field(&o, "background"), Some(serde_json::json!("transparent")));
        assert_eq!(o.size.as_deref(), Some("2048x1360"));
        assert_eq!(o.active, [DropOption::Resolution, DropOption::Quality, DropOption::Transparent]);
        assert!(o.notes.is_empty());
        let o_chat = openai_options("chatgpt-image-latest", &r, OpenAiFlags::all());
        assert_eq!(field(&o_chat, "background"), Some(serde_json::json!("transparent")));
        assert_eq!(field(&o_chat, "quality"), Some(serde_json::json!("high")));
        // gpt-image-1.5：不把 2k 硬放大成 2048x1360 撞 400，保留 --quality 和 --transparent
        let o15 = openai_options("gpt-image-1.5", &r, OpenAiFlags::all());
        assert_eq!(o15.size.as_deref(), Some("1536x1024"));
        assert_eq!(field(&o15, "quality"), Some(serde_json::json!("high")));
        assert_eq!(field(&o15, "background"), Some(serde_json::json!("transparent")));
        assert!(!o15.active.contains(&DropOption::Resolution));
        // 去掉可选参数重出：回到原尺寸、只剩必带字段
        let plain = openai_options("gpt-image-2.5", &r, OpenAiFlags::none());
        assert_eq!((plain.size.as_deref(), plain.fields.len()), (Some("1536x1024"), 0));
        // 豆包：永远关水印（重出也关）；只给分辨率时写 2K；不支持的选项记 note
        let o = openai_options("doubao-seedream-4-0-250828", &r, OpenAiFlags::all());
        assert_eq!(field(&o, "watermark"), Some(serde_json::json!(false)));
        assert_eq!(o.notes.len(), 2);
        let only_res = req(None, Some(Resolution::K4), false, None);
        assert_eq!(openai_options("doubao-seedream-4-0-250828", &only_res, OpenAiFlags::all()).size.as_deref(), Some("4K"));
        assert_eq!(field(&openai_options("doubao-seedream-4-0-250828", &only_res, OpenAiFlags::none()), "watermark"), Some(serde_json::json!(false)));
        // dall-e-3 / CogView：standard / hd
        let o = openai_options("cogview-4-250304", &req(Some(Quality::High), None, false, None), OpenAiFlags::all());
        assert_eq!(field(&o, "quality"), Some(serde_json::json!("hd")));
        // 竖图放长边
        assert_eq!(scaled_size(Some("1024x1536"), 4096), "2736x4096");
        assert_eq!(scaled_size(None, 1024), "1024x1024");
    }

    #[test]
    fn progressive_drop_targets_rejected_field_and_preserves_others() {
        let req = GenRequest {
            prompt: "x".into(),
            size: Some("1536x1024".into()),
            n: 2,
            quality: Some(Quality::High),
            resolution: Some(Resolution::K2),
            transparent: true,
            ..Default::default()
        };
        let mut flags = OpenAiFlags::all();
        let opts = openai_options("gpt-image-2.5", &req, flags);
        assert_eq!(next_drop_option(&opts, &flags, "HTTP 400：unknown parameter background", 2), Some(DropOption::Transparent));
        assert_eq!(next_drop_option(&opts, &flags, "HTTP 400：invalid size 2048x1360", 2), Some(DropOption::Resolution));
        assert_eq!(next_drop_option(&opts, &flags, "HTTP 400：only 1 image supported (n=1)", 2), Some(DropOption::SingleN));
        // 仅撤 resolution 后，quality 和 transparent 仍在
        flags.resolution = false;
        let opts2 = openai_options("gpt-image-2.5", &req, flags);
        assert_eq!(opts2.size.as_deref(), Some("1536x1024"));
        assert!(opts2.active.contains(&DropOption::Quality));
        assert!(opts2.active.contains(&DropOption::Transparent));
    }

    #[test]
    fn gemini_body_carries_aspect_and_image_size_only_when_sized() {
        let r = GenRequest { prompt: "x".into(), size: Some("1920x1080".into()), resolution: Some(Resolution::K4), ..Default::default() };
        let b = gemini_body("x", &r, true);
        assert_eq!(b.pointer("/generationConfig/imageConfig/aspectRatio"), Some(&serde_json::json!("16:9")));
        assert_eq!(b.pointer("/generationConfig/imageConfig/imageSize"), Some(&serde_json::json!("4K")));
        assert!(gemini_body("x", &r, false).pointer("/generationConfig/imageConfig/imageSize").is_none());
    }

    #[test]
    fn checks_actual_size_aspect_and_transparency() {
        let png = decode_b64(PNG_1PX).unwrap();
        assert_eq!(image_dims(&png), Some((1, 1)));
        // 最小 JPEG 头：SOI + APP0(长 4) + SOF0 高 768 宽 1408
        let jpg = [0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x04, 0x00, 0x00, 0xFF, 0xC0, 0x00, 0x11, 0x08, 0x03, 0x00, 0x05, 0x80, 0x03, 0, 0, 0];
        assert_eq!(image_dims(&jpg), Some((1408, 768)));
        let imgs = [GenImage { bytes: jpg.to_vec(), ext: "jpg" }];
        let want = |size, resolution, transparent| Wanted { size, resolution, transparent };
        let notes = check_images(&imgs, &want(None, Some(Resolution::K2), false));
        assert!(notes.len() == 1 && notes[0].contains("1408x768"));
        assert!(check_images(&imgs, &want(None, Some(Resolution::K1), false)).is_empty());
        // 画幅：1408x768 ≈ 16:9，要 16:9 不报、要方图报
        assert!(check_images(&imgs, &want(Some("1920x1080"), None, false)).is_empty());
        assert!(check_images(&imgs, &want(Some("1024x1024"), None, false))[0].contains("不按 --size"));
        assert!(check_images(&imgs, &want(Some("auto"), None, false)).is_empty());
        // 透明底：JPG 必报；不透明的 PNG 报；有透明像素的 PNG 不报
        assert!(check_images(&imgs, &want(None, None, true))[0].contains("jpg"));
        let rgba = |px: &[u8]| {
            let mut out = Vec::new();
            let mut enc = png::Encoder::new(&mut out, 2, 1);
            enc.set_color(png::ColorType::Rgba);
            enc.write_header().unwrap().write_image_data(px).unwrap();
            out
        };
        let opaque = [GenImage { bytes: rgba(&[1, 1, 1, 255, 9, 9, 9, 255]), ext: "png" }];
        assert_eq!(png_transparent_share(&opaque[0].bytes), Some(0.0));
        assert!(check_images(&opaque, &want(None, None, true))[0].contains("没有透明像素"));
        let clear = rgba(&[0, 0, 0, 0, 9, 9, 9, 255]);
        assert_eq!(png_transparent_share(&clear), Some(0.5));
        assert!(check_images(&[GenImage { bytes: clear, ext: "png" }], &want(None, None, true)).is_empty());
    }

    #[test]
    fn join_all_keeps_order() {
        let futs: Vec<BoxFut<'_, u32>> = (0u32..3).map(|i| Box::pin(async move { i * 2 }) as BoxFut<'_, u32>).collect();
        assert_eq!(tauri::async_runtime::block_on(join_all(futs)), vec![0, 2, 4]);
    }

    #[test]
    fn retry_only_on_request_rejections() {
        assert!(rejected_request("HTTP 400：unknown parameter background"));
        assert!(rejected_request("改图接口：HTTP 404：not found；出图接口带图：HTTP 400：bad size"));
        assert!(rejected_request("改图接口：HTTP 501：not implemented；出图接口带图：HTTP 400：bad quality"));
        assert!(!rejected_request("改图接口：HTTP 400：bad；出图接口带图：HTTP 429：rate limited"));
        assert!(!rejected_request("HTTP 401：invalid key"));
        assert!(!rejected_request("HTTP 429：rate limited"));
        assert!(!rejected_request("等到超时网关还没出图，已放弃（4K 最多等 10 分钟，其余 5 分钟）"));
        assert!(should_try_gen_edit_fallback("HTTP 404：not found"));
        assert!(should_try_gen_edit_fallback("HTTP 501：not implemented"));
        assert!(!should_try_gen_edit_fallback("HTTP 401：invalid key"));
        assert!(!should_try_gen_edit_fallback("HTTP 429：rate limited"));
        assert!(!should_try_gen_edit_fallback("描述没过模型的内容安全审核，被拒了"));
        assert!(!should_try_gen_edit_fallback("等到超时网关还没出图，已放弃（4K 最多等 10 分钟，其余 5 分钟）"));
    }

    #[test]
    fn gemini_skips_thought_images_and_surfaces_refusal() {
        let g = serde_json::json!({"candidates": [{"content": {"parts": [
            {"thought": true, "inlineData": {"mimeType": "image/png", "data": PNG_1PX}},
            {"inlineData": {"mimeType": "image/png", "data": PNG_1PX}}
        ]}}]});
        assert_eq!(parse_gemini(&g).len(), 1);
        let blocked = serde_json::json!({"promptFeedback": {"blockReason": "SAFETY"}});
        let (msg, is_safety) = gemini_refusal(&blocked).unwrap();
        assert!(is_safety && msg.contains("SAFETY"));
        let fin = serde_json::json!({"candidates": [{"finishReason": "IMAGE_SAFETY"}]});
        let (msg2, is_safety2) = gemini_refusal(&fin).unwrap();
        assert!(is_safety2 && msg2.contains("IMAGE_SAFETY"));
        let txt = serde_json::json!({"candidates": [{"finishReason": "STOP", "content": {"parts": [
            {"thought": true, "text": "internal thought"},
            {"text": "I cannot generate that image."}
        ]}}]});
        let (msg3, is_safety3) = gemini_refusal(&txt).unwrap();
        assert!(!is_safety3 && msg3.contains("I cannot generate that image."));
    }

    #[test]
    fn chat_image_parser_ignores_plain_markdown_links() {
        let c = serde_json::json!({"choices": [{"message": {"content": format!(
            "说明见 [文档](https://example.com/doc) 以及 ![结果](data:image/png;base64,{PNG_1PX})"
        )}}]});
        let pieces = parse_chat_images(&c);
        assert_eq!(pieces.len(), 1);
        assert!(matches!(&pieces[0], Piece::Bytes(_)));
    }

    #[test]
    fn list_includes_edit_only_models_and_gemini_only_gateway_derives_openai_compat() {
        let mut g = gw("gem", &[("gemini-3-pro-image", "available"), ("wan2.6-image", "available"), ("qwen-image-edit-plus", "available")]);
        g.slots.openai = None;
        g.slots.gemini = Some("https://generativelanguage.googleapis.com".into());
        let t = target_from_gateway(&g, "imagen-4.0-generate-001");
        assert_eq!(t.openai_base.as_deref(), Some("https://generativelanguage.googleapis.com/v1beta/openai"));
        assert_eq!(
            openai_url(t.openai_base.as_deref().unwrap(), "images/generations"),
            "https://generativelanguage.googleapis.com/v1beta/openai/images/generations"
        );
        let txt = list_text_for(&[g], Some("gemini-3-pro-image"), Some("gem"), None);
        assert!(txt.contains("网关「网关gem」可用：gemini-3-pro-image"));
        assert!(txt.contains("仅改图可用（须带 --image）：qwen-image-edit-plus、wan2.6-image"));
    }

    #[test]
    fn safety_rejection_explained_and_not_retried() {
        let body = r#"{"error":{"message":"Your request was rejected by the safety system. If you believe this is an error, contact us.","type":"image_generation_user_error","code":"moderation_blocked"}}"#;
        let e = error_text(reqwest::StatusCode::BAD_REQUEST, body);
        assert!(e.starts_with("描述没过模型的内容安全审核"), "{e}");
        assert!(e.contains("HTTP 400：Your request was rejected"), "{e}");
        assert!(!rejected_request(&e));
        // 只认错误码也行
        let e = error_text(reqwest::StatusCode::BAD_REQUEST, r#"{"error":{"message":"blocked","code":"content_policy_violation"}}"#);
        assert!(!rejected_request(&e));
        // 普通参数错误照旧可重试
        let e = error_text(reqwest::StatusCode::BAD_REQUEST, r#"{"error":{"message":"Unknown parameter: background"}}"#);
        assert!(rejected_request(&e));
    }

    #[test]
    fn edit_routes_seedream_through_generations_others_through_edits() {
        assert!(edits_via_generations("doubao-seedream-4-0-250828"));
        assert!(edits_via_generations("doubao-seededit-3-0-i2i-250628"));
        assert!(!edits_via_generations("gpt-image-2.5"));
        assert!(!edits_via_generations("grok-imagine-image"));
    }

    #[test]
    fn input_image_must_be_real_image_and_encodes_as_data_url() {
        let dir = tempfile_dir();
        let png = dir.join("a.png");
        std::fs::write(&png, decode_b64(PNG_1PX).unwrap()).unwrap();
        let img = load_input_image(&png).unwrap();
        assert_eq!(img.ext, "png");
        assert!(img.data_url().starts_with("data:image/png;base64,iVBOR"));
        let fake = dir.join("b.png");
        std::fs::write(&fake, b"<html>not an image</html>").unwrap();
        assert!(load_input_image(&fake).err().unwrap().contains("不是"));
        assert!(load_input_image(&dir.join("missing.png")).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn multipart_body_has_fields_files_and_closing_boundary() {
        let img = InputImage { bytes: decode_b64(PNG_1PX).unwrap(), ext: "png" };
        let (ct, body) = multipart_body(&[("model", "gpt-image-2.5".into()), ("prompt", "蓝色帽子".into())], &[("image", &img)]);
        let boundary = ct.strip_prefix("multipart/form-data; boundary=").unwrap();
        let text = String::from_utf8_lossy(&body);
        assert!(text.contains("name=\"model\"\r\n\r\ngpt-image-2.5\r\n"));
        assert!(text.contains("name=\"prompt\"\r\n\r\n蓝色帽子\r\n"));
        assert!(text.contains("name=\"image\"; filename=\"image-1.png\"\r\nContent-Type: image/png\r\n\r\n"));
        assert!(text.ends_with(&format!("--{boundary}--\r\n")));
    }

    #[test]
    fn bundled_helper_probe_cache_reuses_and_invalidates_on_change_or_delete() {
        let dir = tempfile_dir();
        let helper = dir.join("mesa_helper");
        std::fs::write(&helper, b"v1-binary").unwrap();
        let cache = std::sync::Mutex::new(std::collections::HashMap::new());
        let probes = std::cell::Cell::new(0usize);

        let p1 = cached_helper_lookup(&cache, "assistant-mcp", None, |_| {
            probes.set(probes.get() + 1);
            Some(helper.clone())
        });
        assert_eq!(p1.as_deref(), Some(helper.as_path()));
        assert_eq!(probes.get(), 1);

        // 同 mode 文件未变：命中缓存，0 次子进程试跑
        let p2 = cached_helper_lookup(&cache, "assistant-mcp", None, |_| {
            probes.set(probes.get() + 1);
            Some(helper.clone())
        });
        assert_eq!(p2.as_deref(), Some(helper.as_path()));
        assert_eq!(probes.get(), 1, "文件指纹未变不应重复试跑");

        // 不同 mode 独立缓存
        let p3 = cached_helper_lookup(&cache, "stdio-bridge", None, |_| {
            probes.set(probes.get() + 1);
            Some(helper.clone())
        });
        assert_eq!(p3.as_deref(), Some(helper.as_path()));
        assert_eq!(probes.get(), 2);

        // 文件被重编（长度变化）：缓存自动失效重探
        std::fs::write(&helper, b"v2-rebuilt-binary").unwrap();
        let p4 = cached_helper_lookup(&cache, "assistant-mcp", None, |_| {
            probes.set(probes.get() + 1);
            Some(helper.clone())
        });
        assert_eq!(p4.as_deref(), Some(helper.as_path()));
        assert_eq!(probes.get(), 3, "helper 文件变动后必须重探");

        // 文件被删除：缓存自动失效，重探返回 None 且负缓存生效
        std::fs::remove_file(&helper).unwrap();
        let p5 = cached_helper_lookup(&cache, "assistant-mcp", None, |_| {
            probes.set(probes.get() + 1);
            None
        });
        assert_eq!(p5, None);
        assert_eq!(probes.get(), 4);
        let p6 = cached_helper_lookup(&cache, "assistant-mcp", None, |_| {
            probes.set(probes.get() + 1);
            Some(helper.clone())
        });
        assert_eq!(p6, None);
        assert_eq!(probes.get(), 4, "负缓存 TTL 内不应反复重探");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
