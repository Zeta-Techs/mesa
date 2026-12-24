//! CodeBuddy 的模型条目：「设为全局」写 `~/.codebuddy/models.json`，从 Mesa 开对话时走环境变量，两边同一份声明。
//!
//! 为什么启动时也要声明：CodeBuddy 只给「会思考」的模型发思考档，自带名单（glm-5.3 等）以外的一律当不会——
//! `--effort`、settings.json 的 `reasoningEffort`、对话中切档全都收下却不发，也不报错（2.191.6 假网关实测，2026-12-24）。

use crate::model_registry as registry;
use crate::profiles::Profile;
use serde_json::{json, Value};

/// 随进程声明产品配置的环境变量。同名不带 `_V3` 的那个 2.191.6 不读（实测）
const PRODUCT_CONFIG_ENV: &str = "ACC_PRODUCT_CONFIG_V3";

/// 一个模型的条目。能力只写确知的；思考能力另看用户选没选档：选了就声明（模型库确知不会思考的除外），
/// 没选又不确定的不声明——声明了它会自己发 `high`
pub(crate) fn model_entry(profile: &Profile, model: &str, name: String) -> Value {
    let gw = profile.gateway_id.as_deref();
    let mut e = json!({ "id": model, "name": name, "vendor": "Mesa", "supportsToolCall": true });
    if let Some(ctx) = registry::model_context_size_declared_for(model, gw) {
        e["maxInputTokens"] = json!(ctx);
    }
    if registry::model_supports_vision_declared_for(model, gw) == Some(true) {
        e["supportsImages"] = json!(true);
    }
    let effort = profile.request_policy.reasoning_effort.as_deref().and_then(crate::agent_specs::launch_reasoning_effort);
    if registry::model_thinking_declared_for(model, gw).unwrap_or(effort.is_some()) {
        e["supportsReasoning"] = json!(true);
        // 不写可选档位时 xhigh / max 会被降成 high
        e["reasoning"] = json!({ "supportedEfforts": ["low", "medium", "high", "xhigh", "max"] });
    }
    e
}

/// 「模型分工」的两个环境变量。子 Agent 模型单独设就生效，并盖过小模型；后台小模型要主、小两个模型都声明过才用
/// （2.191.6 假网关实测，2026-12-24）。没指定的要写空或撤掉：磁盘上别的连接留下的子 Agent 模型会原样发到这次的网关
pub(crate) const ROLE_ENV_KEYS: [&str; 2] = ["CODEBUDDY_SMALL_FAST_MODEL", "CODEBUDDY_CODE_SUBAGENT_MODEL"];

pub(crate) fn role_env(profile: &Profile) -> [(&'static str, Option<&str>); 2] {
    let roles = &profile.role_models;
    [(ROLE_ENV_KEYS[0], roles.small.as_deref()), (ROLE_ENV_KEYS[1], roles.subagent.as_deref())]
}

/// 从 Mesa 开对话时带的：模型分工 + 模型声明。没指定后台小模型时只声明会思考的，一个都没有就不带，免得改变原来的行为
pub(crate) fn launch_env(profile: &Profile, model: Option<&str>) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> =
        role_env(profile).into_iter().filter_map(|(k, v)| Some((k.to_string(), v?.to_string()))).collect();
    let small = profile.role_models.small.as_deref();
    let mut ids: Vec<&str> = profile.models.iter().map(String::as_str).chain(model).chain(small).filter(|m| !m.trim().is_empty()).collect();
    let mut seen = std::collections::HashSet::new();
    ids.retain(|m| seen.insert(*m));
    let entries: Vec<Value> = ids
        .into_iter()
        .map(|m| model_entry(profile, m, m.to_string()))
        .filter(|e| small.is_some() || e.get("supportsReasoning").is_some())
        .collect();
    if !entries.is_empty() {
        env.push((PRODUCT_CONFIG_ENV.to_string(), json!({ "models": entries }).to_string()));
    }
    env
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile(effort: Option<&str>) -> Profile {
        let mut p = crate::agents::tests::profile("codebuddy", Some("https://relay.example.com/v1"));
        p.models = vec!["my-model".into()];
        p.request_policy.reasoning_effort = effort.map(Into::into);
        p
    }

    #[test]
    fn unknown_model_declares_thinking_only_when_an_effort_is_chosen() {
        assert!(launch_env(&profile(None), Some("my-model")).is_empty(), "没选档：不改变 CLI 原来的行为");
        let env = launch_env(&profile(Some("max")), Some("picked"));
        let [(key, value)] = env.as_slice() else { panic!("只该有模型声明：{env:?}") };
        assert_eq!(key, "ACC_PRODUCT_CONFIG_V3");
        let v: Value = serde_json::from_str(value).unwrap();
        let models = v["models"].as_array().unwrap();
        assert_eq!(models.iter().map(|m| m["id"].as_str().unwrap()).collect::<Vec<_>>(), ["my-model", "picked"]);
        for m in models {
            assert_eq!(m["supportsReasoning"], true);
            assert_eq!(m["reasoning"]["supportedEfforts"][4], "max", "不写档位时 max 会被降成 high");
            assert!(m.get("url").is_none() && m.get("apiKey").is_none(), "地址和密钥不进声明");
        }
    }

    #[test]
    fn small_model_declares_every_model_it_may_pair_with() {
        let mut p = profile(None);
        p.role_models.small = Some("cheap".into());
        p.role_models.subagent = Some("sub".into());
        let env: std::collections::HashMap<_, _> = launch_env(&p, Some("picked")).into_iter().collect();
        assert_eq!(env["CODEBUDDY_SMALL_FAST_MODEL"], "cheap");
        assert_eq!(env["CODEBUDDY_CODE_SUBAGENT_MODEL"], "sub");
        let v: Value = serde_json::from_str(&env["ACC_PRODUCT_CONFIG_V3"]).unwrap();
        let models = v["models"].as_array().unwrap();
        assert_eq!(models.iter().map(|m| m["id"].as_str().unwrap()).collect::<Vec<_>>(), ["my-model", "picked", "cheap"]);
        assert!(models.iter().all(|m| m.get("supportsReasoning").is_none()), "没选档不声明会思考，否则 CLI 自己发 high");
        // 只指定子 Agent 时不用声明
        p.role_models.small = None;
        assert_eq!(launch_env(&p, None), [("CODEBUDDY_CODE_SUBAGENT_MODEL".to_string(), "sub".to_string())]);
    }
}
