import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowUpRight, X } from "lucide-react";
import type {
  GatewayBalanceDto,
  PlanQuotaDto,
  UsageActivityDto,
  UsageDayDetailDto,
  UsageStatsDto,
} from "../types";
import { AGENTS } from "../types";
import { compact, sessionDisplayTitle } from "../stats-insight";
import { activityDatePhrase } from "../usage-activity";
import { openConversation } from "../quick-chat-launch";
import { AgentMark } from "./RelayPicker";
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

// 模块级内存缓存（SWR）：每次点击「新会话」首帧直接用缓存画出完整指标与 26 周热力图，
// 零塌陷、零等待跳高，后台静默刷新最新数据；当日对话明细跨新会话同样复用秒开。
const overviewStatsCache = new Map<OverviewRange, UsageStatsDto>();
let overviewActivityCache: UsageActivityDto | null = null;
let overviewQuotasCache: PlanQuotaDto[] | null = null;
let overviewWalletsCache: GatewayBalanceDto[] | null = null;
const overviewDayDetailCache = new Map<string, UsageDayDetailDto>();

/**
 * 新对话页居中科研概览卡（2026-12-06）：
 * - 三标签：概览（6 格核心指标 + 26 周紧凑热力图 + 趣味文献换算）/ 模型（用量排行）/ 配额（订阅窗口 + 网关余额）；
 * - 数据完全取自后端既有 get_usage_stats / usage_activity / plan_quota_overview / gateway_balance_overview；
 * - 支持一键跳去完整「用量」页，以及由外层问候行随时收起。
 */
export default function NewChatOverviewCard() {
  const setPage = useAppStore((s) => s.setPage);
  const setOpenSessionReq = useAppStore((s) => s.setOpenSessionReq);
  const setSessionScopeReq = useAppStore((s) => s.setSessionScopeReq);
  const sessions = useAppStore((s) => s.sessions);
  const [tab, setTab] = useState<OverviewTab>("overview");
  const [range, setRange] = useState<OverviewRange>("all");
  const [stats, setStats] = useState<UsageStatsDto | null>(() => overviewStatsCache.get("all") ?? null);
  const [activity, setActivity] = useState<UsageActivityDto | null>(() => overviewActivityCache);
  const [quotas, setQuotas] = useState<PlanQuotaDto[] | null>(() => overviewQuotasCache);
  const [wallets, setWallets] = useState<GatewayBalanceDto[] | null>(() => overviewWalletsCache);
  const [loadingStats, setLoadingStats] = useState(() => !overviewStatsCache.has("all"));
  const [loadingQuota, setLoadingQuota] = useState(false);
  const [hoveredCell, setHoveredCell] = useState<CompactHeatCell | null>(null);
  const [funIdx, setFunIdx] = useState(0);
  // 首次尚无任何本地会话/用量时默认收成一行轻提示，避免满屏全零卡片与空热力图压迫首屏；用户可随时手动展开
  const [zeroExpanded, setZeroExpanded] = useState(false);
  // 点击热力图方块查看当日对话（Mesa 独有下钻）：跨会话复用模块缓存，点过一次即秒开
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [dayDetail, setDayDetail] = useState<UsageDayDetailDto | null>(null);
  const [dayLoading, setDayLoading] = useState(false);
  const [dayFailed, setDayFailed] = useState(false);
  const dayReqSeqRef = useRef(0);

  // 拉取当前时间窗的用量汇总（命中缓存时先直接展示、后台静默更新，不闪回「—」）
  useEffect(() => {
    let stale = false;
    const cached = overviewStatsCache.get(range) ?? null;
    if (cached) {
      setStats(cached);
      setLoadingStats(false);
    } else {
      setLoadingStats(true);
    }
    invoke<UsageStatsDto>("get_usage_stats", { range })
      .then((res) => {
        overviewStatsCache.set(range, res);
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

  // 热力图全历史拉一次，命中缓存首帧零闪烁，后台静默同步最新天数
  useEffect(() => {
    let stale = false;
    invoke<UsageActivityDto>("usage_activity")
      .then((res) => {
        overviewActivityCache = res;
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
        const nextQuotas = qRes.status === "fulfilled" ? qRes.value : [];
        const nextWallets = wRes.status === "fulfilled" ? wRes.value : [];
        overviewQuotasCache = nextQuotas;
        overviewWalletsCache = nextWallets;
        setQuotas(nextQuotas);
        setWallets(nextWallets);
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
  const hasNoUsageData =
    !loadingStats &&
    stats !== null &&
    range === "all" &&
    summary.sessions === 0 &&
    summary.totalTokens === 0 &&
    summary.activeDays === 0;

  // 切标签或时间窗时自动收起已展开的当日对话抽屉
  useEffect(() => {
    setSelectedDay(null);
    setDayDetail(null);
    setDayLoading(false);
    setDayFailed(false);
  }, [tab, range]);

  async function pickHeatmapDay(cell: CompactHeatCell) {
    if (cell.sessions < 1) return;
    if (selectedDay === cell.day) {
      setSelectedDay(null);
      setDayDetail(null);
      setDayLoading(false);
      setDayFailed(false);
      return;
    }
    const day = cell.day;
    setSelectedDay(day);
    setDayFailed(false);
    const cached = overviewDayDetailCache.get(day);
    if (cached) {
      setDayDetail(cached);
      setDayLoading(false);
      return;
    }
    // 切换不同日期时保留上一份高度占位（不先清空塌陷再弹开），只在首次冷展开时显骨架
    setDayLoading(true);
    const seq = ++dayReqSeqRef.current;
    try {
      const detail = await invoke<UsageDayDetailDto>("usage_day_detail", { day });
      overviewDayDetailCache.set(day, detail);
      if (dayReqSeqRef.current === seq) {
        setDayDetail(detail);
        setDayLoading(false);
      }
    } catch {
      if (dayReqSeqRef.current === seq) {
        setDayLoading(false);
        setDayFailed(true);
      }
    }
  }

  async function openDaySession(agent: string, sessionId: string) {
    let list = useAppStore.getState().sessions;
    let hit = list.find((x) => x.agent === agent && x.sessionId === sessionId);
    if (!hit && list.length === 0) {
      list = await useAppStore.getState().loadSessions().catch(() => []);
      hit = list.find((x) => x.agent === agent && x.sessionId === sessionId);
    }
    if (hit) {
      openConversation(hit);
      return;
    }
    // 找不到本地会话元数据时，退回对话管理页查留存记录
    setOpenSessionReq({ agent, sessionId });
    setPage("sessions");
  }

  function openDayInSessionsPage(day: string) {
    const label = `${Number(day.slice(5, 7))}月${Number(day.slice(8, 10))}日`;
    setSessionScopeReq({ kind: "day", value: day, label });
    setPage("sessions");
  }

  const daySessions = useMemo(
    () => (dayDetail?.sessions ?? []).filter((s) => !s.internal),
    [dayDetail],
  );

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

  if (hasNoUsageData && !zeroExpanded) {
    return (
      <section
        data-new-chat-overview="1"
        data-overview-empty-strip="1"
        aria-label="科研用量概览"
        className="ccode-overview-card mx-auto w-full max-w-[40rem]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="text-l3">
            用量概览 · 开始第一段对话后自动记录会话与活跃度
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => {
                setTab("quota");
                setZeroExpanded(true);
              }}
              className="rounded-md px-2 py-1 text-xs text-l3 transition-colors hover:bg-hover hover:text-l1"
            >
              配额
            </button>
            <button
              type="button"
              onClick={() => setZeroExpanded(true)}
              className="rounded-md px-2 py-1 text-xs text-l3 transition-colors hover:bg-hover hover:text-l1"
            >
              展开概览
            </button>
            <button
              type="button"
              onClick={() => setPage("stats")}
              title="打开完整用量与费用页"
              className="inline-flex items-center gap-0.5 rounded-md px-2 py-1 text-xs text-l3 transition-colors hover:bg-hover hover:text-l1"
            >
              <span>明细</span>
              <ArrowUpRight size={12} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section
      data-new-chat-overview="1"
      aria-label="科研用量概览"
      className="ccode-overview-card mx-auto w-full max-w-[40rem]"
    >
      {/* 卡头：左三标签，右时间窗 + 完整用量入口 */}
      <div className="flex flex-wrap items-center justify-between gap-2 whitespace-nowrap">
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
            className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-xs text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            <span>明细</span>
            <ArrowUpRight size={12} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* 标签 1：概览（6 格 KPI + 26 周紧凑热力图 + 趣味换算） */}
      {tab === "overview" && (
        <div className="flex flex-col gap-2.5">
          <div className="ccode-ov-grid grid grid-cols-3 gap-2">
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
                  <span className="ml-1.5 whitespace-nowrap text-micro font-normal text-l4">连签 {summary.currentStreak} 天</span>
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
            <div className="ccode-ov-tile col-span-2">
              <span className="text-micro text-l3">最常用模型</span>
              <span className="truncate text-sm font-medium text-l1" title={summary.favoriteModel ?? undefined}>
                {summary.favoriteModel ?? "开始第一段对话后统计"}
              </span>
            </div>
          </div>

          {heatmap ? (
            <div className="flex flex-col gap-1.5">
              <div
                className="ccode-ov-heatmap"
                role="group"
                aria-label="近 26 周科研活跃度热力图，点击有记录的方块可查看当日对话"
                onMouseLeave={() => setHoveredCell(null)}
              >
                {heatmap.columns.map((col, ci) => (
                  <div key={ci} className="flex flex-col gap-[3px]">
                    {col.map((cell, ri) =>
                      cell ? (
                        cell.sessions > 0 ? (
                          <button
                            key={cell.day}
                            type="button"
                            data-day={cell.day}
                            data-level={cell.level}
                            data-selected={selectedDay === cell.day ? "1" : undefined}
                            aria-pressed={selectedDay === cell.day}
                            aria-label={`${cell.day}，${compact(cell.tokens)} tokens，${cell.sessions} 次对话，点击查看当日对话`}
                            onMouseEnter={() => setHoveredCell(cell)}
                            onFocus={() => setHoveredCell(cell)}
                            onClick={() => void pickHeatmapDay(cell)}
                            className="ccode-ov-cell is-clickable"
                            title={`${cell.day} · ${compact(cell.tokens)} tokens · ${cell.sessions} 次对话（点击查看）`}
                          />
                        ) : (
                          <span
                            key={cell.day}
                            data-day={cell.day}
                            data-level={cell.level}
                            onMouseEnter={() => setHoveredCell(cell)}
                            className="ccode-ov-cell"
                            title={`${cell.day} · 无记录`}
                          />
                        )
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
                    {hoveredCell.sessions > 0
                      ? `${compact(hoveredCell.tokens)} tokens · ${hoveredCell.sessions} 次对话 · 点击查看`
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
                <span className="shrink-0">近 26 周 · 点方块看当日对话</span>
              </div>

              {/* Mesa 独有：点击热力图方块展开当日对话抽屉，点任一条直接跳去该对话 */}
              {selectedDay && (
                <div
                  data-ov-day-drawer="1"
                  role="region"
                  aria-label={`${activityDatePhrase(selectedDay, heatmap.today)} 对话列表`}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.stopPropagation();
                      setSelectedDay(null);
                    }
                  }}
                  className="ccode-ov-day-drawer mt-0.5 flex flex-col gap-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-baseline gap-2">
                      <span className="text-xs font-medium text-l1">
                        {activityDatePhrase(selectedDay, heatmap.today)}
                      </span>
                      {dayDetail && dayDetail.day === selectedDay && (
                        <span className="truncate font-mono text-micro tabular-nums text-l4">
                          {daySessions.length} 个对话 ·{" "}
                          {compact(
                            dayDetail.totals.input +
                              dayDetail.totals.output +
                              dayDetail.totals.cacheRead +
                              dayDetail.totals.cacheWrite,
                          )}
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => openDayInSessionsPage(selectedDay)}
                        className="cursor-pointer rounded-sm px-1.5 py-0.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
                      >
                        在对话页看这天 →
                      </button>
                      <button
                        type="button"
                        aria-label="收起当日对话"
                        onClick={() => setSelectedDay(null)}
                        className="inline-flex size-6 cursor-pointer items-center justify-center rounded-sm text-l3 transition-colors hover:bg-hover hover:text-l1"
                      >
                        <X size={12} strokeWidth={1.9} aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  {dayLoading && !dayDetail ? (
                    <div className="flex flex-col gap-1.5 py-1" role="status" aria-label="正在加载当日对话">
                      <div className="h-5 w-3/4 animate-pulse rounded-sm bg-l1/[0.06]" />
                      <div className="h-5 w-2/3 animate-pulse rounded-sm bg-l1/[0.05]" />
                      <div className="h-5 w-1/2 animate-pulse rounded-sm bg-l1/[0.04]" />
                    </div>
                  ) : dayFailed && !dayDetail ? (
                    <p className="py-1 text-micro text-warn-text">当日对话加载失败，请稍后重试。</p>
                  ) : daySessions.length === 0 ? (
                    <p className="py-1 text-micro text-l3">这天没有可查看的本地对话记录。</p>
                  ) : (
                    <div
                      className={`flex max-h-36 flex-col gap-0.5 overflow-y-auto pr-0.5 transition-opacity duration-150 ${
                        dayLoading ? "opacity-55" : "opacity-100"
                      }`}
                    >
                      {daySessions.slice(0, 8).map((s) => {
                        const scanned = sessions.find(
                          (x) => x.agent === s.agent && x.sessionId === s.sessionId,
                        );
                        const title = sessionDisplayTitle({
                          customTitle: s.title,
                          scannedTitle: scanned?.customTitle ?? scanned?.title,
                          sessionId: s.sessionId,
                        });
                        const agentName = AGENTS.find((a) => a.id === s.agent)?.label ?? s.agent;
                        return (
                          <button
                            key={`${s.agent}-${s.sessionId}`}
                            type="button"
                            onClick={() => void openDaySession(s.agent, s.sessionId)}
                            title={`${agentName} · 点击进入聊天`}
                            className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left transition-colors hover:bg-hover"
                          >
                            <AgentMark agentId={s.agent} decorative className="shrink-0" />
                            <span className="min-w-0 flex-1 truncate text-xs text-l2 hover:text-l1">
                              {title}
                            </span>
                            <span className="shrink-0 font-mono text-micro tabular-nums text-l4">
                              {compact(s.tokens)}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            // 首次冷启动尚未命中缓存时预留热力图槽位高度，避免数据到达时整张卡突然撑高跳动
            <div className="flex flex-col gap-1.5" aria-hidden="true">
              <div className="h-[152px] w-full rounded-md bg-l1/[0.03]" />
              <div className="h-4 w-48 rounded-sm bg-l1/[0.03]" />
            </div>
          )}
        </div>
      )}

      {/* 标签 2：模型分布 */}
      {tab === "models" && (
        <div className="flex flex-col gap-1.5">
          {summary.topModels.length === 0 ? (
            <p className="py-4 text-center text-xs text-l3">当前时间范围内还没有模型用量记录</p>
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
            <p className="py-4 text-center text-xs text-l3">正在读取订阅配额与网关余额…</p>
          ) : quotaCards.length === 0 ? (
            <p className="py-4 text-center text-xs text-l3">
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
