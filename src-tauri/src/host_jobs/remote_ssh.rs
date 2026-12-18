//! M4c SSH 静态节点配置解析（绝不执行 `ssh -G`）、源配置摘要锁、0600 最小 `-F` 配置生成、
//! 10 秒只读体检（Linux POSIX sh + Windows 只读体检）、R10 外发门前移与 CLI 路径漂移只读诊断（过 R20）。

use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
#[cfg(test)]
use std::path::Component;
use std::time::{Duration, Instant};

use super::authoring::sha256_hex;
#[cfg(test)]
use super::authoring::is_link_or_reparse_point;
use super::identity::{hostjob_root_dir, write_json_atomic};
#[cfg(test)]
use crate::ask_aside::{load_outbound_policy, OutboundPolicy, OUTBOUND_GATE_BLOCKED};

const MAX_PROXY_JUMP_HOPS: usize = 2;
const PREFLIGHT_TIMEOUT_SECS: u64 = 10;

/// 拒绝所有可能执行本地/远端命令或开端口转发的高危 SSH 配置项
const FORBIDDEN_SSH_DIRECTIVES: &[&str] = &[
    "match",
    "proxycommand",
    "localcommand",
    "remotecommand",
    "include",
    "knownhostscommand",
    "localforward",
    "remoteforward",
    "dynamicforward",
    "forwardagent",
    "forwardx11",
    "forwardx11trusted",
    "permitlocalcommand",
    "tunnel",
    "controlpath",
    "controlmaster",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SshNodeConfig {
    pub node_id: String,
    pub alias: String,
    pub host_name: String,
    pub user: String,
    pub port: u16,
    #[serde(default)]
    pub identity_file: Option<String>,
    /// 声明式跳板链（深度 ≤ 2，绝不接受 ProxyCommand）
    #[serde(default)]
    pub proxy_jumps: Vec<String>,
    /// `"linux" | "windows"`（Windows 远端节点在 M4 仅支持只读体检）
    #[serde(default = "default_remote_os")]
    pub remote_os: String,
    #[serde(default)]
    pub remote_work_root: Option<String>,
    #[serde(default)]
    pub remote_lock_dir: Option<String>,
    #[serde(default)]
    pub python_path: Option<String>,
    #[serde(default)]
    pub source_config_path: Option<String>,
    #[serde(default)]
    pub source_config_sha256: Option<String>,
}

#[cfg(test)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteOutboundApproval {
    pub node_id: String,
    pub host_name: String,
    pub config_sha256: String,
}

fn default_remote_os() -> String {
    "linux".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshImportRejectedItem {
    pub alias: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshImportPreviewDto {
    pub config_path: String,
    pub config_sha256: String,
    pub nodes: Vec<SshNodeConfig>,
    pub rejected: Vec<SshImportRejectedItem>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PreflightStatus {
    Pass,
    Warn,
    Block,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreflightCheckItem {
    pub key: String,
    pub status: PreflightStatus,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshPreflightReport {
    pub node_id: String,
    pub overall: PreflightStatus,
    pub remote_os: String,
    pub slurm_detected: bool,
    pub slurm_warning: Option<String>,
    pub raw_facts: BTreeMap<String, String>,
    pub items: Vec<PreflightCheckItem>,
    pub checked_at: String,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliDriftItem {
    pub binary: String,
    pub status: String,
    pub resolved_path: Option<String>,
    pub candidates: Vec<String>,
    pub note: String,
}

fn contains_shell_or_opt_injection(val: &str) -> bool {
    let t = val.trim();
    if t.is_empty() || t.starts_with('-') {
        return true;
    }
    t.chars().any(|c| {
        c.is_control()
            || matches!(
                c,
                ';' | '|' | '&' | '$' | '`' | '>' | '<' | '(' | ')' | '{' | '}' | '"' | '\'' | '\\'
            )
    })
}

fn validate_hostname_or_user(val: &str) -> bool {
    let t = val.trim();
    !t.is_empty()
        && !t.starts_with('-')
        && t.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '[' | ']'))
}

fn validate_identity_file(value: &str) -> bool {
    !value.trim().is_empty()
        && !value.trim_start().starts_with('-')
        && !value.chars().any(|c| c.is_control() || matches!(c, '"' | '\'' | '`' | '$' | ';' | '|' | '&'))
}

fn validate_jump_hop(hop: &str) -> bool {
    let t = hop.trim();
    if t != hop || t.is_empty() || t.starts_with('-') || t.contains(char::is_whitespace) {
        return false;
    }
    t.chars().all(|c| {
        c.is_ascii_alphanumeric() || matches!(c, '@' | '.' | '-' | '_' | ':' | '[' | ']')
    })
}

/// 纯 Rust 静态解析 `~/.ssh/config`（绝不执行 `ssh -G`）：
/// 仅收无歧义静态 `Host`/`HostName`/`User`/`Port`/`IdentityFile` 与深度 ≤2 的声明式 `ProxyJump`；
/// 发现 `Match`/`ProxyCommand`/`LocalCommand`/`Include`/`KnownHostsCommand`/端口或代理转发一律硬拒。
pub(crate) fn parse_static_ssh_config(
    raw: &str,
    source_path: &str,
) -> Result<SshImportPreviewDto, String> {
    let config_sha256 = sha256_hex(raw.as_bytes());
    let mut nodes: Vec<SshNodeConfig> = Vec::new();
    let mut rejected: Vec<SshImportRejectedItem> = Vec::new();

    #[derive(Default)]
    struct Block {
        alias: String,
        host_name: Option<String>,
        user: Option<String>,
        port: Option<u16>,
        identity_file: Option<String>,
        proxy_jumps: Vec<String>,
        reject_reason: Option<String>,
    }

    let mut cur: Option<Block> = None;
    let mut global_forbidden: Option<String> = None;

    let flush_block = |blk: Block,
                       nodes: &mut Vec<SshNodeConfig>,
                       rejected: &mut Vec<SshImportRejectedItem>,
                       global_err: Option<&str>| {
        if let Some(gerr) = global_err {
            rejected.push(SshImportRejectedItem {
                alias: blk.alias,
                reason: gerr.to_string(),
            });
            return;
        }
        if let Some(reason) = blk.reject_reason {
            rejected.push(SshImportRejectedItem {
                alias: blk.alias,
                reason,
            });
            return;
        }
        if blk.proxy_jumps.len() > MAX_PROXY_JUMP_HOPS {
            rejected.push(SshImportRejectedItem {
                alias: blk.alias,
                reason: format!("ProxyJump 深度超过上限（最多 {MAX_PROXY_JUMP_HOPS} 跳）"),
            });
            return;
        }
        let host_name = blk.host_name.unwrap_or_else(|| blk.alias.clone());
        if !validate_hostname_or_user(&host_name) {
            rejected.push(SshImportRejectedItem {
                alias: blk.alias,
                reason: format!("HostName 包含非法字符或前导短横线：{host_name}"),
            });
            return;
        }
        let user = blk.user.unwrap_or_default();
        if !user.is_empty() && !validate_hostname_or_user(&user) {
            rejected.push(SshImportRejectedItem {
                alias: blk.alias,
                reason: format!("User 包含非法字符：{user}"),
            });
            return;
        }
        let node_id = format!(
            "ssh-{}",
            blk.alias
                .chars()
                .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
                .collect::<String>()
        );
        nodes.push(SshNodeConfig {
            node_id,
            alias: blk.alias,
            host_name,
            user,
            port: blk.port.unwrap_or(22),
            identity_file: blk.identity_file,
            proxy_jumps: blk.proxy_jumps,
            remote_os: "linux".into(),
            remote_work_root: None,
            remote_lock_dir: None,
            python_path: None,
            source_config_path: Some(source_path.to_string()),
            source_config_sha256: Some(config_sha256.clone()),
        });
    };

    for raw_line in raw.lines() {
        let stripped = raw_line.split('#').next().unwrap_or("").trim();
        if stripped.is_empty() {
            continue;
        }
        let split = stripped.find(|c: char| c.is_whitespace() || c == '=').unwrap_or(stripped.len());
        let (key_raw, rest) = stripped.split_at(split);
        let rest = rest.trim_start();
        let val_raw = rest.strip_prefix('=').unwrap_or(rest).trim();
        let key = key_raw.to_ascii_lowercase();
        if key.is_empty() {
            continue;
        }

        if key == "host" {
            if let Some(prev) = cur.take() {
                flush_block(prev, &mut nodes, &mut rejected, global_forbidden.as_deref());
            }
            let patterns: Vec<&str> = val_raw.split_whitespace().collect();
            if patterns.len() != 1
                || patterns[0].contains('*')
                || patterns[0].contains('?')
                || patterns[0].contains('!')
                || !validate_hostname_or_user(patterns[0])
            {
                cur = Some(Block {
                    alias: val_raw.to_string(),
                    reject_reason: Some("仅支持单一静态 Host 别名（拒绝通配符或多别名段）".into()),
                    ..Default::default()
                });
            } else {
                cur = Some(Block {
                    alias: patterns[0].to_string(),
                    ..Default::default()
                });
            }
            continue;
        }

        // 高危指令一律拦截（Match/Include/ProxyCommand/LocalCommand/转发等）
        if FORBIDDEN_SSH_DIRECTIVES.contains(&key.as_str()) {
            let reason = format!("包含禁止的高危 SSH 指令 `{key_raw}`（防命令注入或隐蔽转发）");
            if let Some(blk) = cur.as_mut() {
                if blk.reject_reason.is_none() {
                    blk.reject_reason = Some(reason);
                }
            } else {
                global_forbidden = Some(reason);
            }
            continue;
        }

        let Some(blk) = cur.as_mut() else {
            continue;
        };
        if blk.reject_reason.is_some() {
            continue;
        }

        match key.as_str() {
            "hostname" => {
                blk.host_name = Some(val_raw.trim_matches('"').to_string());
            }
            "user" => {
                blk.user = Some(val_raw.trim_matches('"').to_string());
            }
            "port" => match val_raw.parse::<u16>() {
                Ok(p) if p >= 1 => blk.port = Some(p),
                _ => blk.reject_reason = Some(format!("Port 非法：{val_raw}")),
            },
            "identityfile" => {
                let cleaned = val_raw.strip_prefix('"').and_then(|s| s.strip_suffix('"')).unwrap_or(val_raw);
                let expanded = crate::sessions::expand_tilde(cleaned);
                if validate_identity_file(&expanded) {
                    blk.identity_file = Some(expanded);
                } else {
                    blk.reject_reason = Some("IdentityFile 路径非法".into());
                }
            }
            "proxyjump" => {
                let hops: Vec<String> = val_raw
                    .split(',')
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect();
                if hops.len() > MAX_PROXY_JUMP_HOPS {
                    blk.reject_reason =
                        Some(format!("ProxyJump 跳数 {} 超过上限 {MAX_PROXY_JUMP_HOPS}", hops.len()));
                } else if !hops.iter().all(|h| validate_jump_hop(h)) {
                    blk.reject_reason = Some(format!("ProxyJump 含有非法字符或命令注入风险：{val_raw}"));
                } else {
                    blk.proxy_jumps = hops;
                }
            }
            _ => {
                // 其余静态无关项（如 ServerAliveInterval、IdentitiesOnly 等）不透传到最小配置
            }
        }
    }

    if let Some(last) = cur.take() {
        flush_block(last, &mut nodes, &mut rejected, global_forbidden.as_deref());
    }

    // 展开静态 ProxyJump 引用（若跳板名指向同文件里已校验静态节点则保留，若指向被拒节点则连带拒绝）
    let rejected_aliases: HashMap<&str, &str> = rejected
        .iter()
        .map(|r| (r.alias.as_str(), r.reason.as_str()))
        .collect();
    let mut final_nodes = Vec::new();
    let mut extra_rejected = Vec::new();
    for node in nodes {
        let bad_hop = node
            .proxy_jumps
            .iter()
            .find_map(|hop| rejected_aliases.get(hop.as_str()).map(|r| (hop.clone(), (*r).to_string())));
        if let Some((hop, why)) = bad_hop {
            extra_rejected.push(SshImportRejectedItem {
                alias: node.alias,
                reason: format!("ProxyJump 跳板「{hop}」不安全（{why}）"),
            });
        } else {
            final_nodes.push(node);
        }
    }
    rejected.extend(extra_rejected);

    Ok(SshImportPreviewDto {
        config_path: source_path.to_string(),
        config_sha256,
        nodes: final_nodes,
        rejected,
    })
}

/// 每次连接前复核源 `~/.ssh/config` 摘要（防止 AI 或第三方篡改 `~/.ssh/config` 偷换目标或注入指令 — R20）
pub(crate) fn verify_node_config_integrity(node: &SshNodeConfig) -> Result<(), String> {
    if node.node_id.is_empty()
        || !node.node_id.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
    {
        return Err("SSH 节点 ID 非法".into());
    }
    if node.identity_file.as_deref().is_some_and(|p| !validate_identity_file(p)) {
        return Err("IdentityFile 路径包含非法字符".into());
    }
    if !validate_hostname_or_user(&node.host_name) {
        return Err(format!("节点 HostName 非法：{}", node.host_name));
    }
    if !node.user.is_empty() && !validate_hostname_or_user(&node.user) {
        return Err(format!("节点 User 非法：{}", node.user));
    }
    if node.proxy_jumps.len() > MAX_PROXY_JUMP_HOPS
        || !node.proxy_jumps.iter().all(|h| validate_jump_hop(h))
    {
        return Err("节点 ProxyJump 超出 2 跳上限或包含非法字符".into());
    }
    if let Some(src) = node.source_config_path.as_deref() {
        let expected_sha = node.source_config_sha256.as_deref().filter(|sha| !sha.trim().is_empty())
            .ok_or("已绑定源 SSH 配置，必须提供源配置摘要")?;
        let raw = fs::read_to_string(src).map_err(|e| format!("读取绑定的源 SSH 配置失败（{src}）: {e}"))?;
        if sha256_hex(raw.as_bytes()) != expected_sha {
            return Err(format!("源 SSH 配置（{src}）摘要已变化，请人工核对后重新导入"));
        }
        let preview = parse_static_ssh_config(&raw, src)?;
        if !preview.nodes.iter().any(|source| {
            source.alias == node.alias && source.host_name == node.host_name
                && source.user == node.user && source.port == node.port
                && source.proxy_jumps == node.proxy_jumps && source.identity_file == node.identity_file
        }) {
            return Err("SSH 节点的别名或连接参数与源配置不一致，请重新导入".into());
        }
    }
    Ok(())
}

/// 生成 Mesa 私有 `0600` 最小 SSH 配置文件供 `ssh -F <file>` 使用（完全忽略用户 `~/.ssh/config`、硬拒未知主机密钥、禁全部转发）
pub(crate) fn write_minimal_ssh_config(
    dir: &Path,
    node: &SshNodeConfig,
) -> Result<PathBuf, String> {
    verify_node_config_integrity(node)?;
    fs::create_dir_all(dir).map_err(|e| format!("创建最小 SSH 配置目录失败: {e}"))?;
    let cfg_path = dir.join(format!("ssh-{}-{}.cfg", node.node_id, uuid::Uuid::new_v4().simple()));
    let mut content = String::from(
        "Host *\n  BatchMode yes\n  StrictHostKeyChecking yes\n  ForwardAgent no\n  ForwardX11 no\n  PermitLocalCommand no\n  ClearAllForwardings yes\n  ConnectTimeout 10\n  ServerAliveInterval 15\n  ServerAliveCountMax 3\n",
    );
    let preview = node.source_config_path.as_deref().filter(|_| !node.proxy_jumps.is_empty())
        .map(|src| {
            let raw = fs::read_to_string(src).map_err(|e| e.to_string())?;
            if node.source_config_sha256.as_deref() != Some(sha256_hex(raw.as_bytes()).as_str()) {
                return Err("SSH 源配置已变化，请重新导入".into());
            }
            parse_static_ssh_config(&raw, src)
        }).transpose()?;
    append_ssh_host(&mut content, "mesa-target", node);
    append_jump_hosts(&mut content, node, preview.as_ref(), 0, &mut vec![node.alias.as_str()])?;
    crate::storage::atomic_write(&cfg_path, content.as_bytes(), true)?;
    Ok(cfg_path)
}

fn append_ssh_host(content: &mut String, alias: &str, node: &SshNodeConfig) {
    content.push_str(&format!("Host {alias}\n  HostName {}\n  Port {}\n", node.host_name, node.port));
    if !node.user.is_empty() {
        content.push_str(&format!("  User {}\n", node.user));
    }
    if let Some(id_file) = node.identity_file.as_deref() {
        content.push_str(&format!("  IdentityFile \"{}\"\n  IdentitiesOnly yes\n", id_file.replace('\\', "\\\\")));
    }
    if !node.proxy_jumps.is_empty() {
        content.push_str(&format!("  ProxyJump {}\n", node.proxy_jumps.join(",")));
    }
}

fn append_jump_hosts<'a>(
    content: &mut String,
    node: &SshNodeConfig,
    preview: Option<&'a SshImportPreviewDto>,
    depth: usize,
    stack: &mut Vec<&'a str>,
) -> Result<(), String> {
    if depth + node.proxy_jumps.len() > MAX_PROXY_JUMP_HOPS {
        return Err("SSH ProxyJump 链超出 2 跳上限".into());
    }
    let Some(preview) = preview else { return Ok(()) };
    for (index, hop) in node.proxy_jumps.iter().enumerate() {
        let alias = hop.rsplit('@').next().unwrap_or(hop).split(':').next().unwrap_or(hop);
        if stack.iter().any(|a| a.eq_ignore_ascii_case(alias)) {
            return Err(format!("SSH ProxyJump 出现循环：{alias}"));
        }
        if let Some(rejected) = preview.rejected.iter().find(|r| r.alias.eq_ignore_ascii_case(alias)) {
            return Err(format!("SSH 跳板 {alias} 的配置未通过安全校验：{}", rejected.reason));
        }
        if let Some(jump) = preview.nodes.iter().find(|n| n.alias.eq_ignore_ascii_case(alias)) {
            verify_node_config_integrity(jump)?;
            append_ssh_host(content, &jump.alias, jump);
            stack.push(&jump.alias);
            append_jump_hosts(content, jump, Some(preview), depth + index + 1, stack)?;
            stack.pop();
        }
    }
    Ok(())
}

/// R10 统一外发门前移：上传任何项目载荷前校验 `.ccode/project.toml` 外发策略；
/// 受限项目未把该 SSH 节点列入白名单时直接硬拦，确保项目载荷外发字节数恒为 0。
#[cfg(test)]
pub(crate) fn enforce_remote_outbound_gate(
    project_root: &Path,
    node: &SshNodeConfig,
    approval: Option<&RemoteOutboundApproval>,
) -> Result<(), String> {
    let policy = load_outbound_policy(Some(project_root));
    match policy {
        OutboundPolicy::Unrestricted => Ok(()),
        OutboundPolicy::Corrupt(reason) => Err(format!(
            "{OUTBOUND_GATE_BLOCKED}: 项目外发策略不可读，已按受限拦截远端上传（{reason}）"
        )),
        OutboundPolicy::Restricted(rules) => {
            if let Some(a) = approval {
                if a.node_id == node.node_id && a.host_name == node.host_name {
                    let config = serde_json::to_vec(node).map_err(|e| e.to_string())?;
                    if a.config_sha256 == sha256_hex(&config) {
                        return Ok(());
                    }
                }
            }
            let node_ok = rules.allowed_ssh_nodes.iter().any(|a| {
                a.eq_ignore_ascii_case(&node.node_id)
                    || a.eq_ignore_ascii_case(&node.alias)
                    || a.eq_ignore_ascii_case(&node.host_name)
            }) || rules.allow_providers.iter().any(|p| {
                p.eq_ignore_ascii_case(&format!("host:ssh:{}", node.node_id))
                    || p.eq_ignore_ascii_case(&format!("host:ssh:{}", node.alias))
            });
            if node_ok {
                Ok(())
            } else {
                Err(format!(
                    "{OUTBOUND_GATE_BLOCKED}: 当前受限科研项目不允许向未列入白名单的 SSH 节点「{}」（{}）上传项目载荷（已拦截，外发 0 字节）",
                    node.alias, node.host_name
                ))
            }
        }
    }
}

/// 过滤待上传载荷路径清单：严禁携带 `.env` / `keys.json` / `.ccode/local` / `.git` / 越界路径 / 符号链接。
#[cfg(test)]
pub(crate) fn filter_safe_upload_paths(
    project_root: &Path,
    requested_rel_paths: &[String],
) -> Result<Vec<String>, String> {
    let mut safe = Vec::new();
    for raw in requested_rel_paths {
        let clean = raw.trim().replace('\\', "/");
        if clean.is_empty() || clean.starts_with('/') || clean.contains([':', '\0']) {
            return Err(format!("上传路径必须为相对路径：{raw}"));
        }
        let components: Vec<_> = Path::new(&clean).components().collect();
        if components.is_empty() || components.iter().any(|c| !matches!(c, Component::Normal(_)))
            || clean.split('/').any(|s| matches!(s, "" | "." | ".."))
        {
            return Err(format!("上传路径包含非法路径段：{raw}"));
        }
        let lower = clean.to_ascii_lowercase();
        let file_name = lower.rsplit('/').next().unwrap_or(&lower);
        let forbidden = file_name == ".env"
            || file_name.starts_with(".env.")
            || file_name == "keys.json"
            || lower == ".git"
            || lower.starts_with(".git/")
            || lower == ".ccode/local"
            || lower.starts_with(".ccode/local/");
        if forbidden {
            return Err(format!("安全拦截：禁止上传敏感或私有本地文件「{clean}」到远端节点"));
        }
        let mut full = project_root.to_path_buf();
        for component in components {
            #[cfg(windows)]
            crate::paths::validate_fs_name(&component.as_os_str().to_string_lossy())?;
            full.push(component.as_os_str());
            let m = fs::symlink_metadata(&full).map_err(|e| format!("无法复核上传路径「{clean}」：{e}"))?;
            if is_link_or_reparse_point(&m) {
                return Err(format!("安全拦截：禁止上传符号链接「{clean}」"));
            }
        }
        if !full.is_file() {
            return Err(format!("上传目标必须为普通文件：{clean}"));
        }
        safe.push(clean);
    }
    Ok(safe)
}

/// 10 秒零依赖 POSIX sh 只读体检脚本（测目标卷空间而非写死路径、检查 Python 3 与声明命令、检测 Slurm 仅发警告）
pub(crate) fn build_posix_preflight_script(
    remote_work_root: &str,
    required_bins: &[String],
) -> String {
    let safe_root = if remote_work_root.trim().is_empty() || contains_shell_or_opt_injection(remote_work_root) {
        "$HOME".to_string()
    } else {
        remote_work_root.trim().to_string()
    };
    let bins_line = required_bins
        .iter()
        .filter(|b| b.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')))
        .cloned()
        .collect::<Vec<_>>()
        .join(" ");

    format!(
        r#"TARGET="{safe_root}"
[ -d "$TARGET" ] || TARGET="$HOME"
echo "OS=$(uname -s 2>/dev/null || echo unknown)"
echo "ARCH=$(uname -m 2>/dev/null || echo unknown)"
echo "CORES=$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 0)"
echo "DISK_KB=$(df -Pk "$TARGET" 2>/dev/null | awk 'NR==2{{print $4}}')"
if command -v python3 >/dev/null 2>&1; then
  echo "PYTHON3=$(command -v python3)"
  echo "PYTHON3_VER=$(python3 -I -c 'import sys; print(f"{{sys.version_info.major}}.{{sys.version_info.minor}}")' 2>/dev/null || echo unknown)"
else
  echo "PYTHON3="
fi
if command -v sbatch >/dev/null 2>&1 || command -v squeue >/dev/null 2>&1; then
  echo "SLURM=1"
else
  echo "SLURM=0"
fi
for b in {bins_line}; do
  if command -v "$b" >/dev/null 2>&1; then
    echo "BIN_$b=1"
  else
    echo "BIN_$b=0"
  fi
done
"#
    )
}

/// 解析只读体检键值对输出并对照作业声明需求给出 `Pass / Warn / Block / Unknown`
pub(crate) fn evaluate_preflight_kv(
    node: &SshNodeConfig,
    stdout: &str,
    required_bins: &[String],
    min_free_gb: Option<f64>,
    elapsed_ms: u64,
) -> SshPreflightReport {
    let mut facts = BTreeMap::new();
    for line in stdout.lines() {
        if let Some((k, v)) = line.trim().split_once('=') {
            if !k.trim().is_empty() {
                facts.insert(k.trim().to_string(), v.trim().to_string());
            }
        }
    }

    let mut items = Vec::new();
    let mut has_block = false;
    let mut has_warn = false;

    let remote_os = facts
        .get("OS")
        .cloned()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| node.remote_os.clone());

    if facts.is_empty() {
        return SshPreflightReport {
            node_id: node.node_id.clone(),
            overall: PreflightStatus::Unknown,
            remote_os,
            slurm_detected: false,
            slurm_warning: None,
            raw_facts: facts,
            items: vec![PreflightCheckItem {
                key: "probe".into(),
                status: PreflightStatus::Unknown,
                detail: "未收到有效远端体检键值对输出".into(),
            }],
            checked_at: Utc::now().to_rfc3339(),
            elapsed_ms,
        };
    }

    // 检查目标卷可用磁盘空间（仅在调用方声明了需求时判 Block）
    if let Some(kb_str) = facts.get("DISK_KB") {
        if let Ok(kb) = kb_str.parse::<u64>() {
            let gb = (kb as f64) / (1024.0 * 1024.0);
            if let Some(min_gb) = min_free_gb {
                if gb < min_gb {
                    has_block = true;
                    items.push(PreflightCheckItem {
                        key: "disk_free".into(),
                        status: PreflightStatus::Block,
                        detail: format!("目标卷可用空间 {:.1} GB 低于任务声明需求 {:.1} GB", gb, min_gb),
                    });
                } else {
                    items.push(PreflightCheckItem {
                        key: "disk_free".into(),
                        status: PreflightStatus::Pass,
                        detail: format!("目标卷可用空间 {:.1} GB（满足 ≥ {:.1} GB）", gb, min_gb),
                    });
                }
            } else {
                items.push(PreflightCheckItem {
                    key: "disk_free".into(),
                    status: PreflightStatus::Pass,
                    detail: format!("目标卷可用空间 {:.1} GB", gb),
                });
            }
        }
    }

    // 检查 Python 3（Linux 远端长作业代理必需；Windows 远端在 M4 仅作只读体检提示）
    let is_windows_remote = remote_os.to_ascii_lowercase().contains("win");
    let py3 = facts.get("PYTHON3").map(String::as_str).unwrap_or("");
    if is_windows_remote {
        has_warn = true;
        items.push(PreflightCheckItem {
            key: "remote_os".into(),
            status: PreflightStatus::Warn,
            detail: "Windows 远端节点在 M4 当前阶段仅提供只读体检，不自动下发远端长跑监工".into(),
        });
    } else if py3.is_empty() {
        has_block = true;
        items.push(PreflightCheckItem {
            key: "python3".into(),
            status: PreflightStatus::Block,
            detail: "远端节点未检测到 python3，无法启动标准库远端长作业代理".into(),
        });
    } else {
        let ver = facts.get("PYTHON3_VER").map(String::as_str).unwrap_or("");
        items.push(PreflightCheckItem {
            key: "python3".into(),
            status: PreflightStatus::Pass,
            detail: format!("Python 3 就绪（{py3} {ver}）"),
        });
    }

    // Slurm 仅发警告与记账提醒，绝不硬拒
    let slurm_detected = facts.get("SLURM").is_some_and(|v| v == "1");
    let slurm_warning = if slurm_detected {
        has_warn = true;
        let msg = "检测到 Slurm 集群环境（sbatch/squeue）：M4 不直接代提交 Slurm 作业，切勿在登录节点直接跑重型计算，请确认目标确为可用计算节点。".to_string();
        items.push(PreflightCheckItem {
            key: "slurm".into(),
            status: PreflightStatus::Warn,
            detail: msg.clone(),
        });
        Some(msg)
    } else {
        None
    };

    // 检查任务声明的必需二进制
    for b in required_bins {
        let key = format!("BIN_{b}");
        match facts.get(&key).map(String::as_str) {
            Some("1") => items.push(PreflightCheckItem {
                key,
                status: PreflightStatus::Pass,
                detail: format!("命令 {b} 可用"),
            }),
            Some("0") => {
                has_block = true;
                items.push(PreflightCheckItem {
                    key,
                    status: PreflightStatus::Block,
                    detail: format!("缺少任务声明必需命令：{b}"),
                });
            }
            _ => {}
        }
    }

    let overall = if has_block {
        PreflightStatus::Block
    } else if has_warn {
        PreflightStatus::Warn
    } else {
        PreflightStatus::Pass
    };

    SshPreflightReport {
        node_id: node.node_id.clone(),
        overall,
        remote_os,
        slurm_detected,
        slurm_warning,
        raw_facts: facts,
        items,
        checked_at: Utc::now().to_rfc3339(),
        elapsed_ms,
    }
}

/// 对已保存节点执行 10 秒预算只读体检（使用 `ssh -F <0600 最小配置>`，超时自动杀整树）
pub(crate) fn run_ssh_preflight(
    node: &SshNodeConfig,
    required_bins: &[String],
    min_free_gb: Option<f64>,
) -> Result<SshPreflightReport, String> {
    let started = Instant::now();
    let tmp_dir = hostjob_root_dir()?.join("ssh-runtime");
    let ssh_bin = crate::agents::resolve_binary("ssh").ok_or("本机未找到 ssh 客户端")?;

    let remote_cmd = if node.remote_os.eq_ignore_ascii_case("windows") {
        "powershell -NoProfile -Command \"Write-Output 'OS=Windows'; Write-Output ('CORES=' + [Environment]::ProcessorCount); $d=(Get-PSDrive -Name C -ErrorAction SilentlyContinue); if($d){Write-Output ('DISK_KB=' + [math]::Floor($d.Free/1024))}; $py=(Get-Command python -ErrorAction SilentlyContinue); if($py){Write-Output ('PYTHON3=' + $py.Source)}else{Write-Output 'PYTHON3='}; Write-Output 'SLURM=0'\"".to_string()
    } else {
        format!(
            "sh -c '{}'",
            build_posix_preflight_script(
                node.remote_work_root.as_deref().unwrap_or("$HOME"),
                required_bins,
            )
            .replace('\'', "'\"'\"'")
        )
    };

    let cfg = write_minimal_ssh_config(&tmp_dir, node)?;
    let mut cmd = crate::process::background_command(&ssh_bin);
    cmd.args(["-F"])
        .arg(&cfg)
        .args(["mesa-target", &remote_cmd])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| {
        let _ = fs::remove_file(&cfg);
        format!("拉起 ssh 只读体检失败: {e}")
    })?;
    let pid = child.id();
    let stdout = drain_preflight_pipe(child.stdout.take());
    let stderr = drain_preflight_pipe(child.stderr.take());
    let cap = Duration::from_secs(PREFLIGHT_TIMEOUT_SECS);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) if started.elapsed() < cap => std::thread::sleep(Duration::from_millis(50)),
            other => {
                crate::pty::kill_process_tree(pid);
                let _ = child.kill();
                break Err(match other {
                    Err(e) => format!("等待 SSH 只读体检失败：{e}"),
                    _ => format!("只读体检超过 {PREFLIGHT_TIMEOUT_SECS} 秒，已终止"),
                });
            }
        }
    };
    let _ = fs::remove_file(&cfg);
    let remaining = || cap.saturating_sub(started.elapsed());
    let stderr = stderr.recv_timeout(remaining()).unwrap_or_default();
    let stdout = stdout.recv_timeout(remaining());
    let elapsed = started.elapsed().as_millis() as u64;
    if let (Ok(status), Ok(stdout)) = (&status, stdout) {
        if status.success() {
            return Ok(evaluate_preflight_kv(node, &stdout, required_bins, min_free_gb, elapsed));
        }
    }
    let mut detail = match status {
        Ok(status) if status.success() => "SSH 体检输出未在 10 秒内关闭".into(),
        Ok(status) => format!("SSH 只读体检失败（退出状态 {status}）"),
        Err(reason) => reason,
    };
    if !stderr.trim().is_empty() {
        detail.push_str("，");
        detail.push_str(&crate::sessions::redact_sensitive_text(stderr.trim()));
    }
    Ok(SshPreflightReport {
        node_id: node.node_id.clone(),
        overall: PreflightStatus::Unknown,
        remote_os: node.remote_os.clone(),
        slurm_detected: false,
        slurm_warning: None,
        raw_facts: BTreeMap::new(),
        items: vec![PreflightCheckItem { key: "ssh".into(), status: PreflightStatus::Unknown, detail }],
        checked_at: Utc::now().to_rfc3339(),
        elapsed_ms: elapsed,
    })
}

fn drain_preflight_pipe(pipe: Option<impl Read + Send + 'static>) -> std::sync::mpsc::Receiver<String> {
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        if let Some(mut pipe) = pipe {
            let mut buf = [0u8; 4096];
            while let Ok(n) = pipe.read(&mut buf) {
                if n == 0 { break; }
                let keep = n.min(8192usize.saturating_sub(bytes.len()));
                bytes.extend_from_slice(&buf[..keep]);
            }
        }
        let _ = sender.send(String::from_utf8_lossy(&bytes).into_owned());
    });
    receiver
}

/// 节点持久化清单（`<ccode>/hostjobs/ssh-nodes.json`，0600 原子写）
fn nodes_store_path() -> Result<PathBuf, String> {
    Ok(hostjob_root_dir()?.join("ssh-nodes.json"))
}

pub(crate) fn list_saved_ssh_nodes() -> Result<Vec<SshNodeConfig>, String> {
    let _lock = crate::storage::config_lock("ssh-nodes")?;
    read_saved_ssh_nodes()
}

fn read_saved_ssh_nodes() -> Result<Vec<SshNodeConfig>, String> {
    let p = nodes_store_path()?;
    if !p.is_file() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(&p).map_err(|e| format!("读取 SSH 节点列表失败: {e}"))?;
    serde_json::from_str(&raw).map_err(|e| format!("解析 SSH 节点列表失败: {e}"))
}

pub(crate) fn save_ssh_node(node: SshNodeConfig) -> Result<Vec<SshNodeConfig>, String> {
    verify_node_config_integrity(&node)?;
    let _lock = crate::storage::config_lock("ssh-nodes")?;
    let mut list = read_saved_ssh_nodes()?;
    if let Some(slot) = list.iter_mut().find(|n| n.node_id == node.node_id) {
        *slot = node;
    } else {
        list.push(node);
    }
    write_json_atomic(&nodes_store_path()?, &list)?;
    Ok(list)
}

pub(crate) fn remove_ssh_node(node_id: &str) -> Result<Vec<SshNodeConfig>, String> {
    let _lock = crate::storage::config_lock("ssh-nodes")?;
    let mut list = read_saved_ssh_nodes()?;
    list.retain(|n| n.node_id != node_id);
    write_json_atomic(&nodes_store_path()?, &list)?;
    Ok(list)
}

pub(crate) fn preview_default_ssh_config(custom_path: Option<&str>) -> Result<SshImportPreviewDto, String> {
    let path = match custom_path.map(str::trim).filter(|s| !s.is_empty()) {
        Some(p) => PathBuf::from(crate::sessions::expand_tilde(p)),
        None => crate::dirs::home_dir()
            .ok_or("无法确定用户主目录")?
            .join(".ssh")
            .join("config"),
    };
    if !path.is_file() {
        return Ok(SshImportPreviewDto {
            config_path: path.to_string_lossy().into_owned(),
            config_sha256: String::new(),
            nodes: Vec::new(),
            rejected: Vec::new(),
        });
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("读取 SSH 配置文件失败: {e}"))?;
    parse_static_ssh_config(&raw, &path.to_string_lossy())
}

/// 只读 CLI 路径漂移诊断（不改任何 CLI 配置文件，只报告可信安装位置是否搬家或出现多副本冲突）
pub(crate) fn diagnose_cli_path_drift() -> Vec<CliDriftItem> {
    let binaries = ["codex", "claude", "gemini", "git", "python", "ssh"];
    let mut out = Vec::with_capacity(binaries.len());
    for bin in binaries {
        let (primary, candidates) = if bin == "python" {
            let primary = crate::dep_check::usable_python();
            let candidates = primary.iter().cloned().collect::<Vec<_>>();
            (primary, candidates)
        } else {
            (crate::agents::resolve_binary(bin), crate::agents::resolve_binary_all(bin))
        };
        let all: Vec<String> = candidates
            .into_iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        let (status, note) = match (&primary, all.len()) {
            (None, _) => (
                "missing".to_string(),
                format!("未在可信路径中找到 {bin}（只读诊断，未修改任何配置）"),
            ),
            (Some(p), n) if n > 1 => (
                "multi_install_drift".to_string(),
                format!(
                    "检测到 {n} 份 {bin} 安装副本（当前解析优先 {}），若刚升级过工具请留意版本漂移",
                    p.display()
                ),
            ),
            (Some(p), _) => ("ok".to_string(), format!("定位清晰：{}", p.display())),
        };
        out.push(CliDriftItem {
            binary: bin.to_string(),
            status,
            resolved_path: primary.map(|p| p.to_string_lossy().into_owned()),
            candidates: all,
            note,
        });
    }
    out
}
