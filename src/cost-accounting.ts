/**
 * 用量统计、协作桌与任务摘要的统一费用拆账纯逻辑与调用封装（R15 · V15A / V15B，关闭 M10）：
 * - 与后端 `src-tauri/src/usage/cost_accounting.rs` 及统计页 `UsageCardsDto` 同口径；
 * - 明确拆分「按量已计价 API」「官方订阅额度内」「未计价未知范围（缺价格绝不记作 $0.00 免费）」。
 */

import { invoke } from "@tauri-apps/api/core";
import { compact } from "./stats-insight.ts";

export type PricingCompleteness =
  | "complete"
  | "partial_unknown"
  | "all_unknown"
  | "subscription_only"
  | "empty"
  | string;

export interface CostAccountingSummaryDto {
  apiCostUsd: number | null;
  apiCostCny: number | null;
  rateUsdCny: number;
  costPartial: boolean;
  pricingCompleteness: PricingCompleteness;
  officialTokens: number;
  officialAllTokens: number;
  officialSessions: number;
  apiPricedTokens: number;
  apiUnpricedTokens: number;
  unpricedModels: string[];
}

export interface FormattedCostAccountingBreakdown {
  /** 按量计费主文案（如 `$1.63`、`≥ $1.63（含未计价模型）`、`价格未知（缺定价，不记作免费）`、`无按量计费`） */
  apiLabel: string;
  /** 官方订阅包含额度说明（无订阅用量时为 null） */
  officialLabel: string | null;
  /** 未计价模型告警（无缺价时为 null） */
  unknownWarning: string | null;
  /** 开启预算上限时是否因缺价或达上限需阻断自动派活 */
  blocksBudgetCap: boolean;
}

export function formatCostAccountingBreakdown(
  summary: CostAccountingSummaryDto | null | undefined,
  opts?: {
    currency?: "usd" | "cny";
    budgetUsd?: number | null;
  },
): FormattedCostAccountingBreakdown {
  if (!summary || summary.pricingCompleteness === "empty") {
    return {
      apiLabel: "暂无已记录用量",
      officialLabel: null,
      unknownWarning: null,
      blocksBudgetCap: false,
    };
  }

  const useCny = opts?.currency === "cny";
  const rate = summary.rateUsdCny > 0 ? summary.rateUsdCny : 7.2;
  const fmtMoney = (usd: number) =>
    useCny ? `¥${(usd * rate).toFixed(2)}` : `$${usd.toFixed(2)}`;

  let apiLabel: string;
  if (summary.pricingCompleteness === "subscription_only") {
    apiLabel = "按量 API：无（全为官方订阅额度内）";
  } else if (summary.pricingCompleteness === "all_unknown") {
    apiLabel = "按量 API：价格未知（缺定价，不记作免费）";
  } else if (summary.apiCostUsd != null) {
    apiLabel = summary.costPartial
      ? `按量 API：≥ ${fmtMoney(summary.apiCostUsd)}（另有未计价模型）`
      : `按量 API：${fmtMoney(summary.apiCostUsd)}`;
  } else {
    apiLabel = "按量 API：价格未知";
  }

  const officialLabel =
    summary.officialTokens > 0 || summary.officialSessions > 0
      ? `官方订阅额度内：${compact(summary.officialTokens)} tokens（${summary.officialSessions} 段会话，不计入按量费用）`
      : null;

  const unknownWarning = summary.costPartial
    ? `未计价按量范围：${
        summary.unpricedModels.length > 0
          ? summary.unpricedModels.join("、")
          : "未知模型"
      }（${compact(summary.apiUnpricedTokens)} tokens，缺价格不记作免费）`
    : null;

  const cap = opts?.budgetUsd && opts.budgetUsd > 0 ? opts.budgetUsd : null;
  const overCap =
    cap !== null && summary.apiCostUsd != null && summary.apiCostUsd >= cap;
  const blocksBudgetCap = Boolean(cap !== null && (overCap || summary.costPartial));

  return {
    apiLabel,
    officialLabel,
    unknownWarning,
    blocksBudgetCap,
  };
}

export async function fetchSessionsCostSummary(
  sessions: readonly [string, string][],
): Promise<CostAccountingSummaryDto> {
  return invoke<CostAccountingSummaryDto>("summarize_sessions_cost", {
    sessions: sessions.map(([a, s]) => [a, s]),
  });
}
