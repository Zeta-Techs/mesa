//! M4b 边算边写三级诚实隔离、冻结脚本副本、活跃计算期 `--verify` 拦截与防误操作重型求解器 PATH 提醒桩（R17）。

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};

use super::identity::write_json_atomic;
use super::spec::{resource_keys_conflict, HostJobAttemptDto};

/// 边算边写三级诚实隔离档位（绝不把无系统沙箱的 Shell CLI 冒充成硬隔离）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WriterIsolationTier {
    /// 一档：经核验的 OS 级沙箱（排除活跃计算目录），允许精确白名单写入与受控 Mock
    VerifiedOsSandbox,
    /// 二档：无 OS 沙箱但禁用任意 Shell，只输出候选内容由 Mesa 代理检查路径边界后代写
    MesaProxyWriteOnly,
    /// 三档：无 OS 沙箱且开放任意 Shell（如 Windows 常规 CLI），默认禁并发自动派工，人工开启后降级为逐条命令确认
    UnsandboxedShell,
}

/// 并发写手隔离判定回执（前后端与派活门共用）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriterIsolationAssessment {
    pub tier: WriterIsolationTier,
    pub hard_isolated: bool,
    pub active_compute_count: usize,
    pub concurrent_dispatch_allowed: bool,
    /// `"sandboxed_scoped" | "mesa_proxy_only" | "text_only_or_wait" | "per_command_human_confirm"`
    pub effective_mode: String,
    pub verify_allowed: bool,
    pub verify_block_reason: Option<String>,
    pub warning: String,
    pub active_attempt_dirs: Vec<String>,
}

/// 冻结脚本清单（落盘于 `<attempt_dir>/frozen-scripts/manifest.json`）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrozenScriptsManifest {
    pub attempt_id: String,
    pub files: BTreeMap<String, String>,
    pub aggregate_digest: String,
}

/// 防误操作 PATH 桩说明（诚实声明不是硬隔离，绝对路径可绕过）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdvisoryStubPack {
    pub stub_dir: String,
    pub binaries: Vec<String>,
    pub exit_code: i32,
    pub is_hard_isolation: bool,
}

pub(crate) const ADVISORY_HEAVY_BIN_EXIT_CODE: i32 = 97;

pub(super) fn is_link_or_reparse_point(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    if std::os::windows::fs::MetadataExt::file_attributes(meta) & 0x0400 != 0 {
        return true;
    }
    meta.file_type().is_symlink()
}

/// 把本次计算依赖的脚本冻结复制到 `<attempt_dir>/frozen-scripts/` 并去写权限、算 SHA-256 锁定。
/// 后续边算边写改工作区源码不会污染正在跑的脚本副本。
pub(crate) fn freeze_scripts_for_attempt(
    source_root: &Path,
    attempt_dir: &Path,
    attempt_id: &str,
    rel_scripts: &[String],
) -> Result<FrozenScriptsManifest, String> {
    let src_root_canon =
        fs::canonicalize(source_root).map_err(|e| format!("无法规范化脚本源根目录: {e}"))?;
    let frozen_root = attempt_dir.join("frozen-scripts");
    fs::create_dir_all(&frozen_root).map_err(|e| format!("创建 frozen-scripts 失败: {e}"))?;

    let mut files = BTreeMap::new();
    let mut agg = Sha256::new();
    agg.update(b"mesa-frozen-scripts-v1\0");

    for raw_rel in rel_scripts {
        let clean = raw_rel.trim().replace('\\', "/");
        if clean.is_empty() || clean.starts_with('/') {
            return Err(format!("冻结脚本路径必须为相对路径：{raw_rel}"));
        }
        let rel_path = Path::new(&clean);
        for comp in rel_path.components() {
            if matches!(comp, Component::ParentDir | Component::RootDir | Component::Prefix(_)) {
                return Err(format!("冻结脚本路径禁止越界：{raw_rel}"));
            }
        }
        let mut cur = src_root_canon.clone();
        for comp in rel_path.components() {
            if let Component::Normal(seg) = comp {
                cur.push(seg);
                let meta = fs::symlink_metadata(&cur)
                    .map_err(|e| format!("读取脚本失败（{clean}）: {e}"))?;
                if is_link_or_reparse_point(&meta) {
                    return Err(format!("冻结脚本拒绝跟随符号链接：{clean}"));
                }
            }
        }
        let final_meta = fs::symlink_metadata(&cur).map_err(|e| e.to_string())?;
        if !final_meta.file_type().is_file() {
            return Err(format!("冻结脚本目标不是普通文件：{clean}"));
        }
        let bytes = fs::read(&cur).map_err(|e| format!("读取脚本字节失败（{clean}）: {e}"))?;
        let digest = sha256_hex(&bytes);

        let dst = frozen_root.join(rel_path);
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建冻结子目录失败: {e}"))?;
        }
        fs::write(&dst, &bytes).map_err(|e| format!("写入冻结脚本失败（{clean}）: {e}"))?;
        if let Ok(m) = fs::metadata(&dst) {
            #[cfg(unix)]
            let perms = {
                use std::os::unix::fs::PermissionsExt;
                fs::Permissions::from_mode(final_meta.permissions().mode() & 0o555)
            };
            #[cfg(not(unix))]
            let perms = {
                let mut perms = m.permissions();
                perms.set_readonly(true);
                perms
            };
            let _ = m;
            fs::set_permissions(&dst, perms).map_err(|e| format!("锁定冻结脚本失败: {e}"))?;
        }

        agg.update(clean.as_bytes());
        agg.update([0]);
        agg.update(digest.as_bytes());
        agg.update([0]);
        files.insert(clean, digest);
    }

    let manifest = FrozenScriptsManifest {
        attempt_id: attempt_id.to_string(),
        files,
        aggregate_digest: bytes_to_hex(&agg.finalize()),
    };
    let manifest_path = frozen_root.join("manifest.json");
    write_json_atomic(&manifest_path, &manifest)?;
    if let Ok(m) = fs::metadata(&manifest_path) {
        let mut perms = m.permissions();
        perms.set_readonly(true);
        let _ = fs::set_permissions(&manifest_path, perms);
    }
    Ok(manifest)
}

/// 边算边写三级诚实判定（R17 核心门禁）：
/// - 有活跃/待确认长作业时，严格区分三档隔离；
/// - 三档（无沙箱带 Shell）绝不标 `hard_isolated = true`，默认禁并发派工；
/// - 活跃计算期间 AI 提交的 `--verify` 一律拦下，除非人工显式批准。
#[allow(clippy::too_many_arguments)]
pub(crate) fn assess_writer_isolation(
    agent_id: &str,
    has_verified_os_sandbox: bool,
    sandbox_excludes_active_dirs: bool,
    shell_enabled: bool,
    human_override: bool,
    verify_cmd: Option<&str>,
    human_approved_verify: bool,
    active_attempts: &[HostJobAttemptDto],
) -> WriterIsolationAssessment {
    let active_dirs: Vec<String> = active_attempts
        .iter()
        .filter(|a| a.state.blocks_relaunch_or_update())
        .map(|a| a.attempt_dir.clone())
        .collect();
    let active_count = active_dirs.len();

    let tier = if has_verified_os_sandbox && sandbox_excludes_active_dirs {
        WriterIsolationTier::VerifiedOsSandbox
    } else if !shell_enabled {
        WriterIsolationTier::MesaProxyWriteOnly
    } else {
        WriterIsolationTier::UnsandboxedShell
    };

    let hard_isolated = tier == WriterIsolationTier::VerifiedOsSandbox;
    let has_verify = verify_cmd.map(str::trim).is_some_and(|s| !s.is_empty());

    // 活跃受保护计算期间，AI 写入的 --verify 必须经人工确认才放行（防假借验收拉起求解器或改活跃数据）
    let (verify_allowed, verify_block_reason) = if has_verify && active_count > 0 && !human_approved_verify {
        (
            false,
            Some("存在受保护的活跃计算，已拦截 AI 提交的 --verify 验收命令，必须经人工审查批准后才可执行".into()),
        )
    } else {
        (true, None)
    };

    let (concurrent_dispatch_allowed, effective_mode, warning) = match tier {
        WriterIsolationTier::VerifiedOsSandbox => (
            true,
            "sandboxed_scoped".to_string(),
            if active_count > 0 {
                format!("已启用 OS 级沙箱并排除 {active_count} 个活跃计算目录，允许精确白名单边算边写。")
            } else {
                "OS 级沙箱就绪。".into()
            },
        ),
        WriterIsolationTier::MesaProxyWriteOnly => (
            true,
            "mesa_proxy_only".to_string(),
            format!(
                "{agent_id} 无系统沙箱但已禁用任意 Shell，仅允许输出候选内容由 Mesa 代理校验路径与活跃目录互斥后写入。"
            ),
        ),
        WriterIsolationTier::UnsandboxedShell => {
            if active_count == 0 {
                (
                    true,
                    "sandboxed_scoped".to_string(),
                    "当前无活跃受保护计算，按常规权限运行。".into(),
                )
            } else if human_override {
                (
                    true,
                    "per_command_human_confirm".to_string(),
                    format!(
                        "警告：{agent_id} 无系统级沙箱隔离且具备任意 Shell 能力（绝非硬隔离）；因你已显式启用并发，已强制降级为每条命令逐条人工确认档。"
                    ),
                )
            } else {
                (
                    false,
                    "text_only_or_wait".to_string(),
                    format!(
                        "{agent_id} 在当前平台无系统沙箱且带任意 Shell，有 {active_count} 个受保护计算在跑：默认禁止并发自动派工（请先仅讨论纯文本方案或等待计算空窗，必要时可人工降级到逐条确认档）。"
                    ),
                )
            }
        }
    };

    WriterIsolationAssessment {
        tier,
        hard_isolated,
        active_compute_count: active_count,
        concurrent_dispatch_allowed,
        effective_mode,
        verify_allowed,
        verify_block_reason,
        warning,
        active_attempt_dirs: active_dirs,
    }
}

/// 二档（`MesaProxyWriteOnly`）代理写文件：
/// 严格校验落在 `allowed_write_root` 内、逐段拒符号链接、`..` 越界，并校验绝不与任何活跃计算目录/资源键重叠。
pub(crate) fn proxy_write_candidate_file(
    allowed_write_root: &Path,
    rel_target: &str,
    content: &[u8],
    active_protected_paths: &[String],
) -> Result<PathBuf, String> {
    let clean = rel_target.trim().replace('\\', "/");
    if clean.is_empty() || clean.starts_with('/') {
        return Err("代理写入路径必须为非空相对路径".into());
    }
    if super::artifacts::is_immutable_receipt_or_meta(&clean) {
        return Err("代理写入禁止覆盖核心收据或冻结脚本".into());
    }
    let rel = Path::new(&clean);
    for comp in rel.components() {
        if matches!(comp, Component::ParentDir | Component::RootDir | Component::Prefix(_)) {
            return Err("代理写入拒绝越界路径".into());
        }
    }
    let root_canon = fs::canonicalize(allowed_write_root)
        .map_err(|e| format!("无法规范化允许写入根目录: {e}"))?;
    let mut cur = root_canon.clone();
    let components: Vec<_> = rel.components().collect();
    for (idx, comp) in components.iter().enumerate() {
        if let Component::Normal(seg) = comp {
            cur.push(seg);
            if let Ok(meta) = fs::symlink_metadata(&cur) {
                if is_link_or_reparse_point(&meta) {
                    return Err("代理写入拒绝穿过或覆写符号链接".into());
                }
            } else if idx + 1 < components.len() {
                fs::create_dir_all(&cur).map_err(|e| format!("创建目标子目录失败: {e}"))?;
            }
        }
    }
    if !crate::paths::path_within(&cur.to_string_lossy(), &root_canon.to_string_lossy()) {
        return Err("代理写入目标越出允许根目录".into());
    }
    let target_str = cur.to_string_lossy().into_owned();
    for protected in active_protected_paths {
        if resource_keys_conflict(&target_str, protected) {
            return Err(format!(
                "代理写入被拦：目标路径与受保护的活跃计算目录/资源「{protected}」存在重叠"
            ));
        }
    }
    crate::storage::atomic_write(&cur, content, true)?;
    Ok(cur)
}

/// 生成防误操作重型求解器 PATH 提醒桩（仅退出码 97 作防呆提醒，明确标注 `is_hard_isolation = false`）。
pub(crate) fn generate_advisory_heavy_bin_stubs(
    stub_dir: &Path,
    heavy_bins: &[String],
) -> Result<AdvisoryStubPack, String> {
    fs::create_dir_all(stub_dir).map_err(|e| format!("创建重型命令提醒桩目录失败: {e}"))?;
    let mut created = Vec::new();
    for raw in heavy_bins {
        let bin = raw.trim();
        if bin.is_empty()
            || !bin
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        {
            continue;
        }
        #[cfg(windows)]
        {
            let fname = if bin.to_ascii_lowercase().ends_with(".cmd") {
                bin.to_string()
            } else {
                format!("{bin}.cmd")
            };
            let p = stub_dir.join(&fname);
            let script = format!(
                "@echo off\r\necho MESA_ADVISORY_HEAVY_BIN_BLOCK: active compute in progress, blocked {bin} 1>&2\r\nexit /b {ADVISORY_HEAVY_BIN_EXIT_CODE}\r\n"
            );
            fs::write(&p, script).map_err(|e| format!("写入提醒桩失败（{fname}）: {e}"))?;
        }
        #[cfg(not(windows))]
        {
            use std::os::unix::fs::PermissionsExt;
            let p = stub_dir.join(bin);
            let script = format!(
                "#!/bin/sh\necho \"MESA_ADVISORY_HEAVY_BIN_BLOCK: active compute in progress, blocked {bin}\" >&2\nexit {ADVISORY_HEAVY_BIN_EXIT_CODE}\n"
            );
            fs::write(&p, script).map_err(|e| format!("写入提醒桩失败（{bin}）: {e}"))?;
            let _ = fs::set_permissions(&p, fs::Permissions::from_mode(0o755));
        }
        created.push(bin.to_string());
    }
    Ok(AdvisoryStubPack {
        stub_dir: stub_dir.to_string_lossy().into_owned(),
        binaries: created,
        exit_code: ADVISORY_HEAVY_BIN_EXIT_CODE,
        is_hard_isolation: false,
    })
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    bytes_to_hex(&h.finalize())
}

pub(crate) fn bytes_to_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}
