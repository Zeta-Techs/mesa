//! CLI 自己给的会话选项（2026-12-24）：模型、思考档、权限档之外，CLI 列出什么就显示什么，不逐家写死。
//!
//! - ACP 家读 `configOptions`：Qwen Code `workflow_mode`、CodeBuddy `sandbox` / `multitask` / `context_window`，
//!   以后新增的也会自己出现；改走 `session/set_config_option`，布尔项必须带 `type: boolean`（实测不带会被拒）。
//! - Claude Code 的输出风格与快速模式（只有目录里标了 supportsFastMode 的模型）改走 `apply_flag_settings`，下一句起生效，只管这个进程、不写用户配置。

use super::extras::ExtrasPatch;
use super::*;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionOptionDto {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub value: String,
    pub choices: Vec<SessionChoiceDto>,
    /// 协议里是布尔项：回写时要给布尔值
    #[serde(skip)]
    pub boolean: bool,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionChoiceDto {
    pub value: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

const OUTPUT_STYLE: &str = "output_style";
pub(super) const FAST_MODE: &str = "fast_mode";

fn text(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(|s| s.chars().take(200).collect())
}

/// 模型、思考档、权限档各有自己的入口，不重复列
fn has_own_control(id: &str, category: &str) -> bool {
    matches!(category, "mode" | "model" | "thought_level")
        || matches!(id, "mode" | "model" | "thought_level" | "reasoning_effort" | "thinking")
}

/// 有的选项列出来但这段对话里用不了（Qwen 在 `_meta` 里标 available: false）
fn unavailable(o: &Value) -> bool {
    let meta = o.get("_meta").and_then(Value::as_object);
    meta.is_some_and(|m| m.values().any(|v| v.get("available").and_then(Value::as_bool) == Some(false)))
}

/// 选项值可能分组（`{group, options: […]}`），摊平
fn flat_choices(o: &Value) -> Vec<&Value> {
    let list = o.get("options").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    list.iter()
        .flat_map(|c| match c.get("options").and_then(Value::as_array) {
            Some(sub) => sub.iter().collect(),
            None => vec![c],
        })
        .collect()
}

fn parse_option(o: &Value) -> Option<SessionOptionDto> {
    let id = acp::config_id_of(o)?.to_string();
    if has_own_control(&id, o.get("category").and_then(Value::as_str).unwrap_or("")) || unavailable(o) {
        return None;
    }
    let boolean = o.get("type").and_then(Value::as_str) == Some("boolean");
    let current = o.get("currentValue")?;
    let (value, choices) = if boolean {
        (current.as_bool()?.to_string(), on_off())
    } else {
        let choices: Vec<_> = flat_choices(o)
            .into_iter()
            .filter_map(|c| {
                let value = text(c, "value")?;
                Some(SessionChoiceDto { name: text(c, "name").unwrap_or_else(|| value.clone()), description: text(c, "description"), value })
            })
            .collect();
        (current.as_str()?.to_string(), choices)
    };
    // 只有一个可选值的没什么可换
    (choices.len() > 1).then(|| SessionOptionDto {
        name: text(o, "name").unwrap_or_else(|| id.clone()),
        description: text(o, "description"),
        id,
        value,
        choices,
        boolean,
    })
}

fn on_off() -> Vec<SessionChoiceDto> {
    ["false", "true"].map(|v| SessionChoiceDto { value: v.into(), name: v.into(), description: None }).into()
}

/// 快速模式这一项（Claude Code、Codex）
pub(super) fn fast_mode(on: bool) -> SessionOptionDto {
    SessionOptionDto { id: FAST_MODE.into(), name: "Fast mode".into(), value: on.to_string(), choices: on_off(), boolean: true, ..Default::default() }
}

/// CodeBuddy 每个模型的积分倍率（`_meta.credits` = 「x0.34 credits」）→「0.34 倍积分」
fn model_notes(options: &[Value]) -> BTreeMap<String, String> {
    let model = options.iter().find(|o| acp::config_id_of(o) == Some("model"));
    let Some(model) = model else { return BTreeMap::new() };
    flat_choices(model)
        .into_iter()
        .filter_map(|c| {
            let credits = c.pointer("/_meta/credits").and_then(Value::as_str)?;
            let rate: f64 = credits.trim().trim_start_matches('x').split_whitespace().next()?.parse().ok()?;
            let note = if rate == 0.0 { "不扣积分".to_string() } else { format!("{rate} 倍积分") };
            Some((text(c, "value")?, note))
        })
        .collect()
}

/// ACP 的整份 `configOptions` → 选项与模型附注（每次都是全量，直接换掉）
pub(super) fn from_config_options(options: &[Value]) -> ChannelEvent {
    ChannelEvent::Extras(ExtrasPatch::Options {
        options: options.iter().filter_map(parse_option).collect(),
        model_notes: model_notes(options),
    })
}

/// Claude：`initialize` 回包里的输出风格（换过的以 `style` 为准），模型支持时加一项快速模式
pub(super) fn from_claude(info: &Value, style: Option<&str>, fast: Option<bool>) -> ChannelEvent {
    let styles = info.get("available_output_styles").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let choices: Vec<_> =
        styles.iter().filter_map(Value::as_str).map(|s| SessionChoiceDto { value: s.into(), name: s.into(), description: None }).collect();
    let mut options = Vec::new();
    if choices.len() > 1 {
        let value = style.map(String::from).or_else(|| text(info, "output_style")).unwrap_or_else(|| "default".into());
        options.push(SessionOptionDto { id: OUTPUT_STYLE.into(), name: "Output style".into(), value, choices, ..Default::default() });
    }
    options.extend(fast.map(fast_mode));
    ChannelEvent::Extras(ExtrasPatch::Options { options, model_notes: BTreeMap::new() })
}

fn set_option(ch: &Channel, id: &str, value: &str) -> Result<(), String> {
    let (kind, option) = {
        let t = ch.tracker.lock().map_err(|_| "实时通道已关闭")?;
        (t.snap.kind, t.snap.extras.options.iter().find(|o| o.id == id).cloned())
    };
    let option = option.filter(|o| o.choices.iter().any(|c| c.value == value)).ok_or("这个选项现在不能这样设")?;
    if kind == "claude-native" {
        let fast = id == FAST_MODE;
        let settings = if fast { json!({ "fastMode": value == "true" }) } else { json!({ "outputStyle": value }) };
        claude_native::call_control(ch, json!({ "subtype": "apply_flag_settings", "settings": settings }))?;
        if let Ok(mut st) = ch.claude.lock() {
            if fast {
                st.fast = value == "true";
            } else {
                st.style = Some(value.to_string());
            }
        }
    } else if kind == "codex" {
        native_commands::set_codex_option(ch, id, value)?;
    } else {
        let (sid, protocol) = {
            let st = ch.acp.lock().map_err(|_| "实时通道已关闭")?;
            (st.session.clone().ok_or("还没开好这段对话，稍等一下再切换")?, st.protocol)
        };
        let mut params = acp::config_params(protocol, &sid, id, value);
        if option.boolean {
            params["type"] = json!("boolean");
            params["value"] = json!(value == "true");
        }
        let r = acp::call(ch, "session/set_config_option", params, Duration::from_secs(10))?;
        if let Some(e) = acp::error_text(&r) {
            return Err(e);
        }
        // 回包带整份选项：换一项可能连着改别的
        if let Some(all) = r.pointer("/result/configOptions").and_then(Value::as_array) {
            feed(ch, vec![from_config_options(all)]);
            return Ok(());
        }
    }
    feed(ch, vec![ChannelEvent::Extras(ExtrasPatch::OptionValue { id: id.into(), value: value.into() })]);
    Ok(())
}

/// 改一个会话选项（模型菜单里「这段对话的选项」）
#[tauri::command]
pub async fn chat_channel_set_option(tab_id: String, option_id: String, value: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ch = channel_for_tab(&tab_id).ok_or("实时通道不可用")?;
        set_option(&ch, &option_id, &value)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parsed(options: Value) -> (Vec<SessionOptionDto>, BTreeMap<String, String>) {
        match from_config_options(options.as_array().unwrap()) {
            ChannelEvent::Extras(ExtrasPatch::Options { options, model_notes }) => (options, model_notes),
            other => panic!("{other:?}"),
        }
    }

    /// CodeBuddy 2.191.5 实录（删减）：权限、模型、思考档不重复列，布尔项和下拉项都收
    #[test]
    fn codebuddy_lists_everything_without_its_own_control() {
        let (options, notes) = parsed(json!([
            { "type": "select", "id": "mode", "category": "mode", "currentValue": "default", "options": [{ "value": "default" }, { "value": "plan" }] },
            { "type": "select", "id": "model", "category": "model", "currentValue": "fast", "options": [
                { "value": "auto", "name": "Auto", "_meta": { "credits": "" } },
                { "value": "fast", "name": "Fast", "_meta": { "credits": "x0.34 credits" } },
                { "value": "hy3", "name": "Hy3", "_meta": { "credits": "x0.00 credits" } } ] },
            { "type": "select", "id": "thought_level", "category": "thought_level", "currentValue": "low", "options": [{ "value": "low" }, { "value": "high" }] },
            { "type": "select", "id": "sandbox", "name": "Sandbox", "category": "sandbox", "currentValue": "false", "options": [
                { "value": "true", "name": "Sandbox Environment" }, { "value": "false", "name": "Local Environment" }] },
            { "type": "boolean", "id": "multitask", "name": "Multitask", "category": "_codebuddy.ai/multitask", "currentValue": false },
            { "type": "select", "id": "context_window", "category": "context_window", "currentValue": "200000", "options": [{ "value": "200000", "name": "200K" }] }
        ]));
        assert_eq!(options.iter().map(|o| (o.id.as_str(), o.value.as_str(), o.boolean)).collect::<Vec<_>>(), [("sandbox", "false", false), ("multitask", "false", true)]);
        assert_eq!(options[0].choices[0].name, "Sandbox Environment");
        assert_eq!(notes, BTreeMap::from([("fast".into(), "0.34 倍积分".into()), ("hy3".into(), "不扣积分".into())]));
    }

    /// Qwen 0.31.0：这段对话用不了的 workflow_mode 不列；能用时列
    #[test]
    fn options_marked_unavailable_are_left_out() {
        let workflow = |ok: bool| json!([{ "id": "workflow_mode", "name": "Workflow mode", "type": "select", "currentValue": "off",
            "options": [{ "value": "off", "name": "Off" }, { "value": "on", "name": "On" }], "_meta": { "qwen.workflowMode": { "available": ok } } }]);
        assert!(parsed(workflow(false)).0.is_empty());
        assert_eq!(parsed(workflow(true)).0[0].choices.len(), 2);
    }

    #[test]
    fn claude_output_styles_come_from_initialize() {
        let info = json!({ "output_style": "default", "available_output_styles": ["default", "Concise", "Learning"] });
        let options = |info: &Value, style, fast| match from_claude(info, style, fast) {
            ChannelEvent::Extras(ExtrasPatch::Options { options, .. }) => options,
            other => panic!("{other:?}"),
        };
        let first = options(&info, None, None);
        assert_eq!((first.len(), first[0].id.as_str(), first[0].value.as_str(), first[0].choices.len()), (1, OUTPUT_STYLE, "default", 3));
        // 换过的照换过的报；模型支持时多一项快速模式
        let both = options(&info, Some("Concise"), Some(true));
        assert_eq!((both[0].value.as_str(), both[1].id.as_str(), both[1].value.as_str()), ("Concise", FAST_MODE, "true"));
        assert!(options(&json!({}), None, None).is_empty());
    }
}
