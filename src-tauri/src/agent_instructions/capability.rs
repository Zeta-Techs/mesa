//! 主对话真实运行能力探查与通道/工具/项目身份诚实核验（R47 · V47A / V47B）：
//! - **零隐形意图分类模型（`classifier_model_calls == 0`）**：完全基于本地可信状态（CLI 二进制与版本号、连接账号类型、
//!   原生/终端通道、`mesa_helper` 随包程序可达性、`.ccode/project.toml` 项目稳定身份及长期知识新鲜度）确定真实能力；
//! - 按通道和版本区分：
//!   1. 指令落点：`system_append`（系统级追加）/ `first_message`（随首条消息附带）/ `cli_managed`（由 CLI 管理）/ `unverified`（尚未验证）；
//!   2. 内置工具状态：`loaded_mcp`（已挂载零污染临时 MCP）/ `text_fallback`（终端兼容精简说明回落）/
//!      `missing_helper`（缺少内置工具程序，绝不虚报已挂载）/ `unknown_channel`（CLI 未装或版本未达门槛，未加载工具）；
//!   3. 背景新鲜度：`fresh` / `stale_items_excluded`（存在来源变更 `needs_review` 项，不冒充有效事实）/ `off` / `unreadable`；
//! - 供 `main_chat_actions::main_chat_project_context` 与前端发送前预览共用，防止缺少 `mesa_helper` 或低版本 CLI 虚报工具已生效。

use super::{
    cli_managed_rule_files, compose_effective_instruction_in, detect_agent_fast, parse_semver_triplet,
    read_store, AgentInstructionStoreDto, InstructionDeliveryMode, InstructionDeliveryReportDto,
    InstructionPathKind,
};
use crate::main_chat_actions::{classify_main_chat_cli_mcp, MainChatCliMcpMode};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MainChatProjectIdentityDto {
    pub project_id: Option<String>,
    pub canonical_root: String,
    pub project_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MainChatRuntimeCapabilityDto {
    pub agent_id: String,
    pub profile_id: Option<String>,
    pub account_type: String,
    pub cli_installed: bool,
    pub cli_version: Option<String>,
    pub project_identity: Option<MainChatProjectIdentityDto>,
    pub instruction_delivery: InstructionDeliveryReportDto,
    /// loaded_mcp | text_fallback | missing_helper | unknown_channel
    pub builtin_tool_state: String,
    pub builtin_tool_label: String,
    pub builtin_tool_detail: String,
    /// fresh | stale_items_excluded | off | unreadable | no_project
    pub background_freshness: String,
    pub background_detail: String,
    pub stale_memory_count: usize,
    pub not_provided_items: Vec<String>,
    /// 恒为 0：普通问答与发送前能力预览绝不额外调用隐形意图分类模型（V47A）
    pub classifier_model_calls: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectMainChatCapabilityInput {
    #[serde(default)]
    pub project_root: Option<String>,
    pub agent_id: String,
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub native_mode: Option<bool>,
    #[serde(default)]
    pub is_resume_or_fork: bool,
}

/// 判断给定 CLI 版本在当前模式下是否真正满足主对话临时 MCP 挂载门槛（防止未安装或低版本 CLI 虚报已加载 MCP）。
pub fn cli_version_supports_main_chat_mcp(
    agent_id: &str,
    cli_installed: bool,
    cli_version: Option<&str>,
    native_mode: bool,
) -> (MainChatCliMcpMode, bool) {
    if !cli_installed {
        return (MainChatCliMcpMode::ContextPackFallback, false);
    }
    let ver = parse_semver_triplet(cli_version);
    match agent_id.trim() {
        "claude-code" => (MainChatCliMcpMode::ClaudeTempConfig, true),
        "codex" => {
            if ver.is_some_and(|v| v >= (0, 163, 0)) {
                (MainChatCliMcpMode::CodexConfigFlag, true)
            } else {
                (MainChatCliMcpMode::ContextPackFallback, false)
            }
        }
        "opencode" => {
            if ver.is_some_and(|v| v >= (1, 19, 3)) {
                (MainChatCliMcpMode::OpenCodeInlineEnv, true)
            } else {
                (MainChatCliMcpMode::ContextPackFallback, false)
            }
        }
        "kimi" if native_mode && ver.is_some_and(|v| v >= (2, 7, 0)) => {
            (MainChatCliMcpMode::AcpSessionMcp, true)
        }
        "agy" if native_mode && ver.is_some_and(|v| v >= (1, 5, 17)) => {
            (MainChatCliMcpMode::AcpSessionMcp, true)
        }
        "gemini" if native_mode && ver.is_some_and(|v| v >= (0, 71, 0)) => {
            (MainChatCliMcpMode::AcpSessionMcp, true)
        }
        "qwen" if native_mode && ver.is_some_and(|v| v >= (0, 28, 4)) => {
            (MainChatCliMcpMode::AcpSessionMcp, true)
        }
        "codebuddy" if native_mode && ver.is_some_and(|v| v >= (2, 186, 0)) => {
            (MainChatCliMcpMode::AcpSessionMcp, true)
        }
        "grok" if native_mode && ver.is_some_and(|v| v >= (1, 0, 92)) => {
            (MainChatCliMcpMode::AcpSessionMcp, true)
        }
        "cursor" if native_mode && ver.is_some_and(|v| v >= (2026, 11, 0)) => {
            (MainChatCliMcpMode::AcpSessionMcp, true)
        }
        other => {
            let fallback = classify_main_chat_cli_mcp(other, false);
            (fallback, fallback.has_mcp())
        }
    }
}

/// 供 `main_chat_actions::main_chat_project_context` 调用的真实 MCP 就绪判定：
/// 必须同时满足「CLI 已安装且版本满足通道门槛」与「随包 `mesa_helper` 真实存在」，缺一不可（V47B）。
pub(crate) fn real_main_chat_mcp_ready(agent_id: &str, native_mode: bool) -> bool {
    let helper_ok = crate::image_gen::find_bundled_helper("assistant-mcp").is_some();
    if !helper_ok {
        return false;
    }
    let (bin, ver) = detect_agent_fast(agent_id);
    let (_, ready) =
        cli_version_supports_main_chat_mcp(agent_id, bin.is_some(), ver.as_deref(), native_mode);
    ready
}

pub struct CapabilityProbeEnv<'a> {
    pub store: &'a AgentInstructionStoreDto,
    pub agent_id: &'a str,
    pub profile_id: Option<&'a str>,
    pub account_type: &'a str,
    pub direct_api_eligible: bool,
    pub cli_installed: bool,
    pub cli_version: Option<&'a str>,
    pub native_mode: bool,
    pub is_resume_or_fork: bool,
    pub helper_available: bool,
    pub project_root: Option<&'a Path>,
    /// 这家 CLI 会从自己的全局指令文件里读到当前内容（见 `global_sync::covers_live`）
    pub synced_globally: bool,
}

/// 纯数据探查内核（0 网络、0 模型调用；单测可注入缺 `mesa_helper`、未知版本、过期记忆与不同 Agent 连接）。
pub fn inspect_main_chat_capability_from(env: CapabilityProbeEnv<'_>) -> MainChatRuntimeCapabilityDto {
    // 与 pty.rs 保持一致：agy 非官方连接走 PTY 兼容路径（不走 ACP，也不挂临时 MCP）
    let effective_native = env.native_mode && !(env.agent_id == "agy" && env.account_type != "official");
    let path_kind = if !effective_native {
        InstructionPathKind::TerminalCompat
    } else if env.is_resume_or_fork {
        InstructionPathKind::ResumeOrFork
    } else {
        InstructionPathKind::NewChat
    };

    let has_repo_rules = env.project_root.is_some_and(|root| {
        cli_managed_rule_files(env.agent_id)
            .iter()
            .any(|rel| root.join(rel).exists())
    });

    let mut eff = compose_effective_instruction_in(
        env.store,
        env.agent_id,
        env.profile_id,
        path_kind,
        env.account_type,
        env.cli_installed,
        env.cli_version,
        env.direct_api_eligible,
        has_repo_rules,
    );
    if env.synced_globally {
        super::global_sync::settle(&mut eff);
    }

    let (mcp_mode, version_mcp_eligible) = cli_version_supports_main_chat_mcp(
        env.agent_id,
        env.cli_installed,
        env.cli_version,
        effective_native,
    );

    let (builtin_tool_state, builtin_tool_label, builtin_tool_detail) = if !env.cli_installed
        || eff.delivery.mode == InstructionDeliveryMode::Unverified
    {
        (
            "unknown_channel".to_string(),
            "通道未验证（未加载内置工具）".to_string(),
            "当前 CLI 未安装或版本低于已核实门槛，无法确认工具挂载与请求落点，不会虚报工具已生效".to_string(),
        )
    } else if version_mcp_eligible && !env.helper_available {
        (
            "missing_helper".to_string(),
            "缺少内置工具程序（已回落纯文本）".to_string(),
            "未检测到随包 mesa_helper 程序，临时 MCP 未挂载，已诚实回落精简文本说明与手动入口".to_string(),
        )
    } else if version_mcp_eligible && mcp_mode.has_mcp() {
        let how = match mcp_mode {
            MainChatCliMcpMode::ClaudeTempConfig => "临时 0600 --mcp-config",
            MainChatCliMcpMode::CodexConfigFlag => "启动参数 -c mcp_servers.mesa",
            MainChatCliMcpMode::OpenCodeInlineEnv => "进程内 OPENCODE_CONFIG_CONTENT",
            MainChatCliMcpMode::AcpSessionMcp => "ACP 会话级 mcpServers",
            MainChatCliMcpMode::ContextPackFallback => "文本回落",
        };
        (
            "loaded_mcp".to_string(),
            "已加载内置只读与提议工具".to_string(),
            format!("经 {how} 零污染挂载只读进展查询与受控操作卡提议工具（无直接写盘/扣费权限）"),
        )
    } else {
        (
            "text_fallback".to_string(),
            "终端兼容路径（无临时 MCP）".to_string(),
            "当前模式不支持零污染临时 MCP 参数，采用首句精简进展摘要 + 界面手动操作入口".to_string(),
        )
    };

    let mut project_identity: Option<MainChatProjectIdentityDto> = None;
    let mut background_freshness = "no_project".to_string();
    let mut background_detail = "当前为随手聊，不附带任何课题背景或长期知识".to_string();
    let mut stale_memory_count = 0usize;
    let mut not_provided_items = vec![
        "未点名或未引用的全部论文 PDF 全文与整仓源码正文默认不随消息上传".to_string(),
        "其他项目及其他收件人的草稿、历史会话全文与私密记忆已隔离不附带".to_string(),
    ];

    if let Some(raw_root) = env.project_root {
        let resolved_root = crate::project_memory::lifecycle::resolve_memory_project_root(raw_root)
            .ok()
            .or_else(|| {
                raw_root
                    .ancestors()
                    .find(|p| p.join(".ccode/project.toml").exists())
                    .map(Path::to_path_buf)
            })
            .unwrap_or_else(|| raw_root.to_path_buf());
        let clean = crate::paths::strip_verbatim(
            std::fs::canonicalize(&resolved_root).unwrap_or_else(|_| resolved_root.clone()),
        );
        let canonical_str = clean.to_string_lossy().into_owned();
        let fallback_name = clean
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "当前项目".to_string());

        let cfg_read = crate::projects::read_config_at(&clean);
        let project_id = crate::projects::project_id_at(&clean)
            .filter(|s| !s.trim().is_empty());

        project_identity = Some(MainChatProjectIdentityDto {
            project_id,
            canonical_root: canonical_str,
            project_name: fallback_name,
        });

        let inj_mode = cfg_read
            .config
            .session_injection_mode
            .as_deref()
            .unwrap_or("auto");
        if inj_mode == "off" {
            background_freshness = "off".to_string();
            background_detail =
                "项目设置已关闭「新对话附带项目背景」，本次不自动附带规则与长期知识".to_string();
            not_provided_items.push("已按项目设置排除自动项目背景说明与长期知识".to_string());
        } else {
            match crate::project_memory::read_at(&clean) {
                Err(err) => {
                    background_freshness = "unreadable".to_string();
                    background_detail =
                        format!("项目长期知识读取异常（未伪装为零记忆或已生效）：{err}");
                }
                Ok(mem_doc) => {
                    let k = crate::project_memory::knowledge_for_ai(&mem_doc, 6000);
                    stale_memory_count = k.stale;
                    if k.stale > 0 {
                        background_freshness = "stale_items_excluded".to_string();
                        background_detail = format!(
                            "已纳入有效知识 {} 条；另有 {} 条因来源文件变更已移出有效结论（需人工复核，不虚报生效）",
                            k.included, k.stale
                        );
                        not_provided_items.push(format!(
                            "{} 条来源变更的过期记忆未作为有效结论注入",
                            k.stale
                        ));
                    } else if !cfg_read.warnings.is_empty() {
                        background_freshness = "unreadable".to_string();
                        background_detail = format!(
                            "项目档案卡存在警告（未虚报完整生效）：{}",
                            cfg_read.warnings.join("；")
                        );
                    } else {
                        background_freshness = "fresh".to_string();
                        background_detail = format!(
                            "项目规则与有效长期知识（{} 条）处于最新状态",
                            k.included
                        );
                    }
                    if k.omitted > 0 {
                        not_provided_items.push(format!(
                            "超出 6,000 字预算的 {} 条较早长期知识已省略",
                            k.omitted
                        ));
                    }
                }
            }
        }
    }

    if builtin_tool_state != "loaded_mcp" {
        not_provided_items.push(format!("内置实时 MCP 工具未提供（原因：{builtin_tool_label}）"));
    }

    MainChatRuntimeCapabilityDto {
        agent_id: env.agent_id.to_string(),
        profile_id: env.profile_id.map(str::to_string),
        account_type: env.account_type.to_string(),
        cli_installed: env.cli_installed,
        cli_version: env.cli_version.map(str::to_string),
        project_identity,
        instruction_delivery: eff.delivery,
        builtin_tool_state,
        builtin_tool_label,
        builtin_tool_detail,
        background_freshness,
        background_detail,
        stale_memory_count,
        not_provided_items,
        classifier_model_calls: 0,
    }
}

#[tauri::command]
pub async fn inspect_main_chat_runtime_capability(
    input: InspectMainChatCapabilityInput,
) -> Result<MainChatRuntimeCapabilityDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = read_store().unwrap_or_default();
        let agent = input.agent_id.trim().to_string();
        let (bin, ver) = detect_agent_fast(&agent);

        let profiles = crate::profiles::ProfileStore::new()
            .and_then(|s| s.list())
            .unwrap_or_default();
        let matched_profile = input
            .profile_id
            .as_deref()
            .and_then(|pid| profiles.iter().find(|p| p.id == pid));

        let account_type = match matched_profile {
            Some(p) if p.account_type == crate::profiles::AccountType::Official => "official",
            _ => "api",
        };
        let direct_api_eligible = matched_profile.is_some_and(|p| {
            crate::direct_llm::target_from_profile(p, None, None, false)
                .ok()
                .flatten()
                .is_some()
        });
        let helper_available = crate::image_gen::find_bundled_helper("assistant-mcp").is_some();
        let root_buf = input
            .project_root
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(crate::sessions::expand_tilde)
            .map(PathBuf::from)
            .filter(|p| p.exists());

        Ok(inspect_main_chat_capability_from(CapabilityProbeEnv {
            store: &store,
            agent_id: &agent,
            profile_id: input.profile_id.as_deref(),
            account_type,
            direct_api_eligible,
            cli_installed: bin.is_some(),
            cli_version: ver.as_deref(),
            native_mode: input.native_mode.unwrap_or(true),
            is_resume_or_fork: input.is_resume_or_fork,
            helper_available,
            project_root: root_buf.as_deref(),
            synced_globally: super::global_sync::covers_live(
                &store,
                &agent,
                input.profile_id.as_deref(),
            ),
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_instructions::{save_agent_in, save_personal_in};

    #[test]
    fn r47_v47a_v47b_switches_agents_honestly_and_never_falsely_claims_missing_tools_or_stale_memory() {
        let cfg_root =
            std::env::temp_dir().join(format!("mesa-r47-cap-{}", uuid::Uuid::new_v4()));
        let proj_root = cfg_root.join("proj-her");
        std::fs::create_dir_all(proj_root.join(".ccode")).unwrap();
        std::fs::write(
            proj_root.join(".ccode/project.toml"),
            "id = \"proj-uuid-her\"\ntopic = \"HER 催化\"\nwork_mode = \"research\"\n",
        )
        .unwrap();

        save_personal_in(&cfg_root, "回答默认中文").unwrap();
        save_agent_in(&cfg_root, "claude-code", "严谨核对引用", true, false, Some("v1")).unwrap();
        save_agent_in(&cfg_root, "codex", "先列分析步骤", true, false, Some("v1")).unwrap();
        let store = super::super::read_store_in(&cfg_root).unwrap();

        // 1. V47A：Claude API 原生 vs Codex 原生 —— 区分系统级追加与首问附带，项目身份一致，0 隐形分类调用
        let cap_claude = inspect_main_chat_capability_from(CapabilityProbeEnv {
            store: &store,
            agent_id: "claude-code",
            profile_id: Some("p-claude-api"),
            account_type: "api",
            direct_api_eligible: true,
            cli_installed: true,
            cli_version: Some("2.1.330"),
            native_mode: true,
            is_resume_or_fork: false,
            helper_available: true,
            project_root: Some(&proj_root),
            synced_globally: false,
        });
        assert_eq!(cap_claude.instruction_delivery.mode, InstructionDeliveryMode::SystemAppend);
        assert_eq!(cap_claude.builtin_tool_state, "loaded_mcp");
        assert_eq!(cap_claude.classifier_model_calls, 0);
        assert_eq!(
            cap_claude.project_identity.as_ref().and_then(|p| p.project_id.as_deref()),
            Some("proj-uuid-her")
        );

        let cap_codex_resume = inspect_main_chat_capability_from(CapabilityProbeEnv {
            store: &store,
            agent_id: "codex",
            profile_id: Some("p-codex"),
            account_type: "official",
            direct_api_eligible: false,
            cli_installed: true,
            cli_version: Some("0.165.0"),
            native_mode: true,
            is_resume_or_fork: true,
            helper_available: true,
            project_root: Some(&proj_root),
            synced_globally: false,
        });
        assert_eq!(cap_codex_resume.instruction_delivery.mode, InstructionDeliveryMode::FirstMessage);
        assert_eq!(cap_codex_resume.builtin_tool_state, "loaded_mcp");
        assert_eq!(cap_codex_resume.project_identity, cap_claude.project_identity);
        assert_eq!(cap_codex_resume.classifier_model_calls, 0);

        // 2. V47B：缺少 mesa_helper 工具时，诚实标为 missing_helper，绝不虚报 loaded_mcp
        let cap_no_helper = inspect_main_chat_capability_from(CapabilityProbeEnv {
            store: &store,
            agent_id: "claude-code",
            profile_id: Some("p-claude-api"),
            account_type: "api",
            direct_api_eligible: true,
            cli_installed: true,
            cli_version: Some("2.1.330"),
            native_mode: true,
            is_resume_or_fork: false,
            helper_available: false,
            project_root: Some(&proj_root),
            synced_globally: false,
        });
        assert_eq!(cap_no_helper.builtin_tool_state, "missing_helper");
        assert!(cap_no_helper
            .not_provided_items
            .iter()
            .any(|x| x.contains("内置实时 MCP 工具未提供")));

        // 3. V47B：CLI 未安装或版本未知通道时，诚实标为 unknown_channel + unverified
        let cap_unknown = inspect_main_chat_capability_from(CapabilityProbeEnv {
            store: &store,
            agent_id: "kimi",
            profile_id: Some("p-kimi"),
            account_type: "official",
            direct_api_eligible: false,
            cli_installed: false,
            cli_version: None,
            native_mode: true,
            is_resume_or_fork: false,
            helper_available: true,
            project_root: Some(&proj_root),
            synced_globally: false,
        });
        assert_eq!(cap_unknown.instruction_delivery.mode, InstructionDeliveryMode::Unverified);
        assert_eq!(cap_unknown.builtin_tool_state, "unknown_channel");

        // 4. V47B：来源变更导致记忆条目过期时，诚实标为 stale_items_excluded 并列入未提供项
        let tracked = proj_root.join("notes.md");
        std::fs::write(&tracked, "新版笔记内容").unwrap();
        let mem_path = crate::projects::memory_path(&proj_root);
        std::fs::write(
            &mem_path,
            "<!-- mesa-memory:{\"id\":\"m1\",\"createdAt\":\"2026-12-16\",\"sourceVersion\":null,\"goalName\":\"文献筛选\",\"state\":\"active\",\"replaces\":null,\"reason\":\"采纳\",\"files\":[{\"path\":\"notes.md\",\"sha256\":\"0000000000000000000000000000000000000000000000000000000000000000\",\"size\":1}]} -->\n旧版结论\n<!-- /mesa-memory -->\n",
        )
        .unwrap();
        let cap_stale = inspect_main_chat_capability_from(CapabilityProbeEnv {
            store: &store,
            agent_id: "claude-code",
            profile_id: Some("p-claude-api"),
            account_type: "api",
            direct_api_eligible: true,
            cli_installed: true,
            cli_version: Some("2.1.330"),
            native_mode: true,
            is_resume_or_fork: false,
            helper_available: true,
            project_root: Some(&proj_root),
            synced_globally: false,
        });
        assert_eq!(cap_stale.background_freshness, "stale_items_excluded");
        assert_eq!(cap_stale.stale_memory_count, 1);

        let _ = std::fs::remove_dir_all(&cfg_root);
    }
}
