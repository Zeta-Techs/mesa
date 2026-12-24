//! 弹问与提问：CLI 或 MCP 服务「请用户填点东西 / 选一项」的请求，各家接口不同，这里统一成聊天层已有的提问表单
//! （`ApprovalDto.questions`，前端 native-ask.ts），答案再按各家要的形状回。
//!
//! 2026-12-24 实测（隔离目录 + 本机假网关）：
//! - Claude 2.1.357：`control_request` `elicitation`（MCP 弹问），不回话那个工具会一直挂着；回 `{action, content}`。
//! - ACP `elicitation/create`（Kimi 2.11.0、Qwen 0.31.0 的提问工具）：initialize 声明了 `elicitation` 才发；没声明时两家改把
//!   选项塞进普通审批（选项的 kind 都是 allow_once），聊天卡只有「允许 / 拒绝」，点「允许」等于替人选了第一项。
//! - Grok 1.0.116：`_x.ai/ask_user_question`（回 `{outcome: accepted, answers}`）与 `_x.ai/mcp/elicit`
//!   （回 `{outcome: accept, content}`）；回「不支持」那个工具直接报错。
//! - Codex 0.180.0：`mcpServer/elicitation/request`，回 `{action, content, _meta}`。
//! - CodeBuddy 2.191.6：initialize 声明 `_meta["codebuddy.ai"].question` 才给模型提问工具；提问时发的是普通审批，
//!   只点「允许」会一直卡住，要用 `_codebuddy.ai/resolveInterruption {decision, answers}` 带着答案去解。
//! - Cursor 2026.12.23：`cursor/ask_question`，回 `{outcome: {outcome: answered, answers: [{questionId, selectedOptionIds}]}}`
//!   （本机没登录，按安装包里的代码写）；不接它会改发一串普通审批，每题一张。
//! - OpenCode 1.19.6：`question.asked`，回 `POST /question/<id>/reply {answers: [[选项]]}` 或 `/reject`。

use super::acp::{write_line, writer_of};
use super::{acp_ext, basic_auth, feed, ws_send, Channel, ChannelEvent, Replier};
use serde_json::{json, Map, Value};
use std::time::Duration;

/// 一张表单最多几题；一题最多摆几个选项（同前端 parseNativeQuestions）。选项更多时改成手填、按选项核对
const MAX_FIELDS: usize = 20;
const MAX_OPTIONS: usize = 20;

#[derive(Debug, Clone, Copy, PartialEq)]
enum Kind {
    Text,
    Number,
    Integer,
    One,
    Many,
}

#[derive(Debug, Clone, PartialEq)]
struct Field {
    key: String,
    label: String,
    kind: Kind,
    required: bool,
    /// (显示的文字, 要回的值)
    options: Vec<(String, Value)>,
    /// 选项之外能不能自己写
    free: bool,
    default: Option<Value>,
}

/// 答案要回成哪家的形状
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum Shape {
    Claude,
    Acp,
    GrokElicit,
    GrokAsk,
    Codex,
    OpenCode,
    /// `id` 里存 `{rpc, session, call}`：答案另走一个请求（acp_ext::resolve_codebuddy）
    CodeBuddy,
    Cursor,
}

/// 还没答的一张表单
#[derive(Debug, Clone)]
pub(crate) struct PendingAsk {
    id: Value,
    shape: Shape,
    fields: Vec<Field>,
    /// 只要点头 / 摇头（没有可填的项，或只给了一个网址）：选了「不同意」按拒绝回
    confirm: bool,
}

pub(super) struct Ask {
    pub(super) pending: PendingAsk,
    pub(super) questions: Value,
    pub(super) message: String,
}

const CONFIRM_KEY: &str = "__mesa_confirm";
const AGREE: &str = "同意";
const DISAGREE: &str = "不同意";
const URL_DONE: &str = "已经在网页里完成，继续";

/// 弹问开头那句：哪个 MCP 服务在问、问什么
fn lead(server: Option<&str>, message: Option<&str>) -> String {
    match (server, message) {
        (Some(s), Some(m)) => format!("MCP 服务「{s}」：{m}"),
        (Some(s), None) => format!("MCP 服务「{s}」需要你填点信息"),
        (None, m) => m.unwrap_or("").to_string(),
    }
}

/// MCP 弹问（Claude 的字段是下划线写法，ACP / Codex 是驼峰）→ 提问表单（纯函数）
pub(super) fn from_mcp(id: Value, shape: Shape, p: &Value) -> Ask {
    let either = |a: &str, b: &str| p.get(a).or_else(|| p.get(b)).filter(|v| !v.is_null());
    let server = either("serverName", "mcp_server_name").and_then(Value::as_str);
    // Qwen 的这句是固定套话，题干在各题自己的说明里
    let message = text_of(p, "message").filter(|m| !m.starts_with("Please answer the following question"));
    let lead = lead(server, message);
    match text_of(p, "url") {
        Some(url) => confirm(id, shape, &lead, Some(url)),
        None => from_schema(
            id,
            shape,
            &lead,
            either("requestedSchema", "requested_schema").unwrap_or(&Value::Null),
            p.get("property_order"),
        ),
    }
}

/// ACP 家的提问请求 → 提问表单（纯函数）；不是提问返回 None。
/// `elicitation/create` 是 ACP 的标准方法（Kimi / Qwen），`_x.ai/*` 是 Grok 自己的扩展
pub(super) fn from_acp(method: &str, id: &Value, p: &Value) -> Option<Ask> {
    match method {
        "elicitation/create" => Some(from_mcp(id.clone(), Shape::Acp, p)),
        "_x.ai/mcp/elicit" => Some(from_mcp(id.clone(), Shape::GrokElicit, p)),
        "_x.ai/ask_user_question" => from_questions(id.clone(), Shape::GrokAsk, p.get("questions")?),
        "session/request_permission" if p.pointer("/toolCall/_meta/codebuddy.ai~1toolName")?.as_str()? == "AskUserQuestion" => {
            let id = json!({ "rpc": id, "session": p.get("sessionId")?, "call": p.pointer("/toolCall/toolCallId")? });
            from_questions(id, Shape::CodeBuddy, p.pointer("/toolCall/rawInput/questions")?)
        }
        "cursor/ask_question" => from_cursor(id.clone(), p),
        _ => None,
    }
}

fn text_of<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
}

/// JSON Schema 里一项的可选值：enum（可带 enumNames）、oneOf / anyOf 的 const + title
fn schema_options(s: &Value) -> Vec<(String, Value, Option<String>)> {
    if let Some(list) = s.get("enum").and_then(Value::as_array) {
        let names = s.get("enumNames").and_then(Value::as_array);
        return list
            .iter()
            .enumerate()
            .filter_map(|(i, v)| {
                let raw = v.as_str().map(String::from).unwrap_or_else(|| v.to_string());
                let label = names.and_then(|n| n.get(i)).and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty());
                let label = label.map(String::from).unwrap_or(raw);
                (!label.trim().is_empty()).then(|| (label, v.clone(), None))
            })
            .collect();
    }
    s.get("oneOf")
        .or_else(|| s.get("anyOf"))
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|o| {
                    let v = o.get("const")?.clone();
                    let raw = v.as_str().map(String::from).unwrap_or_else(|| v.to_string());
                    let label = text_of(o, "title").map(String::from).unwrap_or(raw);
                    Some((label, v, text_of(o, "description").map(String::from)))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 说明里「选项: 解释」那几行挪到选项自己的说明上（Qwen 把它们拼在 description 后面），剩下的才是题干
fn split_description(desc: &str, options: &mut [(String, Value, Option<String>)]) -> String {
    let mut rest = Vec::new();
    for line in desc.lines() {
        let hit = options.iter_mut().find_map(|(label, _, d)| {
            let tail = line.trim().strip_prefix(label.as_str())?.strip_prefix(':')?.trim();
            (!tail.is_empty() && d.is_none()).then(|| (d, tail.to_string()))
        });
        match hit {
            Some((slot, tail)) => *slot = Some(tail),
            None => rest.push(line),
        }
    }
    rest.join("\n").trim().to_string()
}

fn plain(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Bool(true) => "是".into(),
        Value::Bool(false) => "否".into(),
        Value::Array(a) => a.iter().map(plain).collect::<Vec<_>>().join("、"),
        other => other.to_string(),
    }
}

/// 题目的先后：Claude 另给 property_order；没有就先必填（按声明的顺序）再其余
fn ordered_keys(schema: &Value, order: Option<&Value>) -> Vec<String> {
    let Some(props) = schema.get("properties").and_then(Value::as_object) else { return Vec::new() };
    let mut keys: Vec<String> = Vec::new();
    let listed = [order, schema.get("required")];
    let named = listed.into_iter().flatten().filter_map(Value::as_array).flatten().filter_map(Value::as_str);
    for k in named.chain(props.keys().map(String::as_str)) {
        if props.contains_key(k) && !keys.iter().any(|x| x == k) {
            keys.push(k.to_string());
        }
    }
    keys.truncate(MAX_FIELDS);
    keys
}

/// MCP 弹问 / ACP elicitation 的表单定义 → 提问表单（纯函数）。
/// `lead` 是请求里的那句说明，放在第一题前面；没有可填的项时只剩「同意 / 不同意」一题
fn from_schema(id: Value, shape: Shape, lead: &str, schema: &Value, order: Option<&Value>) -> Ask {
    let required: Vec<&str> = schema
        .get("required")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let keys = ordered_keys(schema, order);
    let single = keys.len() == 1;
    let mut fields = Vec::new();
    let mut questions = Vec::new();
    for key in keys {
        let s = &schema["properties"][&key];
        let ty = s.get("type").and_then(Value::as_str).unwrap_or("string");
        let title = text_of(s, "title").unwrap_or(&key).to_string();
        let (mut options, kind) = match ty {
            "boolean" => (
                vec![("是".to_string(), json!(true), None), ("否".to_string(), json!(false), None)],
                Kind::One,
            ),
            "array" => (schema_options(s.get("items").unwrap_or(&Value::Null)), Kind::Many),
            "integer" => (schema_options(s), Kind::Integer),
            "number" => (schema_options(s), Kind::Number),
            _ => (schema_options(s), Kind::Text),
        };
        let kind = if kind != Kind::Many && !options.is_empty() { Kind::One } else { kind };
        let own = split_description(text_of(s, "description").unwrap_or(""), &mut options);
        let own = if own.is_empty() && !(single && !lead.is_empty()) { title.clone() } else { own };
        let mut question = own;
        if fields.is_empty() && !lead.is_empty() {
            question = if question.is_empty() { lead.to_string() } else { format!("{lead}\n{question}") };
        }
        let need = required.contains(&key.as_str());
        let default = s.get("default").filter(|v| !v.is_null()).cloned();
        let hint = match (kind, &default, need) {
            (_, Some(d), _) => Some(format!("不填按「{}」", plain(d))),
            (Kind::Number | Kind::Integer, None, true) => Some("填数字".to_string()),
            (Kind::Number | Kind::Integer, None, false) => Some("填数字，可不填".to_string()),
            (_, None, false) => Some("可不填".to_string()),
            _ => None,
        };
        if let Some(h) = hint {
            question.push_str(&format!("（{h}）"));
        }
        // 选项太多摆不下：改成手填，交的时候按选项核对
        let crowded = options.len() > MAX_OPTIONS;
        let shown: Vec<Value> = if crowded {
            Vec::new()
        } else {
            options.iter().map(|(l, _, d)| json!({ "label": l, "description": d })).collect()
        };
        questions.push(json!({
            "id": key,
            "header": title,
            "question": question,
            "multiSelect": kind == Kind::Many && !crowded,
            "isOther": crowded || options.is_empty(),
            "options": shown,
        }));
        fields.push(Field {
            label: title,
            key,
            kind,
            required: need,
            options: options.into_iter().map(|(l, v, _)| (l, v)).collect(),
            free: false,
            default,
        });
    }
    if fields.is_empty() {
        return confirm(id, shape, lead, None);
    }
    Ask {
        pending: PendingAsk { id, shape, fields, confirm: false },
        questions: Value::Array(questions),
        message: lead.to_string(),
    }
}

/// 只要点头的弹问；`url` = 要用户去网页里完成的那种（MCP elicitation 的 url 模式）
fn confirm(id: Value, shape: Shape, lead: &str, url: Option<&str>) -> Ask {
    let yes = if url.is_some() { URL_DONE } else { AGREE };
    let mut question = if lead.is_empty() { "需要你确认后才能继续".to_string() } else { lead.to_string() };
    if let Some(u) = url {
        question = format!("{question}\n在浏览器里打开这个地址：{u}");
    }
    Ask {
        pending: PendingAsk { id, shape, fields: Vec::new(), confirm: true },
        questions: json!([{
            "id": CONFIRM_KEY, "header": "确认", "question": question, "multiSelect": false, "isOther": false,
            "options": [{ "label": yes }, { "label": DISAGREE }],
        }]),
        message: lead.to_string(),
    }
}

/// 已经是「题目 + 选项」形状的提问（Grok `ask_user_question`、OpenCode `question`）→ 提问表单（纯函数）；没有能认的题返回 None
pub(super) fn from_questions(id: Value, shape: Shape, list: &Value) -> Option<Ask> {
    let mut fields = Vec::new();
    let mut questions = Vec::new();
    for q in list.as_array()?.iter().take(MAX_FIELDS) {
        let question = text_of(q, "question")?;
        let many = ["multiSelect", "multiple"].iter().any(|k| q.get(*k).and_then(Value::as_bool) == Some(true));
        // OpenCode 用 custom: false 表示只能从选项里挑；Grok 总是能自己写
        let free = q.get("custom").and_then(Value::as_bool) != Some(false);
        let options: Vec<(String, Option<&str>)> = q
            .get("options")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|o| Some((text_of(o, "label")?.to_string(), text_of(o, "description")))).collect())
            .unwrap_or_default();
        let key = format!("q{}", fields.len());
        questions.push(json!({
            "id": key,
            "header": text_of(q, "header"),
            "question": question,
            "multiSelect": many,
            "isOther": free,
            "options": options.iter().map(|(l, d)| json!({ "label": l, "description": d })).collect::<Vec<_>>(),
        }));
        fields.push(Field {
            key,
            label: question.to_string(),
            kind: if many { Kind::Many } else { Kind::One },
            required: false,
            options: options.into_iter().map(|(l, _)| (l.clone(), Value::String(l))).collect(),
            free: true,
            default: None,
        });
    }
    let message = questions.first().and_then(|q| q["question"].as_str()).unwrap_or("").to_string();
    (!fields.is_empty()).then(|| Ask {
        pending: PendingAsk { id, shape, fields, confirm: false },
        questions: Value::Array(questions),
        message,
    })
}

/// Cursor 的题：选项有自己的编号，只能从里面挑
fn from_cursor(id: Value, p: &Value) -> Option<Ask> {
    let mut fields = Vec::new();
    let mut questions = Vec::new();
    for q in p.get("questions")?.as_array()?.iter().take(MAX_FIELDS) {
        let (key, prompt) = (text_of(q, "id")?.to_string(), text_of(q, "prompt")?.to_string());
        let many = q.get("allowMultiple").and_then(Value::as_bool) == Some(true);
        let options: Vec<(String, Value)> = q
            .get("options")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|o| Some((text_of(o, "label")?.to_string(), o.get("id")?.clone()))).collect())
            .unwrap_or_default();
        questions.push(json!({
            "id": key,
            "header": text_of(p, "title"),
            "question": prompt,
            "multiSelect": many,
            "isOther": false,
            "options": options.iter().map(|(l, _)| json!({ "label": l })).collect::<Vec<_>>(),
        }));
        let kind = if many { Kind::Many } else { Kind::One };
        fields.push(Field { key, label: prompt, kind, required: false, options, free: false, default: None });
    }
    let message = fields.first()?.label.clone();
    Some(Ask { pending: PendingAsk { id, shape: Shape::Cursor, fields, confirm: false }, questions: Value::Array(questions), message })
}

/// 多选答案按「, 」连着交上来（前端 native-ask.ts）：选项文字里也可能有逗号，按已知选项从长到短认，认不出的当自己写的
fn split_many(text: &str, options: &[(String, Value)]) -> (Vec<Value>, Option<String>) {
    let mut by_len: Vec<&(String, Value)> = options.iter().collect();
    by_len.sort_by_key(|(l, _)| std::cmp::Reverse(l.len()));
    let mut rest = text.trim();
    let mut out = Vec::new();
    while !rest.is_empty() {
        let hit = by_len.iter().find_map(|(label, v)| {
            let tail = rest.strip_prefix(label.as_str())?;
            (tail.is_empty() || tail.starts_with(',')).then(|| (v.clone(), tail.trim_start_matches(',').trim_start()))
        });
        let Some((v, tail)) = hit else { return (out, Some(rest.to_string())) };
        if !out.contains(&v) {
            out.push(v);
        }
        rest = tail;
    }
    (out, None)
}

impl Field {
    /// 交上来的文字 → 要回的值；None = 没填且可以不填
    fn value(&self, raw: Option<&str>) -> Result<Option<Value>, String> {
        let Some(text) = raw.map(str::trim).filter(|t| !t.is_empty()) else {
            return match &self.default {
                Some(d) => Ok(Some(d.clone())),
                None if self.required => Err(format!("「{}」还没填", self.label)),
                None => Ok(None),
            };
        };
        let pick = |t: &str| {
            self.options.iter().find(|(l, v)| l == t || v.as_str() == Some(t)).map(|(_, v)| v.clone())
        };
        match self.kind {
            Kind::Text => Ok(Some(json!(text))),
            Kind::Integer => text
                .parse::<i64>()
                .map(|n| Some(json!(n)))
                .map_err(|_| format!("「{}」要填整数", self.label)),
            Kind::Number => match text.parse::<f64>() {
                Ok(n) if n.is_finite() => Ok(Some(json!(n))),
                _ => Err(format!("「{}」要填数字", self.label)),
            },
            Kind::One => match pick(text) {
                Some(v) => Ok(Some(v)),
                None if self.free => Ok(Some(json!(text))),
                None => Err(format!("「{}」只能从给出的选项里选", self.label)),
            },
            Kind::Many => {
                let (mut picked, other) = split_many(text, &self.options);
                match other {
                    Some(o) if self.free || self.options.is_empty() => picked.push(json!(o)),
                    Some(o) => return Err(format!("「{}」里的「{o}」不在选项里", self.label)),
                    None => {}
                }
                Ok(Some(Value::Array(picked)))
            }
        }
    }
}

impl PendingAsk {
    fn answer<'a>(answers: Option<&'a Value>, key: &str) -> Option<&'a str> {
        answers.and_then(|a| a.get(key)).and_then(Value::as_str)
    }

    /// 表单里选了「不同意」：按拒绝回
    fn refused(&self, answers: Option<&Value>) -> bool {
        self.confirm && Self::answer(answers, CONFIRM_KEY) == Some(DISAGREE)
    }

    /// 回给 CLI 的结果本体（纯函数）。`accept` = 交了答案，否则是整组不答
    fn body(&self, accept: bool, answers: Option<&Value>) -> Result<Value, String> {
        if !accept || self.refused(answers) {
            return Ok(match self.shape {
                Shape::GrokAsk => json!({ "outcome": "cancelled" }),
                Shape::GrokElicit => json!({ "outcome": "decline" }),
                Shape::CodeBuddy => json!({ "decision": "deny" }),
                Shape::Cursor => json!({ "outcome": { "outcome": "skipped", "reason": "User skipped the questions" } }),
                _ => json!({ "action": "decline" }),
            });
        }
        let mut values = Vec::new();
        for f in &self.fields {
            values.push((f, f.value(Self::answer(answers, &f.key))?));
        }
        // 「题目 + 选项」这类：每题一组选中的文字
        let list = |v: Option<Value>| match v {
            Some(Value::Array(a)) => Value::Array(a),
            Some(v) => json!([v]),
            None => json!([]),
        };
        Ok(match self.shape {
            Shape::OpenCode => json!({ "answers": values.into_iter().map(|(_, v)| list(v)).collect::<Vec<_>>() }),
            Shape::Cursor => {
                let picked = values.into_iter().map(|(f, v)| json!({ "questionId": f.key, "selectedOptionIds": list(v) }));
                json!({ "outcome": { "outcome": "answered", "answers": picked.collect::<Vec<_>>() } })
            }
            Shape::GrokAsk | Shape::CodeBuddy => {
                // Grok 按题目原文作键；CodeBuddy 按第几题（q_0、q_1…），用原文它当没答
                let grok = self.shape == Shape::GrokAsk;
                let named = values.into_iter().enumerate().filter(|(_, (_, v))| v.is_some());
                let map: Map<String, Value> =
                    named.map(|(i, (f, v))| (if grok { f.label.clone() } else { format!("q_{i}") }, list(v))).collect();
                if grok {
                    json!({ "outcome": "accepted", "answers": map })
                } else {
                    json!({ "decision": "allow", "answers": map })
                }
            }
            _ => {
                let map: Map<String, Value> =
                    values.into_iter().filter_map(|(f, v)| Some((f.key.clone(), v?))).collect();
                let key = if self.shape == Shape::GrokElicit { "outcome" } else { "action" };
                json!({ key: "accept", "content": map })
            }
        })
    }

    /// 套上各家的信封（纯函数）
    fn envelope(&self, body: Value) -> Value {
        match self.shape {
            Shape::Claude => json!({
                "type": "control_response",
                "response": { "subtype": "success", "request_id": self.id, "response": body },
            }),
            // 停下这一轮时还挂着的：那条审批按作废回
            Shape::CodeBuddy => json!({ "jsonrpc": "2.0", "id": self.id["rpc"], "result": { "outcome": { "outcome": "cancelled" } } }),
            _ => json!({ "jsonrpc": "2.0", "id": self.id, "result": body }),
        }
    }
}

/// 出一张提问卡，等人答
pub(super) fn open(ch: &Channel, key: String, call_id: Option<String>, name: &str, ask: Ask) {
    if let Ok(mut asks) = ch.asks.lock() {
        asks.insert(key.clone(), ask.pending);
    }
    feed(
        ch,
        vec![
            ChannelEvent::ApprovalAsked {
                request_id: Some(key.clone()),
                call_id,
                name: Some(name.to_string()),
                input: json!({ "message": ask.message }),
                replyable: true,
                detail: None,
            },
            ChannelEvent::ApprovalQuestions { request_id: key, questions: ask.questions },
        ],
    );
}

/// 对方撤回了这一问（工具被取消、这一轮停了）：撤卡，不用回话
pub(super) fn withdraw(ch: &Channel, key: &str) -> bool {
    let mine = ch.asks.lock().is_ok_and(|mut a| a.remove(key).is_some());
    mine || ch.codex.lock().is_ok_and(|mut st| st.asks.remove(key).is_some())
}

/// 停下这一轮时：还挂着的一律按「不答」回，不然那头的工具一直等着
pub(super) fn cancel_all(ch: &Channel) {
    let stale: Vec<(String, PendingAsk)> = ch.asks.lock().map(|mut a| a.drain().collect()).unwrap_or_default();
    if stale.is_empty() {
        return;
    }
    if let Ok(writer) = writer_of(ch) {
        for (_, ask) in &stale {
            if let Ok(body) = ask.body(false, None) {
                let _ = write_line(&writer, &ask.envelope(body));
            }
        }
    }
    feed(ch, stale.into_iter().map(|(k, _)| ChannelEvent::ApprovalResolved { request_id: Some(k) }).collect());
}

/// OpenCode 1.x 的提问：题目就在审批卡上，服务端按请求号收答案（终端界面连着同一个服务，两边答了都算）
fn opencode_ask(ch: &Channel, key: &str) -> Option<(PendingAsk, String, String)> {
    let (base, password) = match ch.replier.lock().ok()?.as_ref()? {
        Replier::OpenCode { port, password } => (format!("http://127.0.0.1:{port}"), password.clone()),
        _ => return None,
    };
    let t = ch.tracker.lock().ok()?;
    let questions = t.native_questions.get(key)?;
    let ask = from_questions(json!(key), Shape::OpenCode, questions)?;
    Some((ask.pending, format!("{base}/question/{key}"), password))
}

/// 聊天层在提问卡上交了答案（或点了不答）。返回 None = 这条不归这里管
pub(super) async fn try_reply(
    ch: &Channel,
    key: &str,
    decision: &str,
    answers: Option<&Value>,
) -> Option<Result<(), String>> {
    let accept = decision != "deny";
    let known = ch.asks.lock().ok().and_then(|a| a.get(key).cloned());
    let known = known.or_else(|| ch.codex.lock().ok().and_then(|st| st.asks.get(key).cloned()));
    let Some(ask) = known else {
        let (ask, url, password) = opencode_ask(ch, key)?;
        return Some(match ask.body(accept, answers) {
            Ok(body) => post_opencode(ch, key, &url, &password, accept, body).await,
            Err(e) => Err(e),
        });
    };
    let sent = ask.body(accept, answers).and_then(|body| {
        if ask.shape == Shape::CodeBuddy {
            return acp_ext::resolve_codebuddy(ch, &ask.id, body);
        }
        let msg = ask.envelope(body);
        let codex = match ch.replier.lock().map_err(|_| "实时通道已关闭")?.as_ref() {
            Some(Replier::Codex { stream }) => Some(stream.clone()),
            _ => None,
        };
        match codex {
            Some(stream) => ws_send(&stream, &msg),
            None => {
                let writer = writer_of(ch)?;
                write_line(&writer, &msg)
            }
        }
    });
    // 填得不对（如要数字填了字）时卡片留着接着改；送出去了才撤
    if sent.is_ok() {
        withdraw(ch, key);
        feed(ch, vec![ChannelEvent::ApprovalResolved { request_id: Some(key.to_string()) }]);
    }
    Some(sent)
}

async fn post_opencode(
    ch: &Channel,
    key: &str,
    url: &str,
    password: &str,
    accept: bool,
    body: Value,
) -> Result<(), String> {
    let client = crate::net::client(crate::net::Route::Loopback, Some(Duration::from_secs(5)))?;
    let req = if accept { client.post(format!("{url}/reply")).json(&body) } else { client.post(format!("{url}/reject")) };
    let resp = req
        .header("Authorization", basic_auth(password))
        .send()
        .await
        .map_err(|e| format!("回复失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("回复失败（{}）", resp.status()));
    }
    feed(ch, vec![ChannelEvent::ApprovalResolved { request_id: Some(key.to_string()) }]);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(q: &Value) -> Vec<String> {
        q.as_array().unwrap().iter().map(|x| x["id"].as_str().unwrap().to_string()).collect()
    }

    /// Kimi 2.11.0 / Qwen 0.31.0 实录形状：选项标题与要回的值分开，Qwen 把选项说明拼在 description 后面
    #[test]
    fn acp_elicitation_becomes_a_question_form_and_answers_by_const() {
        let p = json!({ "sessionId": "s", "toolCallId": "c1", "mode": "form", "message": "Please answer the following question(s):",
            "requestedSchema": { "type": "object", "required": ["q0"], "properties": { "q0": {
                "type": "string", "title": "Color", "description": "Pick color?\nRed: warm\nGreen: calm",
                "oneOf": [{ "const": "r", "title": "Red" }, { "const": "g", "title": "Green" }] } } } });
        let ask = from_acp("elicitation/create", &json!(7), &p).unwrap();
        let q = &ask.questions[0];
        assert_eq!((q["question"].as_str(), q["header"].as_str()), (Some("Pick color?"), Some("Color")));
        assert_eq!(q["options"], json!([{ "label": "Red", "description": "warm" }, { "label": "Green", "description": "calm" }]));
        assert_eq!(q["isOther"], json!(false));
        let body = ask.pending.body(true, Some(&json!({ "q0": "Green" }))).unwrap();
        assert_eq!(body, json!({ "action": "accept", "content": { "q0": "g" } }));
        assert_eq!(ask.pending.envelope(body)["id"], json!(7));
        assert!(ask.pending.body(true, Some(&json!({}))).is_err(), "必填没答不能当答了");
        assert!(ask.pending.body(true, Some(&json!({ "q0": "Blue" }))).is_err());
        assert_eq!(ask.pending.body(false, None).unwrap(), json!({ "action": "decline" }));
        assert!(from_acp("fs/read_text_file", &json!(1), &p).is_none());
    }

    /// Claude 的弹问：字段下划线写法，题目顺序看 property_order；数字、开关、多选各按类型回
    #[test]
    fn claude_elicitation_keeps_order_and_types() {
        let req = json!({ "subtype": "elicitation", "mcp_server_name": "db", "message": "连接信息", "mode": "form",
            "property_order": ["port", "ssl", "tags", "note"],
            "requested_schema": { "type": "object", "required": ["port"], "properties": {
                "note": { "type": "string" },
                "port": { "type": "integer", "title": "端口" },
                "ssl": { "type": "boolean", "default": true },
                "tags": { "type": "array", "items": { "enum": ["a", "a, b", "c"] } } } } });
        let ask = from_mcp(json!("r1"), Shape::Claude, &req);
        assert_eq!(ids(&ask.questions), ["port", "ssl", "tags", "note"]);
        let first = ask.questions[0]["question"].as_str().unwrap();
        assert!(first.starts_with("MCP 服务「db」：连接信息\n端口") && first.ends_with("（填数字）"), "{first}");
        assert_eq!(ask.questions[2]["multiSelect"], json!(true));
        let body = ask.pending.body(true, Some(&json!({ "port": "5432", "tags": "a, b, c" }))).unwrap();
        // 没答的开关用默认值，没答的可选项不带；选项文字里的逗号不拆开
        assert_eq!(body, json!({ "action": "accept", "content": { "port": 5432, "ssl": true, "tags": ["a, b", "c"] } }));
        assert_eq!(
            ask.pending.envelope(body.clone()),
            json!({ "type": "control_response", "response": { "subtype": "success", "request_id": "r1", "response": body } })
        );
        assert!(ask.pending.body(true, Some(&json!({ "port": "abc" }))).unwrap_err().contains("端口"));
    }

    #[test]
    fn forms_without_fields_or_with_a_link_only_ask_for_consent() {
        let ask = from_mcp(json!(1), Shape::Codex, &json!({ "serverName": "x", "message": "继续？", "requestedSchema": { "type": "object", "properties": {} } }));
        assert_eq!(ids(&ask.questions), [CONFIRM_KEY]);
        assert_eq!(ask.pending.body(true, Some(&json!({ CONFIRM_KEY: AGREE }))).unwrap(), json!({ "action": "accept", "content": {} }));
        assert_eq!(ask.pending.body(true, Some(&json!({ CONFIRM_KEY: DISAGREE }))).unwrap(), json!({ "action": "decline" }));
        let link = from_mcp(json!(1), Shape::Acp, &json!({ "mode": "url", "message": "登录", "url": "https://example.com/a" }));
        assert!(link.questions[0]["question"].as_str().unwrap().contains("https://example.com/a"));
        assert_eq!(link.questions[0]["options"][0]["label"], json!(URL_DONE));
    }

    /// CodeBuddy 2.191.6 实录：提问是一条普通审批，答案按第几题作键另发
    #[test]
    fn codebuddy_question_hides_inside_a_permission_request() {
        let p = json!({ "sessionId": "s", "options": [{ "kind": "allow_once", "optionId": "allow", "name": "Allow" }],
            "toolCall": { "toolCallId": "c1", "_meta": { "codebuddy.ai/toolName": "AskUserQuestion" },
                "rawInput": { "questions": [{ "question": "A or B?", "header": "Pick", "multiSelect": false, "options": [{ "label": "A" }, { "label": "B" }] }] } } });
        let ask = from_acp("session/request_permission", &json!(0), &p).unwrap();
        assert_eq!(ask.pending.body(true, Some(&json!({ "q0": "B" }))).unwrap(), json!({ "decision": "allow", "answers": { "q_0": ["B"] } }));
        assert_eq!(ask.pending.body(false, None).unwrap(), json!({ "decision": "deny" }));
        assert_eq!(ask.pending.envelope(Value::Null)["result"]["outcome"]["outcome"], "cancelled");
        let bash = json!({ "sessionId": "s", "toolCall": { "toolCallId": "c2", "_meta": { "codebuddy.ai/toolName": "Bash" } } });
        assert!(from_acp("session/request_permission", &json!(1), &bash).is_none());
    }

    #[test]
    fn cursor_answers_by_option_id() {
        let p = json!({ "toolCallId": "t", "title": "选方案", "questions": [
            { "id": "a", "prompt": "用哪个库？", "options": [{ "id": "o1", "label": "甲" }, { "id": "o2", "label": "乙" }], "allowMultiple": true },
            { "id": "b", "prompt": "要测试吗？", "options": [{ "id": "y", "label": "要" }], "allowMultiple": false }] });
        let ask = from_acp("cursor/ask_question", &json!(2), &p).unwrap();
        assert_eq!(ask.questions[0]["isOther"], json!(false));
        assert_eq!(
            ask.pending.body(true, Some(&json!({ "a": "乙, 甲" }))).unwrap(),
            json!({ "outcome": { "outcome": "answered", "answers": [
                { "questionId": "a", "selectedOptionIds": ["o2", "o1"] }, { "questionId": "b", "selectedOptionIds": [] }] } })
        );
        assert_eq!(ask.pending.body(false, None).unwrap()["outcome"]["outcome"], "skipped");
    }

    /// Grok 1.0.116 实测：提问回 accepted + 按题目文本作键，MCP 弹问回 accept + content，写错一个字都当成没答
    #[test]
    fn grok_replies_use_its_own_outcome_words() {
        let ask = from_acp("_x.ai/ask_user_question", &json!(3), &json!({ "questions": [
            { "question": "Which?", "options": [{ "label": "Red" }, { "label": "Green" }], "multiSelect": true }] })).unwrap();
        assert_eq!(
            ask.pending.body(true, Some(&json!({ "q0": "Green, 自己写的" }))).unwrap(),
            json!({ "outcome": "accepted", "answers": { "Which?": ["Green", "自己写的"] } })
        );
        assert_eq!(ask.pending.body(false, None).unwrap(), json!({ "outcome": "cancelled" }));
        let mcp = from_acp("_x.ai/mcp/elicit", &json!(4), &json!({ "serverName": "x", "message": "name", "requestedSchema": {
            "properties": { "name": { "type": "string" } }, "required": ["name"] } })).unwrap();
        assert_eq!(
            mcp.pending.body(true, Some(&json!({ "name": "Bob" }))).unwrap(),
            json!({ "outcome": "accept", "content": { "name": "Bob" } })
        );
        assert_eq!(mcp.pending.body(false, None).unwrap(), json!({ "outcome": "decline" }));
    }

    #[test]
    fn opencode_answers_are_one_list_per_question() {
        let ask = from_questions(Value::Null, Shape::OpenCode, &json!([
            { "question": "A?", "header": "甲", "options": [{ "label": "x" }], "custom": false },
            { "question": "B?", "options": [{ "label": "y" }, { "label": "z" }], "multiple": true }])).unwrap();
        assert_eq!((&ask.questions[0]["isOther"], &ask.questions[1]["multiSelect"]), (&json!(false), &json!(true)));
        assert_eq!(ask.pending.body(true, Some(&json!({ "q1": "z, y" }))).unwrap(), json!({ "answers": [[], ["z", "y"]] }));
        assert!(from_questions(Value::Null, Shape::OpenCode, &json!([])).is_none());
    }

    /// 选项摆不下时改手填，交的时候仍按选项核对
    #[test]
    fn long_enums_fall_back_to_typing_but_stay_checked() {
        let many: Vec<String> = (0..40).map(|i| format!("v{i}")).collect();
        let ask = from_mcp(json!(1), Shape::Acp, &json!({ "message": "m", "requestedSchema": {
            "properties": { "k": { "type": "string", "enum": many } }, "required": ["k"] } }));
        assert_eq!((&ask.questions[0]["options"], &ask.questions[0]["isOther"]), (&json!([]), &json!(true)));
        assert!(ask.pending.body(true, Some(&json!({ "k": "v39" }))).is_ok());
        assert!(ask.pending.body(true, Some(&json!({ "k": "nope" }))).is_err());
    }
}
