//! 成果质量三态（运行 / 核验 / 采纳）、五档交付复现清单（附原件 / 仅哈希 / 仅属性 / 缺失 / 跳过）与无 Mesa 离线目录比对（R36）。

use crate::research_record::{read_records_report_at, CheckItem};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Read;
use std::path::Path;

pub const TIER_BUNDLED_ORIGINAL: &str = "bundled_original";
pub const TIER_HASH_ONLY: &str = "hash_only";
pub const TIER_METADATA_ONLY: &str = "metadata_only";
pub const TIER_MISSING: &str = "missing";
pub const TIER_SKIPPED: &str = "skipped";

pub fn tier_label(tier: &str) -> &'static str {
    match tier {
        TIER_BUNDLED_ORIGINAL => "附原件",
        TIER_HASH_ONLY => "仅哈希",
        TIER_METADATA_ONLY => "仅属性",
        TIER_MISSING => "缺失",
        TIER_SKIPPED => "跳过",
        _ => "未知",
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryTierCountsDto {
    pub bundled_original: usize,
    pub hash_only: usize,
    pub metadata_only: usize,
    pub missing: usize,
    pub skipped: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryAssetItemDto {
    pub path: String,
    pub tier: String,
    pub tier_label: String,
    pub size_bytes: Option<u64>,
    pub sha256: Option<String>,
    pub reason: String,
    #[serde(default)]
    pub evidence_refs: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QualityTriadSummaryDto {
    /// exited_zero / failed / blocked / not_run
    pub run_status: String,
    /// passed / failed / blocked / unverified
    pub verification_status: String,
    /// adopted / adopted_with_conditions / invalidated_by_change / returned / unadopted
    pub adoption_status: String,
    pub can_claim_full_reproduction: bool,
    pub can_reuse_previous_signoff: bool,
    pub headline: String,
    pub blocking_reasons: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryManifestDto {
    pub schema_version: u32,
    pub project_name: String,
    pub generated_at: String,
    pub quality: QualityTriadSummaryDto,
    pub can_claim_complete_delivery: bool,
    pub counts: DeliveryTierCountsDto,
    pub assets: Vec<DeliveryAssetItemDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryDiffItemDto {
    pub path: String,
    /// modified / missing_bundled / modified_data
    pub issue: String,
    pub expected_sha256: Option<String>,
    pub actual_sha256: Option<String>,
    pub expected_size: Option<u64>,
    pub actual_size: Option<u64>,
    pub detail: String,
    pub evidence_refs: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryVerificationReportDto {
    pub offline_readme_present: bool,
    pub manifest_markdown_present: bool,
    pub verified_ok: bool,
    pub checked_files: usize,
    pub unplaced_hash_only_files: Vec<String>,
    pub diffs: Vec<DeliveryDiffItemDto>,
}

pub(crate) fn sha256_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

pub(crate) fn sha256_file_plain(path: &Path) -> Option<String> {
    let mut file = fs::File::open(path).ok()?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Some(format!("{:x}", hasher.finalize()))
}

fn norm_rel(raw: &str) -> Option<String> {
    let s = raw.trim().replace('\\', "/");
    let s = s.strip_prefix("./").unwrap_or(&s);
    if s.is_empty()
        || s.starts_with('/')
        || s.contains(':')
        || s.contains('*')
        || s.split('/').any(|p| matches!(p, "" | "." | ".."))
    {
        return None;
    }
    Some(s.to_string())
}

fn push_ref(map: &mut BTreeMap<String, Vec<String>>, rel: &str, label: String) {
    let Some(clean) = norm_rel(rel) else {
        return;
    };
    let entry = map.entry(clean).or_default();
    if !entry.contains(&label) {
        entry.push(label);
    }
}

/// 汇总项目内文件与研究证据（步骤输入/产物、人工验收签字、图表清单、正文数字与证据表）的双向回溯索引。
pub(crate) fn collect_evidence_and_expected_paths(
    root: &Path,
) -> (BTreeMap<String, Vec<String>>, BTreeSet<String>, Vec<(String, Option<u64>, bool)>) {
    let mut refs: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut required_rels: BTreeSet<String> = BTreeSet::new();
    let mut external_meta: Vec<(String, Option<u64>, bool)> = Vec::new();

    push_ref(&mut refs, ".ccode/record.jsonl", "项目 AI 运行记录账本".into());
    push_ref(&mut refs, ".ccode/project.toml", "项目研究档案与步骤合同".into());
    push_ref(&mut refs, ".ccode/research-acceptance.json", "人工科研验收签字记录".into());
    push_ref(&mut refs, "references.bib", "项目引文库（BibTeX）".into());
    push_ref(&mut refs, "manuscript/numbers.json", "稿件关键数字溯源表".into());
    push_ref(&mut refs, "manuscript/evidence.json", "稿件论断证据映射表".into());
    push_ref(&mut refs, "figures/manifest.json", "图表合规与源数据清单".into());

    let parsed_cfg = crate::projects::read_config_at(root).config;
    for step in &parsed_cfg.steps {
        for inp in &step.inputs {
            if let Some(clean) = norm_rel(inp) {
                push_ref(&mut refs, &clean, format!("步骤「{}」声明输入", step.name));
                if !clean.ends_with('/') {
                    required_rels.insert(clean);
                }
            }
        }
        for art in &step.expected_artifacts {
            if let Some(clean) = norm_rel(art) {
                push_ref(&mut refs, &clean, format!("步骤「{}」交付产物", step.name));
            }
        }
    }
    for res in &parsed_cfg.resources {
        let p = Path::new(&res.path);
        if !p.is_absolute() {
            continue;
        }
        let label = if !res.name.trim().is_empty() {
            res.name.trim().to_string()
        } else {
            p.file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "external-ref".into())
        };
        let exists = p.exists();
        let size = fs::metadata(p).ok().map(|m| m.len());
        external_meta.push((format!("[外部只读引用] {label}"), size, exists));
    }

    if let Ok(accepts) = crate::research_quality::load_acceptances(root) {
        for acc in &accepts {
            for f in &acc.files {
                if let Some(clean) = norm_rel(&f.path) {
                    push_ref(
                        &mut refs,
                        &clean,
                        format!(
                            "验收签字「{}」（{}，结论范围：{}）",
                            acc.step_name, acc.verdict, acc.conclusion_scope
                        ),
                    );
                    required_rels.insert(clean);
                }
            }
        }
    }

    if let Ok(fig_raw) = fs::read_to_string(root.join("figures/manifest.json")) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&fig_raw) {
            if let Some(figs) = val.get("figures").and_then(|v| v.as_array()) {
                for fig in figs {
                    let fig_name = fig
                        .get("file")
                        .and_then(|v| v.as_str())
                        .unwrap_or("未命名图");
                    for (field, role) in [("script", "绘图脚本"), ("source_data", "期刊源数据")] {
                        if let Some(p) = fig.get(field).and_then(|v| v.as_str()) {
                            if let Some(clean) = norm_rel(p) {
                                push_ref(&mut refs, &clean, format!("图表 {fig_name} 的{role}"));
                                required_rels.insert(clean);
                            }
                        }
                    }
                    if let Some(inps) = fig.get("inputs").and_then(|v| v.as_array()) {
                        for inp in inps {
                            if let Some(p) = inp.get("path").and_then(|v| v.as_str()) {
                                if let Some(clean) = norm_rel(p) {
                                    push_ref(&mut refs, &clean, format!("图表 {fig_name} 的上游输入"));
                                    required_rels.insert(clean);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    for (meta_file, prefix) in [
        ("manuscript/evidence.json", "论断证据"),
        ("manuscript/numbers.json", "正文数字"),
    ] {
        if let Ok(raw) = fs::read_to_string(root.join(meta_file)) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                let items = val
                    .as_array()
                    .cloned()
                    .or_else(|| {
                        val.get("items")
                            .or_else(|| val.get("claims"))
                            .or_else(|| val.get("numbers"))
                            .and_then(|v| v.as_array())
                            .cloned()
                    })
                    .unwrap_or_default();
                for item in items {
                    let item_id = item
                        .get("id")
                        .or_else(|| item.get("claim"))
                        .or_else(|| item.get("label"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("条目");
                    for key in ["source", "file", "path", "evidenceFile", "table"] {
                        if let Some(target) = item.get(key).and_then(|v| v.as_str()) {
                            push_ref(&mut refs, target, format!("{prefix}「{item_id}」（登记于 {meta_file}）"));
                        }
                    }
                }
            }
        }
    }

    (refs, required_rels, external_meta)
}

pub(crate) fn evaluate_project_quality_triad(
    root: &Path,
    counts: &DeliveryTierCountsDto,
    archived_checks: &BTreeMap<String, Vec<CheckItem>>,
) -> QualityTriadSummaryDto {
    let report = read_records_report_at(root);
    let mut runs = report.records;
    runs.sort_by(|a, b| a.created_at.cmp(&b.created_at));

    let run_status = match runs.last() {
        None => "not_run",
        Some(last) => match last.status.as_str() {
            "completed" => "exited_zero",
            "stopped" => "blocked",
            _ => "failed",
        },
    }
    .to_string();

    let any_check_blocked = archived_checks
        .values()
        .flatten()
        .any(|c| c.status == "blocked")
        || runs
            .last()
            .and_then(|r| r.checks)
            .is_some_and(|c| c.blocked > 0);
    let any_check_needs_human = archived_checks
        .values()
        .flatten()
        .any(|c| c.status == "needs_human")
        || runs
            .last()
            .and_then(|r| r.checks)
            .is_some_and(|c| c.needs_human > 0);
    let any_check_passed = archived_checks
        .values()
        .flatten()
        .any(|c| c.status == "passed")
        || runs
            .last()
            .and_then(|r| r.checks)
            .is_some_and(|c| c.passed > 0);

    let verification_status = if !report.is_complete || any_check_blocked || run_status == "failed" {
        "failed"
    } else if any_check_needs_human || run_status == "blocked" {
        "blocked"
    } else if any_check_passed {
        "passed"
    } else {
        "unverified"
    }
    .to_string();

    let accepts = crate::research_quality::load_acceptances(root).unwrap_or_default();
    let mut stale_signoff = false;
    for acc in &accepts {
        if matches!(acc.verdict.as_str(), "accept" | "accept_with_conditions") {
            if acc.files.is_empty() {
                stale_signoff = true;
                break;
            }
            for f in &acc.files {
                let Some(clean) = norm_rel(&f.path) else {
                    stale_signoff = true;
                    break;
                };
                let full = root.join(&clean);
                let matches_disk = full.is_file()
                    && sha256_file_plain(&full).as_deref() == Some(f.revision.as_str());
                if !matches_disk {
                    stale_signoff = true;
                    break;
                }
            }
        }
    }

    let mut blocking_reasons: Vec<String> = Vec::new();
    let adoption_status = if stale_signoff {
        blocking_reasons.push("引用的原文或证据文件在签字后已换版或缺失，旧签字已失效需重新核对".into());
        "invalidated_by_change"
    } else if let Some(last_acc) = accepts.last() {
        match last_acc.verdict.as_str() {
            "accept" => {
                if verification_status != "passed" {
                    blocking_reasons.push("当前核验未通过，不能沿用旧的无条件采纳签字".into());
                    "invalidated_by_change"
                } else if counts.missing > 0 || counts.skipped > 0 {
                    blocking_reasons.push("当前交付存在缺失输入或超限跳过项，不能沿用旧的完整采纳签字".into());
                    "invalidated_by_change"
                } else {
                    "adopted"
                }
            }
            "accept_with_conditions" => "adopted_with_conditions",
            "return" => "returned",
            _ => "unadopted",
        }
    } else {
        "unadopted"
    }
    .to_string();

    if run_status != "exited_zero" {
        blocking_reasons.push(format!("运行未成功完成（当前状态：{run_status}）"));
    }
    if verification_status != "passed" {
        blocking_reasons.push(match verification_status.as_str() {
            "failed" => "机器或脚本核验未通过（即使脚本退出码为 0 也不能记为复现通过）".into(),
            "blocked" => "存在待人工裁决的阻塞核验项".into(),
            _ => "尚未完成可核对的核验检查".into(),
        });
    }
    if counts.skipped > 0 {
        blocking_reasons.push(format!(
            "有 {} 项文件超出打包上限被跳过，不能宣称完全复现或完整交付",
            counts.skipped
        ));
    }
    if counts.missing > 0 {
        blocking_reasons.push(format!(
            "有 {} 项声明输入或验收证据缺失，不能宣称完全复现",
            counts.missing
        ));
    }
    if counts.metadata_only > 0 {
        blocking_reasons.push(format!(
            "有 {} 项文件仅记录属性（未校验内容哈希且未附原件），不能宣称完全复现",
            counts.metadata_only
        ));
    }
    if adoption_status == "returned" {
        blocking_reasons.push("最近一次人工验收为退回修改".into());
    }

    let can_claim_full_reproduction = run_status == "exited_zero"
        && verification_status == "passed"
        && counts.skipped == 0
        && counts.missing == 0
        && counts.metadata_only == 0
        && adoption_status != "invalidated_by_change"
        && adoption_status != "returned";

    let can_reuse_previous_signoff = adoption_status == "adopted"
        && verification_status == "passed"
        && counts.missing == 0
        && counts.skipped == 0
        && counts.metadata_only == 0;

    let headline = if can_claim_full_reproduction {
        if counts.hash_only > 0 {
            "运行与核验已通过（含仅哈希数据项，放回同名原数据后可离线复现核对）".into()
        } else {
            "完全复现（运行、核验与证据版本全部一致）".into()
        }
    } else if run_status == "exited_zero" && verification_status != "passed" {
        "脚本进程已退出，但核验未通过（不可宣称完全复现）".into()
    } else if adoption_status == "invalidated_by_change" {
        "原文或证据已换版，旧签字失效（需重核，不可宣称完全复现）".into()
    } else if counts.skipped > 0 || counts.missing > 0 || counts.metadata_only > 0 {
        "部分交付清单（含跳过、缺失或仅属性项，不可宣称完全复现）".into()
    } else {
        "待完成运行与核验（不可宣称完全复现）".into()
    };

    QualityTriadSummaryDto {
        run_status,
        verification_status,
        adoption_status,
        can_claim_full_reproduction,
        can_reuse_previous_signoff,
        headline,
        blocking_reasons,
    }
}

pub(crate) fn render_offline_readme(manifest: &DeliveryManifestDto) -> String {
    let mut md = format!(
        "# 离线阅读与复现核对说明（{}）\n\n\
         > 本交付包可在**未安装 Mesa、无原软件账号**的任意普通目录中直接阅读与核对。\n\
         > 生成时间：{}\n\n\
         ## 一、运行 / 核验 / 采纳三态摘要\n\n\
         - **综合结论**：{}\n\
         - **运行状态（Run）**：`{}`\n\
         - **核验状态（Verification）**：`{}`\n\
         - **采纳签字（Adoption）**：`{}`（可否沿用既有签字：{}）\n\
         - **是否满足完全复现声明**：{}\n\
         - **是否附齐全部原件（完整交付）**：{}\n",
        manifest.project_name,
        manifest.generated_at,
        manifest.quality.headline,
        manifest.quality.run_status,
        manifest.quality.verification_status,
        manifest.quality.adoption_status,
        if manifest.quality.can_reuse_previous_signoff { "是" } else { "否" },
        if manifest.quality.can_claim_full_reproduction { "是" } else { "否（存在限制项）" },
        if manifest.can_claim_complete_delivery { "是" } else { "否（含仅哈希/仅属性/跳过/缺失项）" },
    );

    if !manifest.quality.blocking_reasons.is_empty() {
        md.push_str("\n### 当前限制与不可越级声明原因\n\n");
        for reason in &manifest.quality.blocking_reasons {
            md.push_str(&format!("- {reason}\n"));
        }
    }

    md.push_str(&format!(
        "\n## 二、五档资产清单统计\n\n\
         | 档位 | 件数 | 含义 |\n|---|---:|---|\n\
         | 附原件（`bundled_original`） | {} | 文件本体已随包提供（文本已脱敏密钥），可直接打开阅读并核对 SHA-256 |\n\
         | 仅哈希（`hash_only`） | {} | 原始或结果数据未随包分发，放回原相对路径后可按 SHA-256 核对一致性 |\n\
         | 仅属性（`metadata_only`） | {} | 超出哈希预算或属外部只读引用，仅记录路径/大小属性，未校验内容 |\n\
         | 缺失（`missing`） | {} | 步骤输入、图表依据或验收绑定文件在导出时缺失 |\n\
         | 跳过（`skipped`） | {} | 超出单文件 5 MiB 或整包 200 MiB 保护上限而未打入包内 |\n",
        manifest.counts.bundled_original,
        manifest.counts.hash_only,
        manifest.counts.metadata_only,
        manifest.counts.missing,
        manifest.counts.skipped,
    ));

    md.push_str(
        "\n## 三、无 Mesa 离线校验方法\n\n\
         在解压后的目录中无需安装 Mesa，直接用系统自带命令即可逐项核对 `DELIVERY-MANIFEST.json` 或下表中的 SHA-256：\n\n\
         - **Windows PowerShell**：`Get-FileHash -Algorithm SHA256 <相对路径>`\n\
         - **macOS**：`shasum -a 256 <相对路径>`\n\
         - **Linux**：`sha256sum <相对路径>`\n\n\
         若任一文件哈希不符，请对照下表「关联研究证据」列定位受影响的稿件数字、论断、图表或步骤验收记录。\n\n\
         ## 四、逐项资产与证据回溯表\n\n\
         | 文件 | 档位 | 大小（字节） | SHA-256 | 说明与关联研究证据 |\n|---|---|---:|---|---|\n",
    );

    for item in &manifest.assets {
        let size_str = item
            .size_bytes
            .map(|n| n.to_string())
            .unwrap_or_else(|| "-".into());
        let sha_str = item.sha256.as_deref().unwrap_or("-");
        let ev = if item.evidence_refs.is_empty() {
            item.reason.clone()
        } else {
            format!("{}；关联证据：{}", item.reason, item.evidence_refs.join("；"))
        };
        md.push_str(&format!(
            "| `{}` | {} | {} | {} | {} |\n",
            item.path.replace('|', "\\|"),
            item.tier_label,
            size_str,
            sha_str,
            ev.replace('|', "\\|"),
        ));
    }
    md
}

/// 在任意无 Mesa 的普通解压空目录中校验离线可读说明与清单指纹，改动任意一项精确定位差异并回到关联研究证据。
pub fn verify_unpacked_delivery_dir(dir: &Path) -> Result<DeliveryVerificationReportDto, String> {
    if !dir.is_dir() {
        return Err("待核对的解压目录不存在".into());
    }
    let offline_readme_present = dir.join("README-OFFLINE.md").is_file();
    let manifest_markdown_present = dir.join("MANIFEST.md").is_file();
    let json_path = dir.join("DELIVERY-MANIFEST.json");
    if !json_path.is_file() {
        return Err("目录中缺少 DELIVERY-MANIFEST.json 交付清单".into());
    }
    let raw = fs::read_to_string(&json_path)
        .map_err(|e| format!("读取 DELIVERY-MANIFEST.json 失败: {e}"))?;
    let manifest: DeliveryManifestDto = serde_json::from_str(&raw)
        .map_err(|e| format!("DELIVERY-MANIFEST.json 格式损坏: {e}"))?;

    let mut checked_files = 0usize;
    let mut unplaced_hash_only_files = Vec::new();
    let mut diffs = Vec::new();

    for asset in &manifest.assets {
        match asset.tier.as_str() {
            TIER_BUNDLED_ORIGINAL => {
                let Some(clean) = norm_rel(&asset.path) else {
                    continue;
                };
                let target = dir.join(&clean);
                checked_files += 1;
                if !target.is_file() {
                    diffs.push(DeliveryDiffItemDto {
                        path: asset.path.clone(),
                        issue: "missing_bundled".into(),
                        expected_sha256: asset.sha256.clone(),
                        actual_sha256: None,
                        expected_size: asset.size_bytes,
                        actual_size: None,
                        detail: format!("随包原件 {} 已缺失", asset.path),
                        evidence_refs: asset.evidence_refs.clone(),
                    });
                    continue;
                }
                let actual_size = fs::metadata(&target).ok().map(|m| m.len());
                let actual_sha = sha256_file_plain(&target);
                if actual_sha != asset.sha256 {
                    diffs.push(DeliveryDiffItemDto {
                        path: asset.path.clone(),
                        issue: "modified".into(),
                        expected_sha256: asset.sha256.clone(),
                        actual_sha256: actual_sha,
                        expected_size: asset.size_bytes,
                        actual_size,
                        detail: format!(
                            "随包原件 {} 内容已被改动（字节 {:?} -> {:?}）",
                            asset.path, asset.size_bytes, actual_size
                        ),
                        evidence_refs: asset.evidence_refs.clone(),
                    });
                }
            }
            TIER_HASH_ONLY => {
                let Some(clean) = norm_rel(&asset.path) else {
                    continue;
                };
                let target = dir.join(&clean);
                if !target.is_file() {
                    unplaced_hash_only_files.push(asset.path.clone());
                    continue;
                }
                checked_files += 1;
                let actual_size = fs::metadata(&target).ok().map(|m| m.len());
                let actual_sha = sha256_file_plain(&target);
                if actual_sha != asset.sha256 {
                    diffs.push(DeliveryDiffItemDto {
                        path: asset.path.clone(),
                        issue: "modified_data".into(),
                        expected_sha256: asset.sha256.clone(),
                        actual_sha256: actual_sha,
                        expected_size: asset.size_bytes,
                        actual_size,
                        detail: format!(
                            "仅哈希数据文件 {} 与导出时的原始指纹不一致",
                            asset.path
                        ),
                        evidence_refs: asset.evidence_refs.clone(),
                    });
                }
            }
            _ => {}
        }
    }

    Ok(DeliveryVerificationReportDto {
        offline_readme_present,
        manifest_markdown_present,
        verified_ok: offline_readme_present && manifest_markdown_present && diffs.is_empty(),
        checked_files,
        unplaced_hash_only_files,
        diffs,
    })
}
