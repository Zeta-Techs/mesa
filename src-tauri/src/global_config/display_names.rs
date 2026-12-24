//! 「设为全局」时把连接里改过的模型显示名写进 Gemini、Kimi 的配置。其余几家写条目时直接用 `Profile::model_label`；
//! 这两家的补丁函数只收连接名，改过的名字在这里补上。没改过的保持「连接名 · 模型」

use super::{parse_jsonc_doc, parse_toml_doc, to_pretty};
use crate::profiles::Profile;
use serde_json::json;

/// 只改 Mesa 登记过的自定义型号：Gemini 自带型号没有条目，名字由 CLI 定（补一条会盖掉它的能力判断）
pub(super) fn patch_gemini(content: String, profile: &Profile) -> Result<String, String> {
    let names = &profile.role_models.display_names;
    if names.is_empty() {
        return Ok(content);
    }
    let mut v = parse_jsonc_doc(Some(&content))?;
    if let Some(defs) = v.pointer_mut("/modelConfigs/modelDefinitions").and_then(|d| d.as_object_mut()) {
        for (model, name) in names.iter().filter(|(m, _)| profile.models.contains(m)) {
            if let Some(def) = defs.get_mut(model).and_then(|d| d.as_object_mut()) {
                def.insert("displayName".into(), json!(name));
            }
        }
    }
    to_pretty(&v)
}

/// 本渠道的模型段逐个改 `display_name`
pub(super) fn patch_kimi(content: String, profile: &Profile) -> Result<String, String> {
    let names = &profile.role_models.display_names;
    if names.is_empty() {
        return Ok(content);
    }
    let pid = profile.provider_name();
    let mut doc = parse_toml_doc(Some(&content))?;
    if let Some(models) = doc.get_mut("models").and_then(|m| m.as_table_like_mut()) {
        for (_, entry) in models.iter_mut() {
            let Some(t) = entry.as_table_like_mut() else { continue };
            if t.get("provider").and_then(|p| p.as_str()) != Some(pid.as_str()) {
                continue;
            }
            if let Some(name) = t.get("model").and_then(|m| m.as_str()).and_then(|m| names.get(m)) {
                t.insert("display_name", toml_edit::value(name.as_str()));
            }
        }
    }
    Ok(doc.to_string())
}
