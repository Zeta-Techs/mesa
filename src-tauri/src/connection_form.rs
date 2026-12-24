//! 连接弹层里「<Agent> 怎么用这些模型」一块的规格：每家能分开指定什么、在哪条路上生效、说明怎么写。
//! 经 `agent_capabilities` 下发，前端照着画，不在前端写「如果是某家就……」。
//!
//! 规格与实际注入 / 写盘互锁（`global_config/form_contract_tests.rs`）：每家每一项都拿「设了」和「没设」各算一遍
//! 启动计划与写盘计划，产物变没变必须和这里写的一致——写了没人消费、消费了没写都会红。
//! 前端的几处镜像（自动配置、协议下拉）共读 `tests/fixtures/connection-forms.json`。

use crate::profiles::CLAUDE_PINNABLE_SLOTS;
use serde::Serialize;

/// 一项在哪条路上生效
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Reach {
    /// 在 Mesa 里启动、设为全局后外面直接用，都生效
    Both,
    /// 只在设为全局后生效：CLI 没有本次启动能带的通道
    Global,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleField {
    /// `RoleModels` 里的字段名：small / subagent
    pub key: &'static str,
    pub label: &'static str,
    pub hint: &'static str,
    pub reach: Reach,
}

/// 模型在 CLI 选择器里的显示名可以改
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayNameField {
    pub hint: Option<&'static str>,
    pub reach: Reach,
}

/// 「API 后端」：空 = 照 CLI 默认，其余是能选的值
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiBackendField {
    pub default_label: &'static str,
    pub options: &'static [&'static str],
    pub hint: &'static str,
    pub reach: Reach,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionForm {
    pub roles: &'static [RoleField],
    /// Claude Code 的别名槽（haiku 归 small 管）；非空 = 画映射表
    pub alias_slots: &'static [&'static str],
    pub display_names: Option<DisplayNameField>,
    pub api_backend: Option<ApiBackendField>,
    /// 这家用这条连接时要知道的一句话
    pub note: Option<&'static str>,
}

const NONE: ConnectionForm =
    ConnectionForm { roles: &[], alias_slots: &[], display_names: None, api_backend: None, note: None };

const fn small(hint: &'static str) -> RoleField {
    RoleField { key: "small", label: "后台小模型", hint, reach: Reach::Both }
}

const fn subagent(hint: &'static str) -> RoleField {
    RoleField { key: "subagent", label: "子 Agent 模型", hint, reach: Reach::Both }
}

const fn names(reach: Reach, hint: Option<&'static str>) -> Option<DisplayNameField> {
    Some(DisplayNameField { hint, reach })
}

/// 没列进来的能力都是核过的：Grok `[subagents.models]`、Kimi `[secondary_model]` 能指定子 Agent 模型，但只能写全局配置，
/// 写了以后在 Mesa 里用别的连接启动，子任务也会发到这条连接的网关（matrix §7、§9 实测），所以不给入口
pub fn connection_form(agent: &str) -> ConnectionForm {
    match agent {
        "claude-code" => ConnectionForm {
            roles: const {
                &[
                    small("会话标题、网页摘要这类小任务用它；Claude 里的 haiku 也指向它"),
                    subagent("主对话派出去的子任务（Agent / Task 工具）用它"),
                ]
            },
            alias_slots: &CLAUDE_PINNABLE_SLOTS,
            display_names: names(Reach::Both, None),
            ..NONE
        },
        "codex" => ConnectionForm {
            roles: const { &[subagent("主对话派出去的子任务用它；需要 Codex 0.164 或更新的版本")] },
            note: Some("名单就是 Codex 选择器里的模型。设为全局后，已经开着的 Codex 和桌面客户端要重启才会换。"),
            ..NONE
        },
        "gemini" => ConnectionForm {
            display_names: names(Reach::Global, Some("Gemini 自带型号的名字改不了，只有中转自己的型号能改")),
            note: Some("设为全局时会把 Gemini 的认证方式改成 API Key；选择器里的新模型要重启 Gemini 才出现。"),
            ..NONE
        },
        "qwen" => ConnectionForm {
            roles: const { &[small("会话标题、自动记忆整理和下一句提示用它")] },
            ..NONE
        },
        "opencode" => ConnectionForm {
            roles: const {
                &[
                    small("会话标题这类小任务用它"),
                    subagent("主对话派出去的子任务（General、Explore 两种）用它"),
                ]
            },
            display_names: names(Reach::Both, None),
            ..NONE
        },
        "kimi" => ConnectionForm {
            display_names: names(Reach::Both, None),
            note: Some("能力库里查不到上下文长度的模型，设为全局时按 128K 写；知道真实长度可在网关库「能力声明」里填。"),
            ..NONE
        },
        "codebuddy" => ConnectionForm {
            roles: const {
                &[
                    small("会话标题、网页摘要和代码搜索子任务用它；设为全局后，外部终端里的会话标题仍用主模型"),
                    subagent("主对话派出去的子任务都用它，设了它搜索子任务也不再用后台小模型"),
                ]
            },
            ..NONE
        },
        "grok" => ConnectionForm {
            roles: const { &[small("会话标题、摘要和输入框里的下一句提示用它")] },
            display_names: names(Reach::Global, None),
            api_backend: Some(ApiBackendField {
                default_label: "默认（chat_completions）",
                options: &["responses", "messages"],
                hint: "这家中转用哪种接口和 Grok 对话。一般不用改；中转说明里写了要用 responses 或 messages 才选。中转自己的模型目录写明了接口时以目录为准。",
                reach: Reach::Global,
            }),
            ..NONE
        },
        "cursor" => ConnectionForm {
            note: Some("这条连接只在 Mesa 里启动时带上；在外面直接开 Cursor，用的是它自己的登录。"),
            ..NONE
        },
        "agy" => ConnectionForm {
            note: Some("这条连接只在 Mesa 里启动时带上，不能设为全局。后台小任务固定用 Gemini 的轻量模型，中转没有它时只影响后台摘要。"),
            ..NONE
        },
        _ => NONE,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_specs::all_agent_specs;

    /// 共读夹具：前端测试拿它核对自己的镜像。改了规格就跑 `MESA_UPDATE_FIXTURES=1 cargo test connection_form` 重写
    #[test]
    fn fixture_matches_the_specs_sent_to_the_frontend() {
        let mut all = serde_json::Map::new();
        for s in all_agent_specs() {
            let mut v = serde_json::to_value(connection_form(s.id)).unwrap();
            v["protocols"] = serde_json::json!(s.protocols);
            all.insert(s.id.into(), v);
        }
        let text = serde_json::to_string_pretty(&all).unwrap() + "\n";
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../tests/fixtures/connection-forms.json");
        if std::env::var_os("MESA_UPDATE_FIXTURES").is_some() {
            std::fs::write(path, &text).unwrap();
        }
        let on_disk = std::fs::read_to_string(path).unwrap_or_default().replace("\r\n", "\n");
        assert_eq!(on_disk, text, "规格改了：重写夹具后跑前端 tests/connection-form.test.ts");
    }

    #[test]
    fn every_agent_shows_something_or_is_known_to_have_nothing_to_choose() {
        for s in all_agent_specs() {
            let f = connection_form(s.id);
            let empty = f.roles.is_empty() && f.display_names.is_none() && f.note.is_none();
            assert!(!empty, "{} 没有规格：新接的 Agent 要在 connection_form 里补一条", s.id);
        }
    }
}
