import type { ResearchAcceptanceDto, ResearchRunDto, ResearchSourceDto } from "./types.ts";

export type DeliveryAssetTier =
  | "bundled_original"
  | "hash_only"
  | "metadata_only"
  | "missing"
  | "skipped";

export interface DeliveryTierCountsDto {
  bundledOriginal: number;
  hashOnly: number;
  metadataOnly: number;
  missing: number;
  skipped: number;
}

export interface DeliveryAssetItemDto {
  path: string;
  tier: DeliveryAssetTier;
  tierLabel: string;
  sizeBytes: number | null;
  sha256: string | null;
  reason: string;
  evidenceRefs: string[];
}

export interface QualityTriadSummaryDto {
  runStatus: string;
  verificationStatus: string;
  adoptionStatus: string;
  canClaimFullReproduction: boolean;
  canReusePreviousSignoff: boolean;
  headline: string;
  blockingReasons: string[];
}

export interface DeliveryManifestDto {
  schemaVersion: number;
  projectName: string;
  generatedAt: string;
  quality: QualityTriadSummaryDto;
  canClaimCompleteDelivery: boolean;
  counts: DeliveryTierCountsDto;
  assets: DeliveryAssetItemDto[];
}

export interface DeliveryDiffItemDto {
  path: string;
  issue: string;
  expectedSha256: string | null;
  actualSha256: string | null;
  expectedSize: number | null;
  actualSize: number | null;
  detail: string;
  evidenceRefs: string[];
}

export interface DeliveryVerificationReportDto {
  offlineReadmePresent: boolean;
  manifestMarkdownPresent: boolean;
  verifiedOk: boolean;
  checkedFiles: number;
  unplacedHashOnlyFiles: string[];
  diffs: DeliveryDiffItemDto[];
}

export function formatDeliveryTierLabel(tier: DeliveryAssetTier): string {
  switch (tier) {
    case "bundled_original":
      return "附原件";
    case "hash_only":
      return "仅哈希";
    case "metadata_only":
      return "仅属性";
    case "missing":
      return "缺失";
    case "skipped":
      return "跳过";
  }
}

export interface RunTriadBadges {
  runLabel: string;
  verificationLabel: string;
  adoptionLabel: string;
  canClaimFullReproduction: boolean;
  canReuseSignoff: boolean;
  warningText: string | null;
}

/**
 * 将单次复现运行、来源快照与已有验收签字拆解为「运行 / 核验 / 采纳」三态展示（R36 / V36A / V36B）。
 * 硬约束：脚本退出码 0 但核验未过、超限跳过、缺输入或原文换版时严禁显示完全复现或沿用旧签字。
 */
export function summarizeReproductionTriad(input: {
  run: ResearchRunDto | null;
  source: ResearchSourceDto | null;
  acceptance?: ResearchAcceptanceDto | null;
  skippedCount?: number;
  missingInputCount?: number;
}): RunTriadBadges {
  const { run, source, acceptance = null, skippedCount = 0, missingInputCount = 0 } = input;
  const runStatus =
    run?.runStatus ??
    (run == null
      ? "not_run"
      : run.status === "running"
        ? "running"
        : run.exitCode === 0
          ? "exited_zero"
          : run.status === "blocked"
            ? "blocked"
            : "failed");

  const verificationStatus =
    run?.verificationStatus ??
    (run == null
      ? "unverified"
      : run.status === "succeeded" && !run.sourceChanged && !!run.resultFile && !!run.resultRevision
        ? "passed"
        : run.status === "succeeded" && !run.resultFile
          ? "unverified"
          : run.status === "blocked"
            ? "blocked"
            : "failed");

  const sourceMatchesAcceptance =
    !!acceptance &&
    !!source &&
    acceptance.sourceRevision === source.revision &&
    acceptance.resultVersion === source.resultVersion;

  const signoffInvalidated =
    !!acceptance &&
    (acceptance.verdict === "accept" || acceptance.verdict === "accept_with_conditions") &&
    (!sourceMatchesAcceptance ||
      Boolean(run?.sourceChanged) ||
      verificationStatus === "failed" ||
      skippedCount > 0 ||
      missingInputCount > 0);

  const adoptionLabel = !acceptance
    ? "采纳：待人工签字"
    : signoffInvalidated
      ? "采纳：旧签字已失效（需重核）"
      : acceptance.verdict === "accept"
        ? "采纳：已无条件签字"
        : acceptance.verdict === "accept_with_conditions"
          ? "采纳：有条件签字"
          : "采纳：已退回修改";

  const runLabel =
    runStatus === "exited_zero"
      ? "运行：进程退出码 0"
      : runStatus === "running"
        ? "运行：正在执行"
        : runStatus === "blocked"
          ? "运行：检查阻塞"
          : runStatus === "not_run"
            ? "运行：尚未执行"
            : `运行：执行失败${run?.exitCode != null ? `（退出码 ${run.exitCode}）` : ""}`;

  const verificationLabel =
    verificationStatus === "passed"
      ? "核验：结果校验通过"
      : verificationStatus === "blocked"
        ? "核验：存在阻塞项"
        : verificationStatus === "unverified"
          ? "核验：未执行机器校验"
          : "核验：未通过";

  const canClaimFullReproduction =
    runStatus === "exited_zero" &&
    verificationStatus === "passed" &&
    !run?.sourceChanged &&
    skippedCount === 0 &&
    missingInputCount === 0 &&
    !signoffInvalidated &&
    acceptance?.verdict !== "return";

  const canReuseSignoff =
    !!acceptance &&
    acceptance.verdict === "accept" &&
    !signoffInvalidated &&
    verificationStatus === "passed";

  const warnings: string[] = [];
  if (runStatus === "exited_zero" && verificationStatus !== "passed") {
    warnings.push("脚本进程退出码为 0，但核验未通过，不可视为复现成功");
  }
  if (skippedCount > 0) {
    warnings.push(`有 ${skippedCount} 项文件超出打包上限被跳过，不可宣称完全复现`);
  }
  if (missingInputCount > 0) {
    warnings.push(`缺少 ${missingInputCount} 项声明输入或证据，不可宣称完全复现`);
  }
  if (signoffInvalidated) {
    warnings.push("原文或核验依据已变化，旧签字不能沿用，请重新核对");
  }

  return {
    runLabel,
    verificationLabel,
    adoptionLabel,
    canClaimFullReproduction,
    canReuseSignoff,
    warningText: warnings.length > 0 ? warnings.join("；") : null,
  };
}

export function formatDeliveryCountsLine(counts: DeliveryTierCountsDto): string {
  return [
    `${formatDeliveryTierLabel("bundled_original")} ${counts.bundledOriginal}`,
    `${formatDeliveryTierLabel("hash_only")} ${counts.hashOnly}`,
    `${formatDeliveryTierLabel("metadata_only")} ${counts.metadataOnly}`,
    `${formatDeliveryTierLabel("missing")} ${counts.missing}`,
    `${formatDeliveryTierLabel("skipped")} ${counts.skipped}`,
  ].join(" · ");
}

export function formatVerificationDiffSummary(report: DeliveryVerificationReportDto): string {
  if (report.verifiedOk) {
    const note =
      report.unplacedHashOnlyFiles.length > 0
        ? `（另有 ${report.unplacedHashOnlyFiles.length} 项仅哈希数据文件尚未放回目录）`
        : "";
    return `离线核对通过：已校验 ${report.checkedFiles} 项随包文件与离线说明${note}`;
  }
  if (report.diffs.length === 0) {
    return "离线核对未通过：缺少 README-OFFLINE.md 或 MANIFEST.md 离线说明";
  }
  return report.diffs
    .map((d) => {
      const ev = d.evidenceRefs.length > 0 ? `（关联证据：${d.evidenceRefs.join("；")}）` : "";
      return `${d.path}：${d.detail}${ev}`;
    })
    .join("\n");
}
