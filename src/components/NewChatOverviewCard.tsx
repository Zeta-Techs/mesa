import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowUpRight } from "lucide-react";
import type {
  GatewayBalanceDto,
  PlanQuotaDto,
  UsageActivityDto,
  UsageStatsDto,
} from "../types";
import { compact } from "../stats-insight";
import {
  planProviderLabel,
  planRemainingPercent,
  planResetRemain,
  planWindowLabel,
  planWindowsByTightness,
} from "../plan-quota";
import {
  formatBalanceAmount,
  walletAccountTitle,
  walletUsedPercent,
} from "../gateway-balance";
import {
  buildCompactHeatmap,
  summarizeOverview,
  tokenBookEquivalent,
  type CompactHeatCell,
  type OverviewRange,
} from "../new-chat-overview";
import { useAppStore } from "../store";

type OverviewTab = "overview" | "models" | "quota";

const RANGE_OPTIONS: readonly { id: OverviewRange; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "month", label: "30天" },
  { id: "week", label: "7天" },
];

/**
 * 新对话页居中科研概览卡（2026-12-06）：
 * - 三标签：概览（6 格核心指标 + 26 周紧凑热力图 + 趣味文献换算）/ 模型（用量排行）/ 配额（订阅窗口 + 网关余额）；
 * - 数据完全取自后端既有 get_usage_stats / usage_activity / plan_quota_overview / gateway_balance_overview；
 * - 支持一键跳去完整「用量」页，以及由外层问候行随时收起。
 */
export default function NewChatOverviewCard() {
  const setPage = useAppStore((s) => s.setPage);
  const [tab, setTab] = useState<OverviewTab>("overview");
  const [range, setRange] = useState<OverviewRange>("all");
  const [stats, setStats] = useState<UsageStatsDto | null>(null);
  const [activity, setActivity] = useState<UsageActivityDto | null>(null);
  const [quotas, setQuotas] = useState<PlanQuotaDto[] | null>(null);
  const [wallets, setWallets] = useState<GatewayBalanceDto[] | null>(null);
  const [loadingStats, setLoadingStats] = useState(true);
  const [loadingQuota, setLoadingQuota] = useState(false);
  const [hoveredCell, setHoveredCell] = useState<CompactHeatCell | null>(null);
  const [funIdx, setFunIdx] = useState(0);

  // 拉取当前时间窗的用量汇总
  useEffect(() => {
    let stale = false;
    setLoadingStats(true);
    invoke<UsageStatsDto>("get_usage_stats", { range })
      .then((res) => {
        if (!stale) setStats(res);
      })
      .catch(() => {})
      .finally(() => {
        if (!stale) setLoadingStats(false);
      });
    return () => {
      stale = true;
    };
  }, [range]);

  // 热力图全历史拉一次，前端随 range 切窗口
  useEffect(() => {
    let stale = false;
    invoke<UsageActivityDto>("usage_activity")
      .then((res) => {
        if (!stale) setActivity(res);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, []);

  // 切到「配额」标签时再懒加载订阅余量与网关余额，不拖慢新对话冷启动
  useEffect(() => {
    if (tab !== "quota" || (quotas !== null && wallets !== null)) return;
    let stale = false;
    setLoadingQuota(true);
    Promise.allSettled([
      invoke<PlanQuotaDto[]>("plan_quota_overview", { force: false }),
      invoke<GatewayBalanceDto[]>("gateway_balance_overview", { force: false }),
    ])
      .then(([qRes, wRes]) => {
        if (stale) return;
        setQuotas(qRes.status === "fulfilled" ? qRes.value : []);
        setWallets(wRes.status === "fulfilled" ? wRes.value : []);
      })
      .finally(() => {
        if (!stale) setLoadingQuota(false);
      });
    return () => {
      stale = true;
    };
  }, [tab, quotas, wallets]);

  const summary = useMemo(() => summarizeOverview(stats, activity, range), [stats, activity, range]);
  const heatmap = useMemo(() => buildCompactHeatmap(activity, range, 26), [activity, range]);
  const bookEq = useMemo(() => tokenBookEquivalent(summary.totalTokens, funIdx), [summary.totalTokens, funIdx]);

  const quotaCards = useMemo(() => {
    const out: { key: string; title: string; right: string; pct: number | null; sub: string }[] = [];
    const now = Date.now();
    for (const q of quotas ?? []) {
      if (!q.ok || q.windows.length === 0) continue;
      const top = planWindowsByTightness(q.windows)[0];
      if (!top) continue;
      const rem = planRemainingPercent(top.usedPercent);
      const reset = planResetRemain(top.resetsAt, now);
      out.push({
        key: `q:${q.gatewayId}`,
        title: `${planProviderLabel(q.provider)} · ${planWindowLabel(top.window)}`,
        right: `剩余 ${Math.round(rem)}%`,
        pct: rem,
        sub: reset ?? (q.accountHint ?? q.gatewayName),
      });
    }
    for (const w of wallets ?? []) {
      if (!w.ok) continue;
      const usedPct = walletUsedPercent(w.used, w.total);
      const remPct = usedPct !== null ? Math.max(0, 100 - usedPct) : null;
      const amount = w.unlimited
        ? "不限额"
        : w.remaining !== null
          ? formatBalanceAmount(w.remaining, w.currency)
          : "—";
      out.push({
        key: `w:${w.gatewayId}:${w.account ?? ""}`,
        title: walletAccountTitle({
          origin: w.origin,
          account: w.account,
          members: [{ gatewayName: w.gatewayName }],
        }),
        right: amount,
        pct: remPct,
        sub: w.used !== null ? `已用 ${formatBalanceAmount(w.used, w.currency)}` : w.gatewayName,
      });
    }
    return out.slice(0, 4);
  }, [quotas, wallets]);

  return (
    <section
      data-new-chat-overview="1"
      aria-label="科研用量概览"
      className="ccode-overview-card mx-auto w-full max-w-[45rem]"
    >
      {/* 卡头：左三标签，右时间窗 + 完整用量入口 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center gap-0.5 rounded-lg border border-hairline bg-l1/[0.03] p-0.5" role="tablist">
          {(
            [
              { id: "overview", label: "概览" },
              { id: "models", label: "模型" },
              { id: "quota", label: "配额" },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              onClick={() => setTab(item.id)}
              className={`rounded-md px-2.5 py-1 text-micro transition-colors ${
                tab === item.id
                  ? "bg-seg-sel font-medium text-l1"
                  : "text-l3 hover:text-l1"
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          {tab !== "quota" && (
            <div className="inline-flex items-center gap-0.5 rounded-lg bg-l1/[0.03] p-0.5">
              {RANGE_OPTIONS.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => setRange(r.id)}
                  className={`rounded-md px-2 py-0.5 text-micro transition-colors ${
                    range === r.id
                      ? "bg-seg-sel font-medium text-l1"
                      : "text-l3 hover:text-l1"
                  }`}
                >
                  {r.label}
                </button>
              ))}
            </div>
          )}
          <button
            type="button"
            onClick={() => setPage("stats")}
            title="打开完整用量与费用页"
            className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-micro text-l4 transition-colors hover:bg-hover hover:text-l1"
          >
            <span>明细</span>
            <ArrowUpRight size={11} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* 标签 1：概览（6 格 KPI + 26 周紧凑热力图 + 趣味换算） */}
      {tab === "overview" && (
        <div className="flex flex-col gap-2.5">
          <div className="grid grid-cols-3 gap-2 max-sm:grid-cols-2">
            <div className="ccode-ov-tile">
              <span className="text-micro text-l3">会话数</span>
              <span className="text-base font-semibold tabular-nums text-l1">
                {loadingStats && !stats ? "—" : summary.sessions.toLocaleString("en-US")}
              </span>
            </div>
            <div className="ccode-ov-tile">
              <span className="text-micro text-l3">活跃天数</span>
              <span className="text-base font-semibold tabular-nums text-l1">
                {summary.activeDays}
                {summary.currentStreak >= 2 && (
                  <span className="ml-1.5 text-micro font-normal text-l4">连签 {summary.currentStreak} 天</span>
                )}
              </span>
            </div>
            <div className="ccode-ov-tile">
              <span className="text-micro text-l3">Token 总量</span>
              <span className="text-base font-semibold tabular-nums text-l1">
                {loadingStats && !stats ? "—" : compact(summary.totalTokens)}
              </span>
            </div>
            <div className="ccode-ov-tile">
              <span className="text-micro text-l3">缓存命中率</span>
              <span className="text-base font-semibold tabular-nums text-l1">
                {summary.cacheHitPct !== null ? `${summary.cacheHitPct}%` : "—"}
              </span>
            </div>
            <div className="ccode-ov-tile col-span-2 max-sm:col-span-2">
              <span className="text-micro text-l3">最常用模型</span>
              <span className="truncate text-sm font-medium text-l1" title={summary.favoriteModel ?? undefined}>
                {summary.favoriteModel ?? "开始第一段对话后统计"}
              </span>
            </div>
          </div>

          {heatmap && (
            <div className="flex flex-col gap-1.5">
              <div
                className="ccode-ov-heatmap"
                role="img"
                aria-label="近 26 周科研活跃度热力图"
                onMouseLeave={() => setHoveredCell(null)}
              >
                {heatmap.columns.map((col, ci) => (
                  <div key={ci} className="flex flex-col gap-[3px]">
                    {col.map((cell, ri) =>
                      cell ? (
                        <span
                          key={cell.day}
                          data-level={cell.level}
                          onMouseEnter={() => setHoveredCell(cell)}
                          className="ccode-ov-cell"
                          title={`${cell.day} · ${cell.tokens > 0 ? `${compact(cell.tokens)} tokens · ${cell.sessions} 次对话` : "无记录"}`}
                        />
                      ) : (
                        <span key={`pad-${ci}-${ri}`} className="ccode-ov-cell is-pad" aria-hidden="true" />
                      ),
                    )}
                  </div>
                ))}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-micro text-l4">
                {hoveredCell ? (
                  <span className="tabular-nums text-l2">
                    {hoveredCell.day} ·{" "}
                    {hoveredCell.tokens > 0
                      ? `${compact(hoveredCell.tokens)} tokens · ${hoveredCell.sessions} 次对话`
                      : "无本地用量记录"}
                  </span>
                ) : bookEq ? (
                  <button
                    type="button"
                    onClick={() => setFunIdx((n) => n + 1)}
                    title="点一下换一种学术/名著对比"
                    className="cursor-pointer rounded px-0.5 text-left text-l2 transition-colors hover:text-l1"
                  >
                    你的 Token 用量相当于 <strong className="font-medium text-l1">{bookEq}</strong>
                  </button>
                ) : (
                  <span>仅统计本机已保存的本地会话</span>
                )}
                <span className="shrink-0">近 26 周 · 仅限本地</span>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 标签 2：模型分布 */}
      {tab === "models" && (
        <div className="flex flex-col gap-1.5">
          {summary.topModels.length === 0 ? (
            <p className="py-4 text-center text-xs text-l4">当前时间范围内还没有模型用量记录</p>
          ) : (
            summary.topModels.map((m) => (
              <div key={m.model} className="ccode-ov-tile gap-1.5">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="min-w-0 truncate font-medium text-l1">{m.model}</span>
                  <span className="shrink-0 font-mono text-micro tabular-nums text-l3">
                    {compact(m.tokens)} · {m.sharePct}%
                  </span>
                </div>
                <div className="h-1 w-full overflow-hidden rounded-full bg-l1/[0.07]">
                  <div
                    className="h-full rounded-full bg-cta transition-[width] duration-200"
                    style={{ width: `${Math.max(4, m.sharePct)}%` }}
                  />
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* 标签 3：订阅配额与钱包 */}
      {tab === "quota" && (
        <div className="flex flex-col gap-2">
          {loadingQuota ? (
            <p className="py-4 text-center text-xs text-l4">正在读取订阅配额与网关余额…</p>
          ) : quotaCards.length === 0 ? (
            <p className="py-4 text-center text-xs text-l4">
              还没有可显示的订阅窗口或预付钱包，可在「连接」与「用量」页配置。
            </p>
          ) : (
            <div className="grid grid-cols-2 gap-2 max-sm:grid-cols-1">
              {quotaCards.map((c) => (
                <div key={c.key} className="ccode-ov-tile gap-1.5">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="min-w-0 truncate font-medium text-l1">{c.title}</span>
                    <span className="shrink-0 font-mono text-micro font-medium tabular-nums text-l1">{c.right}</span>
                  </div>
                  {c.pct !== null && (
                    <div className="h-1 w-full overflow-hidden rounded-full bg-l1/[0.07]">
                      <div
                        className="h-full rounded-full bg-done transition-[width] duration-200"
                        style={{ width: `${Math.max(3, Math.min(100, c.pct))}%` }}
                      />
                    </div>
                  )}
                  <span className="truncate text-micro text-l4">{c.sub}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
