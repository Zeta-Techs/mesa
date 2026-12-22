import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { safeLocalGet, safeLocalRemove, safeLocalSet } from "../settings-storage";
import { AGENTS } from "../types";
import { useAppStore } from "../store";
import { navigateToProjectDestination } from "../project-route";
import type {
  Gateway,
  GatewayBalanceDto,
  GatewayUsageRow,
  PlanQuotaDto,
  PlanQuotaWindowDto,
  UsageStatsDto,
  UsageTopSessionDto,
  UsageTrendDto,
} from "../types";
import { axisLabels } from "../stats-trend";
import {
  compact,
  fmtCost,
  sessionDisplayTitle,
  weekOverWeek,
  mergeAgentCosts,
} from "../stats-insight";
import ActivityHeatmap from "../components/ActivityHeatmap";
import {
  formatPlanTimestamp,
  formatResetPoint,
  planRemainingPercent,
  planRemainingQuotaPair,
  planWindowUnused,
  planProviderLabel,
  planQuotaDataAt,
  planResetCardHighlight,
  planResetRemain,
  planTabLabel,
  planCapsuleLabel,
  planWindowCaption,
  planWindowLabel,
  planWindowPace,
  planWindowsByTightness,
  gatewayHasPlanQuota,
  planLevelLabel,
  quotaTone,
  resetCardExpiryNote,
  applyQuotaDisplayPrefs,
  EMPTY_QUOTA_PREFS,
  loadQuotaDisplayPrefs,
  saveQuotaDisplayPrefs,
  toggleQuotaHidden,
  moveQuotaOrder,
  type QuotaDisplayPrefs,
} from "../plan-quota";
import {
  formatBalanceAmount,
  formatBalanceAmountMasked,
  gatewayHasWallet,
  groupWalletAccounts,
  splitBalanceAmount,
  walletAccountTitle,
  walletAmountCaption,
  walletBalanceBar,
  walletExpirySoon,
  walletKeyAmountLine,
  walletKindLabel,
  walletMissingHint,
  walletSpendTone,
  walletTokenQuota,
  walletUnlimitedFill,
  walletUrl,
  walletUsedPercent,
} from "../gateway-balance";
import { confirmDialog } from "../components/ConfirmDialog";
import { agentBrand } from "../agent-colors";
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Copy, Eye, EyeOff, Info, RefreshCw, SlidersHorizontal } from "lucide-react";
import { toast } from "../toast";
import {
  barWidthPct,
  DIST_PREVIEW,
  shareOf,
  sharePctLabel,
  toTsv,
  visibleDistRows,
} from "../usage-dist";
import {
  buildMultiAgentTrend,
  buildSmoothLinePath,
  effectiveCacheSavings,
  tokenCompositionSegments,
  type MultiAgentTrendModel,
} from "../usage-analytics";
import {
  getWalletBudgetsSnapshot,
  resolveWalletMeter,
  subscribeWalletBudgets,
  walletBudgetKey,
} from "../wallet-budget";
import WalletBudgetInlineEditor from "../components/WalletBudgetInlineEditor";
import AgentIcon from "../components/AgentIcon";
import UsageFilterBar from "../components/UsageFilterBar";
import VendorIcon from "../components/VendorIcon";
import { vendorForGateway, vendorForPlanProvider, type VendorId } from "../vendor-icon";
import { mergePartialPlanRows, useQuotaSwipe } from "../quota-swipe";
import { canShowCoachTip, markCoachTipSeen, markCoachTipShown } from "../coach-tips";
import { showFloatingCoach } from "../components/CoachTip";
import {
  EmptyState,
  FoldMark,
  LoadingRows,
  PageFrame,
  PageHeader,
  PageToolbar,
  paneOutlineButtonClass,
  compactPrimaryActionClass,
  ghostActionClass,
  SegTabs,
  Toggle,
  NoticeBar,
  InlineNotice,
} from "../components/PageFrame";
import type { WeekOverWeek } from "../stats-insight";
import { pollEvery } from "../polling";

type Range = "today" | "week" | "month" | "quarter" | "all";
type DistView = "sessions" | "agent" | "project" | "gateway" | "task" | "model" | "day";
type ChartMetric = "cost" | "tokens";
type ChartMode = "total" | "byAgent";

const CHART_MODES: { id: ChartMode; label: string }[] = [
  { id: "total", label: "合计" },
  { id: "byAgent", label: "按 Agent" },
];

const DIST: { id: DistView; label: string }[] = [
  { id: "sessions", label: "最贵" },
  { id: "agent", label: "Agent" },
  { id: "project", label: "项目" },
  { id: "gateway", label: "网关" },
  { id: "task", label: "任务" },
  // 原「按模型」是页底单独一块折叠表，和上面五个分布同一类东西却换了一种长相——并成第六个页签
  { id: "model", label: "模型" },
  { id: "day", label: "按天" },
];

/** 分布区统一行：六个页签都映射成这一形状，渲染只有一份（DistList） */
interface DistRowData {
  key: string;
  name: ReactNode;
  /** 名称悬停全称（截断时） */
  nameTitle?: string;
  /** 名称下方一行弱化说明（对话数、模型数、所属项目…） */
  meta?: string;
  /** 行首品牌标或厂商图标（优先于 dot） */
  leading?: ReactNode;
  /** 行首色点与进度条色（Agent 品牌色）；不给就走主题强调色 */
  dot?: string;
  share: number;
  tokens: number;
  cost: ReactNode;
  /** 复制表格用的纯文本费用 */
  costText: string;
  highlight?: boolean;
  onOpen?: () => void;
  openTitle?: string;
}

function vendorForModelName(model: string): VendorId | null {
  const m = model.trim().toLowerCase();
  if (!m) return null;
  if (m.includes("claude")) return "anthropic";
  if (m.startsWith("gpt-") || m.startsWith("chatgpt-") || /^o[134](-|$)/.test(m) || m.includes("codex")) return "openai";
  if (m.includes("gemini")) return "gemini";
  if (m.includes("deepseek")) return "deepseek";
  if (m.includes("kimi") || m.includes("moonshot")) return "kimi";
  if (m.startsWith("glm") || m.includes("chatglm")) return "zhipu";
  if (m.includes("qwen") || m.includes("qwq")) return "alibaba";
  if (m.includes("grok")) return "xai";
  if (m.includes("minimax") || m.startsWith("abab")) return "minimax";
  if (m.includes("doubao") || m.includes("seed")) return "doubao";
  return null;
}

const CHART_METRICS: { id: ChartMetric; label: string }[] = [
  { id: "cost", label: "花费" },
  // 页面就叫「用量」，这一格指 tokens，写明（2026-10-23 审查）
  { id: "tokens", label: "tokens" },
];

const RANGES: { id: Range; label: string }[] = [
  { id: "today", label: "今日" },
  { id: "week", label: "近 7 天" },
  { id: "month", label: "近 30 天" },
  { id: "quarter", label: "近 90 天" },
  { id: "all", label: "全部" },
];

/** 明细表费用列保持单行；金额过长时省略，完整值仍可通过悬浮查看。 */
function CostText({ children }: { children: ReactNode }) {
  return (
    <span className="inline-block max-w-full truncate whitespace-nowrap" title={typeof children === "string" ? children : undefined}>
      {children}
    </span>
  );
}

function basename(p: string): string {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

/** 次级用量条：订阅余量的次窗（「5 小时已用」）和网关卡的密钥行共用。
 *  跟着这一行把名称和尾部数字之间的空档填满，百分比贴在条尾。
 *  不再卡 16rem——卡死之后宽卡片右边会空出一大截。窄窗允许这条先收缩，
 *  不把倒计时顶出卡片。高度仍细于上面的通栏主条。 */
function SecondaryUsageTrack({ fill, bar }: { fill: number; bar: string }) {
  const width = Math.min(100, Math.max(0, fill));
  return (
    <span className="min-w-0 flex-1">
      <span className="block h-1.5 overflow-hidden rounded bg-l4/20">
        <span
          className={`block h-full rounded ${width > 0 ? bar : ""}`}
          style={{ width: `${width}%` }}
        />
      </span>
    </span>
  );
}

/** 不限额度没有配额槽。实色淡出、右端留白，避免读成「已经用完百分之几」。 */
function UnlimitedUsageTrack({ fill }: { fill: number }) {
  const width = Math.min(100, Math.max(0, fill));
  return (
    <span
      className="min-w-0 flex-1"
      title="不限额度。长度只比这张卡上各密钥已花掉的多少，末端留白表示额度还开着"
    >
      <span className="relative block h-1.5">
        <span
          className="absolute inset-y-0 left-0 rounded-l"
          style={{
            width: `${width}%`,
            backgroundImage:
              "linear-gradient(90deg, color-mix(in srgb, var(--color-cta) 70%, transparent) 55%, transparent)",
          }}
        />
      </span>
    </span>
  );
}

function WalletKeyRow({
  name,
  title,
  usedPct,
  used,
  total,
  currency,
  unlimited,
  hideAmount,
  empty,
  peers,
}: {
  name: string;
  title?: string;
  usedPct: number | null;
  used: number | null;
  total: number | null;
  currency: string;
  unlimited?: boolean;
  hideAmount?: boolean;
  empty?: string;
  /** 这张卡上各密钥的已用，给不限额度的开口条做相对长短 */
  peers?: readonly (number | null | undefined)[];
}) {
  const tone = walletSpendTone(usedPct ?? 0);
  const limited = !unlimited && !empty;
  const amount = empty
    ? ""
    : walletKeyAmountLine(!!unlimited, used, total, currency, hideAmount);
  const exhausted = limited && usedPct != null && Math.round(usedPct) >= 100;
  const status = limited && usedPct != null ? `${usedPct.toFixed(0)}%` : "";
  const openFill = unlimited ? walletUnlimitedFill(used, peers ?? []) : null;
  return (
    <div className="flex items-center gap-2.5">
      <span className="w-24 max-w-24 shrink-0 truncate text-xs text-l2" title={title || name}>
        {name}
      </span>
      {empty ? (
        <span className="min-w-0 truncate text-xs text-l4">{empty}</span>
      ) : unlimited ? (
        <>
          {openFill != null ? (
            <UnlimitedUsageTrack fill={openFill} />
          ) : (
            <span className="min-w-0 flex-1" />
          )}
          <span
            className="min-w-10 shrink-0 whitespace-nowrap text-xs text-l3"
          >
            不限
          </span>
          {amount && (
            <span className="w-44 shrink-0 truncate font-mono text-micro tabular-nums text-l4">
              {amount}
            </span>
          )}
        </>
      ) : (
        <>
          <SecondaryUsageTrack fill={usedPct ?? 0} bar={tone.bar} />
          <span
            className={`min-w-10 shrink-0 whitespace-nowrap text-xs tabular-nums ${exhausted ? "text-err-text" : tone.text}`}
          >
            {exhausted && <span className="mr-1 text-micro">已用尽</span>}
            {status}
          </span>
          {amount && (
            <span className="w-44 shrink-0 truncate font-mono text-micro tabular-nums text-l4">
              {amount}
            </span>
          )}
        </>
      )}
    </div>
  );
}

/** 窗口块：主窗口（最紧的那个）走大字号 + 通栏条；其余窗口收成一行读数。
 *  `planWindowsByTightness` 已经把最紧的挑到首位，这里让它真的占主位——
 *  否则排序只存在于 DOM 顺序里，两窗等权并列时看不出该管哪个。 */
function PlanWindowBlock({
  win,
  now,
  lastReset,
  primary = false,
}: {
  win: PlanQuotaWindowDto;
  now: number;
  lastReset: string | null;
  primary?: boolean;
}) {
  const { bar, text } = quotaTone(win.usedPercent);
  const remainPct = planRemainingPercent(win.usedPercent);
  const shownPct = Math.round(remainPct);
  const abs = planRemainingQuotaPair(win.used, win.total);
  const remain = planResetRemain(win.resetsAt, now);
  const point = formatResetPoint(win.resetsAt, now);
  const pace = planWindowPace(win.window, win.resetsAt, win.usedPercent, now);
  const remainTitle = [
    remain ? point : "这家没有给出这个窗口的重置时间",
    lastReset ? `上次重置：${lastReset}` : null,
    pace?.title ?? null,
  ]
    .filter(Boolean)
    .join(" · ");
  const fill = remainPct;
  const caption = planWindowCaption(win.window);

  if (!primary) {
    // 次级窗口：保持 Mesa 极简细条，仅在轨道上叠加一根极轻的时间刻度线
    return (
      <div className="flex items-center gap-2.5" title={pace?.title}>
        <span className="w-24 max-w-24 shrink-0 truncate text-xs text-l3">{caption}</span>
        <span className="min-w-0 flex-1">
          <span className="relative block h-1.5 rounded bg-l4/20">
            <span
              className={`block h-full rounded ${fill > 0 ? bar : ""}`}
              style={{ width: `${fill}%` }}
            />
            {pace && (
              <span
                aria-hidden="true"
                title={pace.title}
                style={{ left: `${pace.expectedRemainPct}%` }}
                className="pointer-events-none absolute -top-0.5 bottom-[-2px] w-[1.5px] -translate-x-1/2 rounded-full bg-l2/80"
              />
            )}
          </span>
        </span>
        <span className={`min-w-8 shrink-0 whitespace-nowrap text-xs tabular-nums ${text}`}>
          {shownPct}%
        </span>
        {/* 可截断：窄窗下「60,000 / 140,000」不许把整行顶出去 */}
        {abs && <span className="min-w-0 truncate text-micro tabular-nums text-l4">{abs}</span>}
        <span
          className={`shrink-0 text-micro ${remain ? "text-l3" : "text-l4"}`}
          title={remainTitle}
        >
          {remain ?? "暂无重置时间"}
        </span>
      </div>
    );
  }

  return (
    <div>
      <div className="text-xs font-medium tracking-wider text-l3">{caption}</div>
      <div className="mt-0.5 flex flex-col gap-2">
        <div className="flex items-baseline gap-2">
          <span className={`text-2xl font-semibold tracking-tight tabular-nums ${text}`}>
            {shownPct}
            <span className="ml-1 text-base font-medium tracking-normal text-l3">%</span>
          </span>
          {abs && <span className="text-xs tabular-nums text-l3">{abs}</span>}
        </div>
        <div className="relative h-2 rounded bg-l4/20" title={remainTitle}>
          <div
            className={`h-full rounded ${fill > 0 ? bar : ""}`}
            style={{ width: `${fill}%` }}
          />
          {pace && (
            <span
              aria-hidden="true"
              style={{ left: `${pace.expectedRemainPct}%` }}
              className="pointer-events-none absolute -top-0.5 bottom-[-2px] w-[1.5px] -translate-x-1/2 rounded-full bg-l1/80"
            />
          )}
        </div>
        {/* 倒计时保持在条下方安静展示；仅在消耗快于时间进度时附一句轻提醒，正常/充裕不抢戏 */}
        <div
          className={`flex flex-wrap items-center gap-x-2 text-micro ${remain ? "text-l3" : "text-l4"}`}
          title={remainTitle}
        >
          <span>{remain ?? "暂无重置时间"}</span>
          {pace?.state === "fast" && (
            <span className="text-warn-text">· {pace.label}</span>
          )}
        </div>
      </div>
    </div>
  );
}

/** 官方账号（订阅制）行的费用格：不按量计费，固定显示「订阅」并注明口径 */
function SubscriptionCost() {
  return (
    <span title="官方账号登录，不按量计费；token 数仍为实际统计">订阅</span>
  );
}

const agentLabel = (id: string) => AGENTS.find((a) => a.id === id)?.label ?? id;

/** agent 进度条色相：v3.94 起走品牌色 AGENT_BRAND（与对话页胶囊同一出处，
    共享自 src/agent-colors.ts；原令牌色 AGENT_COLORS 仅剩其它用途时保留） */

function wowLabel(
  wow: WeekOverWeek | null,
  currency: "$" | "¥",
  rate: number,
): { text: string; title: string; tone: "up" | "down" | "flat" } | null {
  if (!wow) return null;
  const thisW = fmtCost(wow.thisWeek, currency, rate, false);
  const lastW = fmtCost(wow.lastWeek, currency, rate, false);
  const title = `近 7 天 ${thisW} · 上周 ${lastW}`;
  if (wow.percent == null) return { text: `本周 ${thisW}`, title, tone: "flat" };
  if (wow.percent === 0) return { text: "与上周持平", title, tone: "flat" };
  const arrow = wow.percent > 0 ? "▲" : "▼";
  return {
    text: `较上周 ${arrow}${Math.abs(wow.percent)}%`,
    title,
    tone: wow.percent > 0 ? "up" : "down",
  };
}

type ChartPt = {
  day: string;
  value: number;
  tip: string;
  /** 峰值参考线上写的短数（只写这一样，不带日期与次要信息） */
  short: string;
};

/** 花费/用量共用平滑曲线（手绘 SVG + Fritsch-Carlson 单调三次样条）。
 *  峰值与 50% 参考线常驻，不靠悬停即可直观读出量级，悬停显示当日明细。 */
function UsageChart({
  pts,
  aria,
  formatMid,
}: {
  pts: ChartPt[];
  aria: string;
  formatMid: (v: number) => string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const peak = Math.max(0.01, ...pts.map((d) => d.value));
  const peakIdx = pts.findIndex((d) => d.value === peak);
  const W = 720;
  const H = 112;
  const PAD_TOP = 10;
  const PAD_BOT = 6;
  const plotH = H - PAD_TOP - PAD_BOT;
  const baseY = H - PAD_BOT;
  const midY = PAD_TOP + plotH / 2;
  const stepX = W / Math.max(1, pts.length - 1);
  const coords = pts.map((d, i) => {
    return [i * stepX, baseY - (d.value / peak) * plotH] as const;
  });
  const line = buildSmoothLinePath(coords, PAD_TOP, baseY);
  const area = `${line} L${W} ${baseY} L0 ${baseY} Z`;
  const labels = axisLabels(pts.map((d) => d.day));
  const last = Math.max(1, pts.length - 1);

  function onMove(e: React.MouseEvent<HTMLDivElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    setHover(Math.round(frac * last));
  }

  const hd = hover !== null ? pts[hover] : null;
  const hx = hover !== null ? (coords[hover][0] / W) * 100 : 0;
  const hy = hover !== null ? (coords[hover][1] / H) * 100 : 0;
  const hasData = pts.some((d) => d.value > 0);

  return (
    <div>
      <div
        className="relative"
        onMouseMove={onMove}
        onMouseLeave={() => setHover(null)}
      >
        <svg
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="none"
          className="block h-28 w-full"
          role="img"
          aria-label={aria}
        >
          <defs>
            <linearGradient id="usageChartFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="var(--color-cta)" stopOpacity="0.18" />
              <stop offset="1" stopColor="var(--color-cta)" stopOpacity="0" />
            </linearGradient>
          </defs>
          <line
            x1={0}
            x2={W}
            y1={baseY}
            y2={baseY}
            className="stroke-hairline"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
          {hasData && (
            <>
              <line
                x1={0}
                x2={W}
                y1={midY}
                y2={midY}
                className="stroke-l4/25"
                strokeWidth={1}
                strokeDasharray="2 5"
                vectorEffect="non-scaling-stroke"
              />
              <line
                x1={0}
                x2={W}
                y1={PAD_TOP}
                y2={PAD_TOP}
                className="stroke-l4/50"
                strokeWidth={1}
                strokeDasharray="3 4"
                vectorEffect="non-scaling-stroke"
              />
            </>
          )}
          <path d={area} fill="url(#usageChartFill)" />
          <path
            d={line}
            className="stroke-cta"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
            fill="none"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
        {hasData && !hd && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute right-0 -translate-y-1/2 rounded-sm bg-strip/80 px-1 text-micro tabular-nums text-l4"
            style={{ top: `${(midY / H) * 100}%` }}
          >
            {formatMid(peak / 2)}
          </span>
        )}
        {peakIdx >= 0 && hasData && !hd && (
          <div
            className="pointer-events-none absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-cta ring-2 ring-strip"
            style={{ left: `${(coords[peakIdx][0] / W) * 100}%`, top: `${(PAD_TOP / H) * 100}%` }}
          />
        )}
        {hd && (
          <>
            <div
              className="pointer-events-none absolute bottom-0 top-0 w-px bg-cta/40"
              style={{ left: `${hx}%` }}
            />
            <div
              className="pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-cta ring-2 ring-strip"
              style={{ left: `${hx}%`, top: `${hy}%` }}
            />
            <div
              className="pointer-events-none absolute top-0 z-10 whitespace-nowrap rounded-md border border-field px-2 py-1 text-micro text-l2 ccode-float-surface"
              style={{
                left: `${Math.min(85, Math.max(15, hx))}%`,
                transform: "translateX(-50%)",
              }}
            >
              {hd.day} · {hd.tip}
            </div>
          </>
        )}
      </div>
      <div className="relative mt-1.5 h-4 text-micro text-l3">
        {labels.map((l) => (
          <span
            key={l.index}
            className="absolute whitespace-nowrap tabular-nums"
            style={{
              left: `${(l.index / last) * 100}%`,
              transform:
                l.index === 0
                  ? "none"
                  : l.index === last
                    ? "translateX(-100%)"
                    : "translateX(-50%)",
            }}
          >
            {l.label}
          </span>
        ))}
      </div>
    </div>
  );
}

/** 分 Agent 平滑多曲线趋势图：单调三次样条 + 轻柔面积渐变 + 悬停图例聚光单条曲线 + 峰值/中线参考读数 */
function MultiAgentChart({
  model,
  metric,
  currency,
  rate,
  aria,
}: {
  model: MultiAgentTrendModel;
  metric: ChartMetric;
  currency: "$" | "¥";
  rate: number;
  aria: string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const [focusedAgent, setFocusedAgent] = useState<string | null>(null);
  const [hidden, setHidden] = useState<Record<string, boolean>>({});
  const visibleSeries = useMemo(
    () => model.series.filter((s) => !hidden[s.agent]),
    [model.series, hidden],
  );
  const peakInfo = useMemo(() => {
    let val = 0;
    let dayIdx = -1;
    let agent: string | null = null;
    for (const s of visibleSeries) {
      s.values.forEach((v, i) => {
        if (v > val) {
          val = v;
          dayIdx = i;
          agent = s.agent;
        }
      });
    }
    return { val: Math.max(0.01, val), hasData: val > 0, dayIdx, agent };
  }, [visibleSeries]);
  const peak = peakInfo.val;

  const W = 720;
  const H = 112;
  const PAD_TOP = 10;
  const PAD_BOT = 6;
  const plotH = H - PAD_TOP - PAD_BOT;
  const baseY = H - PAD_BOT;
  const midY = PAD_TOP + plotH / 2;
  const last = Math.max(1, model.days.length - 1);
  const stepX = W / last;
  const labels = axisLabels(model.days);

  function onMove(e: React.MouseEvent<HTMLDivElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    setHover(Math.round(frac * last));
  }

  function fmtVal(v: number): string {
    return metric === "cost" ? fmtCost(v, currency, rate, false) : compact(v);
  }

  const hoverDay = hover !== null ? model.days[hover] : null;
  const hoverRows =
    hover !== null
      ? visibleSeries
          .map((s) => ({ agent: s.agent, value: s.values[hover] ?? 0 }))
          .filter((r) => r.value > 0)
          .sort((a, b) => b.value - a.value)
      : [];
  const hoverTotal = hoverRows.reduce((sum, r) => sum + r.value, 0);
  const hx = hover !== null ? ((hover * stepX) / W) * 100 : 0;

  return (
    <div>
      <div
        className="relative"
        onMouseMove={onMove}
        onMouseLeave={() => setHover(null)}
      >
        <svg
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="none"
          className="block h-28 w-full"
          role="img"
          aria-label={aria}
        >
          <defs>
            {visibleSeries.map((s) => {
              const focused = focusedAgent === s.agent;
              const topOpacity = focused ? 0.2 : focusedAgent ? 0.03 : 0.1;
              return (
                <linearGradient
                  key={`grad-${s.agent}`}
                  id={`agentTrendGrad-${s.agent}`}
                  x1="0"
                  y1="0"
                  x2="0"
                  y2="1"
                >
                  <stop offset="0" stopColor={agentBrand(s.agent)} stopOpacity={topOpacity} />
                  <stop offset="1" stopColor={agentBrand(s.agent)} stopOpacity="0" />
                </linearGradient>
              );
            })}
          </defs>
          <line
            x1={0}
            x2={W}
            y1={baseY}
            y2={baseY}
            className="stroke-hairline"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
          {peakInfo.hasData && (
            <>
              <line
                x1={0}
                x2={W}
                y1={midY}
                y2={midY}
                className="stroke-l4/25"
                strokeWidth={1}
                strokeDasharray="2 5"
                vectorEffect="non-scaling-stroke"
              />
              <line
                x1={0}
                x2={W}
                y1={PAD_TOP}
                y2={PAD_TOP}
                className="stroke-l4/50"
                strokeWidth={1}
                strokeDasharray="3 4"
                vectorEffect="non-scaling-stroke"
              />
            </>
          )}
          {visibleSeries.map((s) => {
            const coords = s.values.map((v, i) => [
              i * stepX,
              baseY - (v / peak) * plotH,
            ] as const);
            const d = buildSmoothLinePath(coords, PAD_TOP, baseY);
            const area = `${d} L${W} ${baseY} L0 ${baseY} Z`;
            const dimmed = focusedAgent !== null && focusedAgent !== s.agent;
            const emphasized = focusedAgent === s.agent;
            return (
              <g key={s.agent}>
                <path d={area} fill={`url(#agentTrendGrad-${s.agent})`} />
                <path
                  d={d}
                  stroke={agentBrand(s.agent)}
                  strokeWidth={emphasized ? 2.25 : 1.75}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeOpacity={dimmed ? 0.2 : 0.95}
                  fill="none"
                  vectorEffect="non-scaling-stroke"
                />
              </g>
            );
          })}
        </svg>
        {peakInfo.hasData && hover === null && (
          <>
            <span
              aria-hidden="true"
              className="pointer-events-none absolute right-0 -translate-y-1/2 rounded-sm bg-strip/80 px-1 text-micro tabular-nums text-l4"
              style={{ top: `${(midY / H) * 100}%` }}
            >
              {fmtVal(peak / 2)}
            </span>
            {peakInfo.dayIdx >= 0 && peakInfo.agent && (
              <div
                className="pointer-events-none absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-strip"
                style={{
                  left: `${((peakInfo.dayIdx * stepX) / W) * 100}%`,
                  top: `${(PAD_TOP / H) * 100}%`,
                  backgroundColor: agentBrand(peakInfo.agent),
                }}
              />
            )}
          </>
        )}
        {hover !== null && hoverDay && (
          <>
            <div
              className="pointer-events-none absolute bottom-0 top-0 w-px bg-l3/40"
              style={{ left: `${hx}%` }}
            />
            {visibleSeries.map((s) => {
              const v = s.values[hover] ?? 0;
              if (v <= 0) return null;
              const yPct = ((baseY - (v / peak) * plotH) / H) * 100;
              return (
                <div
                  key={s.agent}
                  className="pointer-events-none absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-strip"
                  style={{ left: `${hx}%`, top: `${yPct}%`, backgroundColor: agentBrand(s.agent) }}
                />
              );
            })}
            <div
              className="pointer-events-none absolute top-0 z-10 min-w-[9.5rem] rounded-lg border border-field px-2.5 py-1.5 text-micro text-l2 ccode-float-surface"
              style={{
                left: `${Math.min(82, Math.max(18, hx))}%`,
                transform: "translateX(-50%)",
              }}
            >
              <div className="mb-1 flex items-center justify-between gap-3 font-medium text-l1 tabular-nums">
                <span>{hoverDay}</span>
                <span>{fmtVal(hoverTotal)}</span>
              </div>
              {hoverRows.length === 0 ? (
                <span className="text-l4">当日无记录</span>
              ) : (
                <div className="space-y-0.5">
                  {hoverRows.map((r) => (
                    <div key={r.agent} className="flex items-center justify-between gap-3 tabular-nums">
                      <span className="inline-flex items-center gap-1.5">
                        <span
                          className="h-2.5 w-0.5 shrink-0 rounded-full"
                          style={{ backgroundColor: agentBrand(r.agent) }}
                        />
                        <span>{agentLabel(r.agent)}</span>
                      </span>
                      <span className="text-l1">{fmtVal(r.value)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </div>
      <div className="relative mt-1.5 h-4 text-micro text-l3">
        {labels.map((l) => (
          <span
            key={l.index}
            className="absolute whitespace-nowrap tabular-nums"
            style={{
              left: `${(l.index / last) * 100}%`,
              transform:
                l.index === 0
                  ? "none"
                  : l.index === last
                    ? "translateX(-100%)"
                    : "translateX(-50%)",
            }}
          >
            {l.label}
          </span>
        ))}
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        {model.series.map((s) => {
          const isHidden = Boolean(hidden[s.agent]);
          const isFocused = focusedAgent === s.agent;
          return (
            <button
              key={s.agent}
              type="button"
              aria-pressed={!isHidden}
              onMouseEnter={() => {
                if (!isHidden) setFocusedAgent(s.agent);
              }}
              onMouseLeave={() => setFocusedAgent((cur) => (cur === s.agent ? null : cur))}
              onClick={() =>
                setHidden((prev) => {
                  const next = { ...prev, [s.agent]: !prev[s.agent] };
                  // 至少保留一条曲线可见
                  const anyLeft = model.series.some((x) => !next[x.agent]);
                  if (anyLeft && next[s.agent]) {
                    setFocusedAgent((cur) => (cur === s.agent ? null : cur));
                  }
                  return anyLeft ? next : prev;
                })
              }
              title={isHidden ? `显示 ${agentLabel(s.agent)}` : `点击隐藏，悬停高亮 ${agentLabel(s.agent)}`}
              className={`inline-flex h-6 items-center gap-1.5 rounded-md border px-2 text-micro tabular-nums transition-colors ${
                isHidden
                  ? "border-hairline opacity-40 hover:opacity-75"
                  : isFocused
                    ? "border-field bg-hover text-l1"
                    : "border-hairline bg-inset/60 text-l2 hover:bg-hover hover:text-l1"
              }`}
            >
              <span
                className="h-3 w-0.5 shrink-0 rounded-full"
                style={{ backgroundColor: agentBrand(s.agent) }}
                aria-hidden="true"
              />
              <AgentIcon agent={s.agent} label={agentLabel(s.agent)} size={12} />
              <span>{agentLabel(s.agent)}</span>
              <span className="text-l4">{fmtVal(s.total)}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** 余量 / 余额卡的收起钮（默认收起，记在本机） */
function QuotaFold({ open, onToggle, label }: { open: boolean; onToggle: () => void; label: string }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      aria-label={open ? `收起${label}` : `展开${label}`}
      className="-ml-1 flex size-6 shrink-0 items-center justify-center rounded-md text-l4 hover:bg-hover hover:text-l1"
    >
      <FoldMark open={open} />
    </button>
  );
}

type QuotaTone = "warn" | "err" | null;

/** 收起态的小圆环：与侧栏底部额度圆环保持同一颜色语言（正常态统一用 --color-ok-meter 绿，告警用琥珀/红） */
function QuotaRing({ pct, tone, label }: { pct: number; tone: QuotaTone; label: string }) {
  const r = 14;
  const c = 2 * Math.PI * r;
  const p = Math.min(100, Math.max(0, pct));
  return (
    <svg viewBox="0 0 36 36" role="img" aria-label={label} className="size-9 shrink-0 -rotate-90">
      <circle cx="18" cy="18" r={r} fill="none" strokeWidth="4" stroke="currentColor" className="text-l1/10" />
      {/* 0% 不画弧：圆头描边在长度 0 时也会点出一个点 */}
      {p > 0 && (
        <circle
          cx="18"
          cy="18"
          r={r}
          fill="none"
          strokeWidth="4"
          strokeLinecap="round"
          stroke="currentColor"
          strokeDasharray={`${(c * p) / 100} ${c}`}
          className={tone === "err" ? "text-err-text" : tone === "warn" ? "text-warn-text" : undefined}
          style={tone === null ? { color: "var(--color-ok-meter)" } : undefined}
        />
      )}
    </svg>
  );
}

/** 余量 / 余额卡收起时的一行：只给最要紧的几个数（订阅：5 小时 / 本周剩余；网关：当前余额），各带一个小圆环，点一下展开 */
/** 最近的会滚动的祖先（提示气泡随它滚动收起） */
function scrollParent(el: HTMLElement): Element | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY;
    if ((oy === "auto" || oy === "scroll") && p.scrollHeight > p.clientHeight) return p;
  }
  return null;
}

function QuotaSummary({
  items,
  empty,
  onOpen,
  inactive,
}: {
  items: { label: string; value: string; tone: QuotaTone; ring: { pct: number; tone: QuotaTone; label: string } | null }[];
  empty: string;
  onOpen: () => void;
  inactive?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={inactive ? undefined : onOpen}
      tabIndex={inactive ? -1 : undefined}
      aria-hidden={inactive || undefined}
      className={`flex w-full flex-wrap items-center gap-x-8 gap-y-3 rounded-md text-left ${inactive ? "pointer-events-none" : ""}`}
      title={inactive ? undefined : "展开看详情"}
    >
      {items.length === 0 ? (
        <span className="text-sm text-l3">{empty}</span>
      ) : (
        items.map((it) => (
          <span key={it.label} className="flex min-w-0 items-center gap-2.5">
            {it.ring && <QuotaRing {...it.ring} />}
            <span className="flex min-w-0 flex-col">
              <span className="truncate text-xs text-l3">{it.label}</span>
              <span
                className={`text-lg font-semibold leading-6 tabular-nums ${
                  it.tone === "err" ? "text-err-text" : it.tone === "warn" ? "text-warn-text" : "text-l1"
                }`}
              >
                {it.value}
              </span>
            </span>
          </span>
        ))
      )}
    </button>
  );
}

/** 多账号紧凑切号控件（`< 1 / 5 >`）：收起态贴摘要行右侧、展开态进卡头，不占底部额外高度 */
function QuotaPager({
  count,
  activeIdx,
  labels,
  onPrev,
  onNext,
}: {
  count: number;
  activeIdx: number;
  labels: string[];
  onPrev: () => void;
  onNext: () => void;
}) {
  if (count <= 1) return null;
  const prevLabel = activeIdx > 0 ? labels[activeIdx - 1] : null;
  const nextLabel = activeIdx < count - 1 ? labels[activeIdx + 1] : null;
  return (
    <div className="flex shrink-0 items-center gap-0.5 text-micro tabular-nums text-l4">
      <button
        type="button"
        disabled={activeIdx <= 0}
        onClick={onPrev}
        aria-label={prevLabel ? `上一项：${prevLabel}` : "上一项"}
        title={prevLabel ? `上一项（${prevLabel}）` : "已是第一项"}
        className="flex h-6 w-6 items-center justify-center rounded-sm text-l3 transition-colors hover:bg-hover hover:text-l1 disabled:pointer-events-none disabled:opacity-30"
      >
        <ChevronLeft aria-hidden="true" className="h-3.5 w-3.5" />
      </button>
      <span className="min-w-[2.25rem] text-center">
        {activeIdx + 1} / {count}
      </span>
      <button
        type="button"
        disabled={activeIdx >= count - 1}
        onClick={onNext}
        aria-label={nextLabel ? `下一项：${nextLabel}` : "下一项"}
        title={nextLabel ? `下一项（${nextLabel}）` : "已是最后一项"}
        className="flex h-6 w-6 items-center justify-center rounded-sm text-l3 transition-colors hover:bg-hover hover:text-l1 disabled:pointer-events-none disabled:opacity-30"
      >
        <ChevronRight aria-hidden="true" className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

interface QuotaOrderItem {
  id: string;
  label: string;
  hint?: string | null;
  icon?: ReactNode;
  checked: boolean;
}

/** 订阅余量 / 网关余额共用：显示筛选与轮播排序面板，采用中性行 + 全站 Toggle 开关与排序钮 */
function QuotaOrderPanel({
  title,
  items,
  hasCustom,
  onToggle,
  onMove,
  onReset,
  onDone,
}: {
  title: string;
  items: QuotaOrderItem[];
  hasCustom: boolean;
  onToggle: (id: string) => void;
  onMove: (id: string, dir: -1 | 1) => void;
  onReset: () => void;
  onDone: () => void;
}) {
  const visibleCount = items.reduce((n, it) => n + (it.checked ? 1 : 0), 0);
  return (
    <div className="mt-3 rounded-lg border border-hairline bg-inset p-2.5 text-xs">
      <div className="mb-2 flex items-center justify-between gap-2 border-b border-hairline pb-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-medium text-l2">{title}</span>
          <span className="shrink-0 rounded-full bg-hover px-1.5 py-px text-micro tabular-nums text-l3">
            {visibleCount} / {items.length}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {hasCustom && (
            <button
              type="button"
              className="inline-flex h-6 items-center rounded-md px-2 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
              onClick={onReset}
            >
              恢复默认
            </button>
          )}
          <button
            type="button"
            className="inline-flex h-6 items-center rounded-md border border-hairline bg-raised px-2.5 text-micro font-medium text-l1 transition-colors hover:bg-seg-sel"
            onClick={onDone}
          >
            完成
          </button>
        </div>
      </div>
      <ul className="space-y-0.5">
        {items.map((item, idx) => {
          const isLastVisible = item.checked && visibleCount <= 1;
          return (
            <li
              key={item.id}
              className="flex items-center gap-2 rounded-md px-2 py-1.5 transition-colors hover:bg-hover"
            >
              <div
                className={`flex min-w-0 flex-1 items-center gap-2 transition-opacity ${
                  item.checked ? "opacity-100" : "opacity-50"
                }`}
                title={item.hint ? `${item.label}（${item.hint}）` : item.label}
              >
                {item.icon && (
                  <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                    {item.icon}
                  </span>
                )}
                <span className="min-w-0 flex-1 truncate">
                  <span className={item.checked ? "font-medium text-l1" : "text-l3"}>
                    {item.label}
                  </span>
                  {item.hint ? (
                    <span className="ml-1.5 text-micro text-l4">{item.hint}</span>
                  ) : null}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Toggle
                  label={`在卡片中显示 ${item.label}`}
                  checked={item.checked}
                  disabled={isLastVisible}
                  title={
                    isLastVisible
                      ? "至少保留一项显示"
                      : item.checked
                        ? "关闭以隐藏"
                        : "开启以显示"
                  }
                  onChange={() => {
                    if (isLastVisible) return;
                    onToggle(item.id);
                  }}
                />
                <div className="flex items-center gap-0.5 border-l border-hairline pl-1.5">
                  <button
                    type="button"
                    disabled={idx === 0}
                    className="flex h-6 w-6 items-center justify-center rounded-md text-l3 transition-colors hover:bg-raised hover:text-l1 disabled:pointer-events-none disabled:opacity-25"
                    aria-label={`上移 ${item.label}`}
                    title="上移"
                    onClick={() => onMove(item.id, -1)}
                  >
                    <ArrowUp aria-hidden="true" className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={idx === items.length - 1}
                    className="flex h-6 w-6 items-center justify-center rounded-md text-l3 transition-colors hover:bg-raised hover:text-l1 disabled:pointer-events-none disabled:opacity-25"
                    aria-label={`下移 ${item.label}`}
                    title="下移"
                    onClick={() => onMove(item.id, 1)}
                  >
                    <ArrowDown aria-hidden="true" className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const PLAN_CACHE_KEY = "ccode.stats.planRowsCache";
const WALLET_CACHE_KEY = "ccode.stats.walletRowsCache";
const OFFICIAL_QUOTA_AGENTS = new Set(["claude-code", "codex", "grok", "kimi", "agy"]);

/** 首屏秒出：优先读进程内 store，其次回落上次落盘快照（仅含余量数值，不含任何凭据） */
function loadCachedPlanRows(): PlanQuotaDto[] {
  const mem = useAppStore.getState().planQuotaRows;
  if (mem.length > 0) return mem;
  try {
    const raw = safeLocalGet(PLAN_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((r): r is PlanQuotaDto => Boolean(r && typeof r === "object" && typeof r.gatewayId === "string"))
      .map((r) => ({ ...r, fromCache: true }));
  } catch {
    return [];
  }
}

function saveCachedPlanRows(rows: PlanQuotaDto[]) {
  if (rows.length === 0) safeLocalRemove(PLAN_CACHE_KEY);
  else safeLocalSet(PLAN_CACHE_KEY, JSON.stringify(rows));
}

function loadCachedWalletRows(): GatewayBalanceDto[] {
  const mem = useAppStore.getState().walletBalanceRows;
  if (mem.length > 0) return mem;
  try {
    const raw = safeLocalGet(WALLET_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((r): r is GatewayBalanceDto => Boolean(r && typeof r === "object" && typeof r.gatewayId === "string"))
      .map((r) => ({ ...r, fromCache: true }));
  } catch {
    return [];
  }
}

function saveCachedWalletRows(rows: GatewayBalanceDto[]) {
  if (rows.length === 0) safeLocalRemove(WALLET_CACHE_KEY);
  else safeLocalSet(WALLET_CACHE_KEY, JSON.stringify(rows));
}

interface PlanQuotaCardProps {
  visible: boolean;
  open: boolean;
  onToggleOpen: () => void;
  rows: PlanQuotaDto[];
  loading: boolean;
  usingKey: string | null;
  error: string | null;
  onRefresh: () => void;
  onUseResetCard: (row: PlanQuotaDto, type: "five_hour" | "weekly" | "general") => void;
  onOpenConsole: (url: string) => void;
}

/** 独立 memo 化的订阅余量卡：将 active / swipe 状态关在卡片内部，左右滑切不再牵连整页图表与热力图重绘 */
const PlanQuotaCard = memo(function PlanQuotaCard({
  visible,
  open: planOpen,
  onToggleOpen,
  rows,
  loading,
  usingKey,
  error,
  onRefresh,
  onUseResetCard,
  onOpenConsole,
}: PlanQuotaCardProps) {
  const [planActive, setPlanActive] = useState<string | null>(null);
  const [planPrefs, setPlanPrefs] = useState<QuotaDisplayPrefs>(() =>
    loadQuotaDisplayPrefs("ccode.stats.planPrefs"),
  );
  const [planFilterOpen, setPlanFilterOpen] = useState(false);
  const summaryRef = useRef<HTMLDivElement>(null);
  const closePlanTip = useRef<(() => void) | null>(null);

  const planRowsVisible = useMemo(
    () => applyQuotaDisplayPrefs(rows, (r) => r.gatewayId, planPrefs),
    [rows, planPrefs],
  );
  const planIds = useMemo(() => planRowsVisible.map((r) => r.gatewayId), [planRowsVisible]);

  const updatePlanPrefs = useCallback((next: QuotaDisplayPrefs) => {
    setPlanPrefs(next);
    saveQuotaDisplayPrefs("ccode.stats.planPrefs", next);
  }, []);

  const togglePlanOpen = useCallback(() => {
    if (planOpen) setPlanFilterOpen(false);
    onToggleOpen();
  }, [planOpen, onToggleOpen]);

  const onSwiped = useCallback(() => {
    markCoachTipSeen("planSwipe");
    closePlanTip.current?.();
  }, []);

  const planSwipe = useQuotaSwipe({
    ids: planIds,
    active: planActive,
    disabled: planOpen,
    onChange: setPlanActive,
    onSwiped,
  });

  const onPlanSummaryOpen = useCallback(() => {
    if (planSwipe.swallowClick()) return;
    togglePlanOpen();
  }, [planSwipe, togglePlanOpen]);

  const planTipKey = planIds.join("|");
  useEffect(() => {
    if (!visible || planOpen || planRowsVisible.length < 2 || !canShowCoachTip("planSwipe")) return;
    const timer = setTimeout(() => {
      const el = summaryRef.current;
      if (!el || !canShowCoachTip("planSwipe")) return;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.bottom < 0 || r.top > window.innerHeight) return;
      const names = [...new Set(planRowsVisible.map((row) => planProviderLabel(row.provider)))].join("、");
      markCoachTipShown("planSwipe");
      closePlanTip.current = showFloatingCoach({
        anchor: { left: r.left, top: r.top, right: r.left + Math.min(r.width, 160), bottom: r.bottom },
        place: "below",
        title: "可以左右滑动",
        body: `在这张卡上两指左右轻扫（或按住拖），在 ${names} 之间切换；也可点右侧切换按钮切号。`,
        actions: [{ label: "知道了", onClick: () => {} }],
        scrollRoot: scrollParent(el),
      });
    }, 700);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, planOpen, planTipKey]);
  useEffect(() => () => closePlanTip.current?.(), []);

  const providerCounts = useMemo(
    () =>
      planRowsVisible.reduce<Record<string, number>>(
        (acc, r) => ({ ...acc, [r.provider]: (acc[r.provider] ?? 0) + 1 }),
        {},
      ),
    [planRowsVisible],
  );
  const allProviderCounts = useMemo(
    () =>
      rows.reduce<Record<string, number>>(
        (acc, r) => ({ ...acc, [r.provider]: (acc[r.provider] ?? 0) + 1 }),
        {},
      ),
    [rows],
  );
  const orderedAllPlanRows = useMemo(
    () =>
      applyQuotaDisplayPrefs(rows, (r) => r.gatewayId, {
        hiddenIds: [],
        orderIds: planPrefs.orderIds,
      }),
    [rows, planPrefs.orderIds],
  );

  if (rows.length === 0) {
    return (
      <section
        ref={planSwipe.containerRef}
        className="ccode-well ccode-card flex flex-col overflow-hidden overscroll-x-contain p-4"
        aria-label="订阅余量"
      >
        <div className="flex min-h-8 items-center gap-2">
          <h2 className="text-base font-medium text-l1">订阅余量</h2>
          <button
            type="button"
            className="ml-auto flex h-6 w-6 items-center justify-center rounded-sm text-l3 hover:bg-hover hover:text-l1 disabled:opacity-50"
            disabled={loading}
            title="强制重查"
            onClick={onRefresh}
          >
            <RefreshCw aria-hidden="true" className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
        {error && (
          <InlineNotice tone="err" className="mt-2">{error}</InlineNotice>
        )}
        <div className="mt-3 space-y-2">
          <div className="h-3 w-3/4 animate-pulse rounded bg-l4/50" />
          <div className="h-3 w-2/3 animate-pulse rounded bg-l4/50" />
        </div>
      </section>
    );
  }

  const row = planRowsVisible[planSwipe.activeIdx] ?? planRowsVisible[0];
  const dataAt = planQuotaDataAt(row.queriedAt, row.fromCache);
  const now = Date.now();
  const windows = planWindowsByTightness(row.windows);
  const sameProviderCount = providerCounts[row.provider] ?? 1;
  const hasProviderIcon =
    row.provider === "agy" || Boolean(vendorForPlanProvider(row.provider));
  const capsuleLabel = planCapsuleLabel(row, sameProviderCount, hasProviderIcon);
  const capsuleTitle = [
    planTabLabel(row, sameProviderCount),
    row.planLevel,
    row.accountHint,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <section
      ref={planSwipe.containerRef}
      className="ccode-well ccode-card flex flex-col overflow-hidden overscroll-x-contain p-4"
      aria-label="订阅余量"
    >
      {/* 卡头恒一行，把服务商与等级收进紧凑身份胶囊，时间戳窄屏收进重查悬浮提示 */}
      <div className="flex min-h-8 items-center gap-2">
        <QuotaFold open={planOpen} onToggle={togglePlanOpen} label="订阅余量" />
        <h2 className="shrink-0 text-base font-medium text-l1">订阅余量</h2>
        <span
          className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-hairline bg-inset px-2 py-0.5 text-xs text-l2"
          title={capsuleTitle || undefined}
        >
          {row.provider === "agy" ? (
            <AgentIcon agent="agy" label="Antigravity" size={14} />
          ) : (
            vendorForPlanProvider(row.provider) && (
              <VendorIcon
                vendor={vendorForPlanProvider(row.provider)}
                name={planProviderLabel(row.provider)}
                className="h-3.5 w-3.5 shrink-0"
              />
            )
          )}
          <span className="truncate">{capsuleLabel}</span>
          {planLevelLabel(row.planLevel) && (
            <span className="shrink-0 font-medium text-l3">· {planLevelLabel(row.planLevel)}</span>
          )}
        </span>
        {dataAt && <span className="hidden shrink-0 whitespace-nowrap text-micro text-l4 sm:inline">{dataAt}</span>}
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          {planOpen && planRowsVisible.length > 1 && (
            <QuotaPager
              count={planRowsVisible.length}
              activeIdx={planSwipe.activeIdx}
              labels={planRowsVisible.map((r) => planTabLabel(r, providerCounts[r.provider] ?? 1))}
              onPrev={() => planSwipe.go(-1)}
              onNext={() => planSwipe.go(1)}
            />
          )}
          {planOpen && rows.length > 1 && (
            <button
              type="button"
              className={`flex h-6 w-6 items-center justify-center rounded-sm transition-colors hover:bg-hover hover:text-l1 ${planFilterOpen ? "bg-seg-sel text-l1" : "text-l3"}`}
              aria-pressed={planFilterOpen}
              title="筛选和调整账号显示顺序"
              onClick={() => setPlanFilterOpen((v) => !v)}
            >
              <SlidersHorizontal aria-hidden="true" className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            className="flex h-6 w-6 items-center justify-center rounded-sm text-l3 hover:bg-hover hover:text-l1 disabled:opacity-50"
            disabled={loading}
            title={dataAt ? `强制重查（${dataAt}）` : "强制重查"}
            onClick={onRefresh}
          >
            <RefreshCw aria-hidden="true" className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
          {Boolean(row.consoleUrl) && (
            <button
              type="button"
              className={ghostActionClass}
              onClick={() => onOpenConsole(row.consoleUrl)}
              title="在系统浏览器打开这家平台的控制台"
            >
              去控制台 ↗
            </button>
          )}
        </div>
      </div>
      {error && (
        <InlineNotice tone="err" className="mt-2">{error}</InlineNotice>
      )}
      {/* 收起时只看各窗剩余（5 小时 / 本周…），多家时 GPU 连续轨道左右滑动切换、右侧同排轻切钮；
          展开后卡头切号，不再铺多行供应商标签栏 */}
      {!planOpen ? (
        <div className="mt-3 flex items-center gap-3">
          <div
            ref={summaryRef}
            className="min-w-0 flex-1 overflow-hidden select-none touch-pan-y"
            {...planSwipe.areaHandlers}
            tabIndex={planRowsVisible.length > 1 ? 0 : undefined}
            title={planRowsVisible.length > 1 ? `左右滑动切换（${planSwipe.activeIdx + 1} / ${planRowsVisible.length}）` : undefined}
          >
            <div ref={planSwipe.trackRef} className="flex items-start will-change-transform">
              {planRowsVisible.map((item, idx) => (
                <div key={item.gatewayId} className="w-full shrink-0">
                  <QuotaSummary
                    inactive={idx !== planSwipe.activeIdx}
                    items={item.windows.map((w) => {
                      const remainPct = planRemainingPercent(w.usedPercent);
                      const shownPct = Math.round(remainPct);
                      const tone: QuotaTone = w.usedPercent >= 90 ? "err" : w.usedPercent >= 70 ? "warn" : null;
                      const label = planWindowCaption(w.window);
                      return {
                        label,
                        value: `${shownPct}%`,
                        tone,
                        ring: { pct: remainPct, tone, label: `${label} ${shownPct}%` },
                      };
                    })}
                    empty={!item.ok ? (item.note ?? item.error ?? "暂无数据") : "暂无数据"}
                    onOpen={onPlanSummaryOpen}
                  />
                </div>
              ))}
            </div>
          </div>
          <QuotaPager
            count={planRowsVisible.length}
            activeIdx={planSwipe.activeIdx}
            labels={planRowsVisible.map((r) => planTabLabel(r, providerCounts[r.provider] ?? 1))}
            onPrev={() => planSwipe.go(-1)}
            onNext={() => planSwipe.go(1)}
          />
        </div>
      ) : (
        <>
          {planFilterOpen && rows.length > 1 && (
            <QuotaOrderPanel
              title="轮播显示与排序"
              hasCustom={
                planPrefs.orderIds.length > 0 ||
                planPrefs.hiddenIds.some((id) => rows.some((r) => r.gatewayId === id))
              }
              items={orderedAllPlanRows.map((item) => {
                const vendor = vendorForPlanProvider(item.provider);
                const icon =
                  item.provider === "agy" ? (
                    <AgentIcon agent="agy" label="Antigravity" size={14} />
                  ) : vendor ? (
                    <VendorIcon
                      vendor={vendor}
                      name={planProviderLabel(item.provider)}
                      className="h-3.5 w-3.5 shrink-0"
                    />
                  ) : null;
                return {
                  id: item.gatewayId,
                  label: planTabLabel(item, allProviderCounts[item.provider] ?? 1),
                  hint: item.accountHint,
                  icon,
                  checked: !planPrefs.hiddenIds.includes(item.gatewayId),
                };
              })}
              onToggle={(id) => updatePlanPrefs(toggleQuotaHidden(planPrefs, id))}
              onMove={(id, dir) =>
                updatePlanPrefs(
                  moveQuotaOrder(
                    planPrefs,
                    orderedAllPlanRows.map((x) => x.gatewayId),
                    id,
                    dir,
                  ),
                )
              }
              onReset={() => updatePlanPrefs(EMPTY_QUOTA_PREFS)}
              onDone={() => setPlanFilterOpen(false)}
            />
          )}
          <div key={row.gatewayId} className="mt-3">
            {row.accountHint && (
              <div className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-micro text-l4">
                <span className="truncate">{row.accountHint}</span>
              </div>
            )}
            {row.note && !row.ok && <p className="text-xs text-l3">{row.note}</p>}
            {row.error && !row.ok && (
              <p className="text-xs text-err-text">{row.error}</p>
            )}
            <div className="space-y-3">
              {windows.map((w, i) => (
                <PlanWindowBlock
                  key={w.window}
                  win={w}
                  now={now}
                  primary={i === 0}
                  lastReset={
                    w.window === "weekly"
                      ? row.resetCards.lastWeekResetAt
                      : w.window === "five_hour"
                        ? row.resetCards.lastFiveHourResetAt
                        : null
                  }
                />
              ))}
            </div>
            {row.resetCardsSupported && row.resetCards.ok && (
              row.resetCards.fiveHour + row.resetCards.weekly + row.resetCards.general === 0 ? (
                <p className="mt-5 text-xs text-l3">重置卡无可用（已用完或套餐不含）</p>
              ) : (
                <div
                  className="mt-5 grid gap-x-6 gap-y-3"
                  style={{
                    gridTemplateColumns:
                      "repeat(auto-fit, minmax(min(16rem, 100%), 1fr))",
                  }}
                >
                  {(row.resetCards.general > 0
                    ? [
                        // Codex：一张卡重置当下卡住你的窗口；只在被限额卡住时能用
                        {
                          key: "general" as const,
                          label: "重置卡",
                          count: row.resetCards.general,
                          expiresAt: row.resetCards.generalExpiresAt,
                        },
                      ]
                    : [
                        {
                          key: "five_hour" as const,
                          label: "5 小时重置卡",
                          count: row.resetCards.fiveHour,
                          expiresAt: row.resetCards.fiveHourExpiresAt,
                        },
                        {
                          key: "weekly" as const,
                          label: "周重置卡",
                          count: row.resetCards.weekly,
                          expiresAt: row.resetCards.weeklyExpiresAt,
                        },
                      ]
                  ).map((c) => {
                    const soon = resetCardExpiryNote(c.expiresAt, now);
                    const general = c.key === "general";
                    const blocked = general && row.resetCards.generalApplicable === 0;
                    const idle = !general && planWindowUnused(row.windows, c.key);
                    const highlight = general
                      ? (row.resetCards.generalApplicable ?? 0) > 0
                      : planResetCardHighlight(row.windows, c.key);
                    const cardTitle = [
                      soon?.title,
                      idle
                        ? `${planWindowLabel(c.key)}窗口一点没用（0%），现在用卡不会腾出任何额度`
                        : null,
                      blocked ? "额度还没被卡住，Codex 现在不让用重置卡；用满被限额后再点" : null,
                    ]
                      .filter(Boolean)
                      .join(" · ");
                    return (
                      <div
                        key={c.key}
                        className="flex items-center gap-3"
                        title={cardTitle || undefined}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="text-xs text-l2">{c.label}</span>
                            <span className="rounded-sm bg-hover px-1 py-px text-micro tabular-nums text-l3">
                              ×{c.count}
                            </span>
                          </div>
                          {c.count > 0 && (
                            <span
                              className={`tabular-nums text-micro ${soon?.urgent ? "text-warn-text" : "text-l4"}`}
                            >
                              {soon?.text ?? "无期限数据"}
                            </span>
                          )}
                        </div>
                        {c.count > 0 && (
                          <button
                            type="button"
                            className={
                              highlight
                                ? compactPrimaryActionClass
                                : `${ghostActionClass} h-7 border border-field px-2 text-l2`
                            }
                            disabled={usingKey != null || blocked}
                            onClick={() => onUseResetCard(row, c.key)}
                          >
                            {usingKey === row.gatewayId + c.key
                              ? "使用中…"
                              : blocked
                                ? "卡住后可用"
                                : "用一张"}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )
            )}
            {row.resetCardsSupported && !row.resetCards.ok && row.resetCards.error && (
              <p className="mt-5 text-micro text-l4" title={row.resetCards.error}>
                重置卡查询失败
              </p>
            )}
          </div>
        </>
      )}
    </section>
  );
});

interface WalletBalanceCardProps {
  open: boolean;
  onToggleOpen: () => void;
  rows: GatewayBalanceDto[];
  gateways: Gateway[];
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
  onOpenWallet: (origin: string) => void;
}

/** 独立 memo 化的网关余额卡：滑切与隐私遮盖局部更新，不牵连主统计页 */
const WalletBalanceCard = memo(function WalletBalanceCard({
  open: walletOpen,
  onToggleOpen,
  rows,
  gateways,
  loading,
  error,
  onRefresh,
  onOpenWallet,
}: WalletBalanceCardProps) {
  const [walletActive, setWalletActive] = useState<string | null>(null);
  const [walletPrefs, setWalletPrefs] = useState<QuotaDisplayPrefs>(() =>
    loadQuotaDisplayPrefs("ccode.stats.walletPrefs"),
  );
  const [walletFilterOpen, setWalletFilterOpen] = useState(false);
  const walletBudgets = useSyncExternalStore(
    subscribeWalletBudgets,
    getWalletBudgetsSnapshot,
    getWalletBudgetsSnapshot,
  );
  const [hideQuota, setHideQuota] = useState(
    () => safeLocalGet("ccode.stats.hideQuota") === "1",
  );

  const updateWalletPrefs = useCallback((next: QuotaDisplayPrefs) => {
    setWalletPrefs(next);
    saveQuotaDisplayPrefs("ccode.stats.walletPrefs", next);
  }, []);

  const toggleWalletOpen = useCallback(() => {
    if (walletOpen) setWalletFilterOpen(false);
    onToggleOpen();
  }, [walletOpen, onToggleOpen]);

  const toggleHideQuota = useCallback(() => {
    setHideQuota((v) => {
      const next = !v;
      safeLocalSet("ccode.stats.hideQuota", next ? "1" : "0");
      return next;
    });
  }, []);

  const walletGroups = useMemo(() => groupWalletAccounts(rows), [rows]);
  const walletGroupsVisible = useMemo(
    () => applyQuotaDisplayPrefs(walletGroups, (g) => g.key, walletPrefs),
    [walletGroups, walletPrefs],
  );
  const walletIds = useMemo(() => walletGroupsVisible.map((g) => g.key), [walletGroupsVisible]);

  const walletSwipe = useQuotaSwipe({
    ids: walletIds,
    active: walletActive,
    disabled: walletOpen,
    onChange: setWalletActive,
  });

  const onWalletSummaryOpen = useCallback(() => {
    if (walletSwipe.swallowClick()) return;
    toggleWalletOpen();
  }, [walletSwipe, toggleWalletOpen]);

  const orderedAllWallets = useMemo(
    () =>
      applyQuotaDisplayPrefs(walletGroups, (g) => g.key, {
        hiddenIds: [],
        orderIds: walletPrefs.orderIds,
      }),
    [walletGroups, walletPrefs.orderIds],
  );

  if (walletGroups.length === 0) {
    return (
      <section
        ref={walletSwipe.containerRef}
        className="ccode-well ccode-card flex flex-col overflow-hidden overscroll-x-contain p-4"
        aria-label="网关余额"
      >
        <div className="flex min-h-8 items-center gap-2">
          <h2 className="text-base font-medium text-l1">网关余额</h2>
          <div className="ml-auto flex items-center gap-0.5">
            <button
              type="button"
              className="flex h-6 w-6 items-center justify-center rounded-sm text-l3 hover:bg-hover hover:text-l1"
              title={hideQuota ? "显示额度" : "隐藏额度"}
              onClick={toggleHideQuota}
            >
              {hideQuota ? (
                <Eye aria-hidden="true" className="h-3.5 w-3.5" />
              ) : (
                <EyeOff aria-hidden="true" className="h-3.5 w-3.5" />
              )}
            </button>
            <button
              type="button"
              className="flex h-6 w-6 items-center justify-center rounded-sm text-l3 hover:bg-hover hover:text-l1 disabled:opacity-50"
              disabled={loading}
              title="强制重查"
              onClick={onRefresh}
            >
              <RefreshCw aria-hidden="true" className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </button>
          </div>
        </div>
        {error && (
          <InlineNotice tone="err" className="mt-2">{error}</InlineNotice>
        )}
        <div className="mt-3 space-y-2">
          <div className="h-3 w-3/4 animate-pulse rounded bg-l4/50" />
          <div className="h-3 w-2/3 animate-pulse rounded bg-l4/50" />
        </div>
      </section>
    );
  }

  const group = walletGroupsVisible[walletSwipe.activeIdx] ?? walletGroupsVisible[0];
  const row = group.head;
  const dataAt = planQuotaDataAt(row.queriedAt, row.fromCache);
  const usedPct = walletUsedPercent(row.used, row.total);
  const rowRingUsedPct =
    row.source !== "wallet" && !row.unlimited && usedPct != null ? Math.round(usedPct) : null;
  const rowBudgetKey = walletBudgetKey(row);
  const rowBudget = walletBudgets[rowBudgetKey] ?? null;
  const rowMeter = resolveWalletMeter({
    row,
    budget: rowBudget,
    ringUsedPct: rowRingUsedPct,
    usedPct,
  });
  const hasAmount = row.remaining != null || row.total != null;
  const amount = splitBalanceAmount(row.remaining ?? row.total ?? NaN, row.currency);
  const balanceBar = walletBalanceBar(row.used, row.total);
  const walletAbs =
    row.used != null && row.total != null
      ? hideQuota
        ? `${formatBalanceAmountMasked(row.currency)} / ${formatBalanceAmountMasked(row.currency)}`
        : `${formatBalanceAmount(row.used, row.currency)} / ${formatBalanceAmount(row.total, row.currency)}`
      : null;
  const multi = group.members.length > 1;
  const expiringSoon = group.members.filter((m) =>
    walletExpirySoon(m.expiresAt, Date.now()),
  );
  const hintOf = (id: string) =>
    gateways.find((g) => g.id === id)?.keyHint ?? null;

  return (
    <section
      ref={walletSwipe.containerRef}
      className="ccode-well ccode-card flex flex-col overflow-hidden overscroll-x-contain p-4"
      aria-label="网关余额"
    >
      {/* 卡头恒一行：站点名可截断，其余不缩 */}
      <div className="flex min-h-8 items-center gap-2">
        <QuotaFold open={walletOpen} onToggle={toggleWalletOpen} label="网关余额" />
        <h2 className="shrink-0 text-base font-medium text-l1">网关余额</h2>
        <span
          className="min-w-0 truncate text-xs text-l2"
          title={`${walletAccountTitle(group)} · ${walletKindLabel(row.kind)}`}
        >
          {walletAccountTitle(group)}
        </span>
        {dataAt && <span className="shrink-0 whitespace-nowrap text-micro text-l4">{dataAt}</span>}
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          {walletOpen && walletGroupsVisible.length > 1 && (
            <QuotaPager
              count={walletGroupsVisible.length}
              activeIdx={walletSwipe.activeIdx}
              labels={walletGroupsVisible.map((g) => walletAccountTitle(g, true))}
              onPrev={() => walletSwipe.go(-1)}
              onNext={() => walletSwipe.go(1)}
            />
          )}
          {walletOpen && walletGroups.length > 1 && (
            <button
              type="button"
              className={`flex h-6 w-6 items-center justify-center rounded-sm transition-colors hover:bg-hover hover:text-l1 ${walletFilterOpen ? "bg-seg-sel text-l1" : "text-l3"}`}
              aria-pressed={walletFilterOpen}
              title="筛选和调整账户显示顺序"
              onClick={() => setWalletFilterOpen((v) => !v)}
            >
              <SlidersHorizontal aria-hidden="true" className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            className="flex h-6 w-6 items-center justify-center rounded-sm text-l3 hover:bg-hover hover:text-l1"
            title={hideQuota ? "显示额度" : "隐藏额度"}
            onClick={toggleHideQuota}
          >
            {hideQuota ? (
              <Eye aria-hidden="true" className="h-3.5 w-3.5" />
            ) : (
              <EyeOff aria-hidden="true" className="h-3.5 w-3.5" />
            )}
          </button>
          <button
            type="button"
            className="flex h-6 w-6 items-center justify-center rounded-sm text-l3 hover:bg-hover hover:text-l1 disabled:opacity-50"
            disabled={loading}
            title="强制重查"
            onClick={onRefresh}
          >
            <RefreshCw aria-hidden="true" className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
          <button
            type="button"
            className={ghostActionClass}
            onClick={() => onOpenWallet(row.origin)}
            title="在系统浏览器打开这个网关的钱包页"
          >
            去钱包 ↗
          </button>
        </div>
      </div>
      {error && (
        <InlineNotice tone="err" className="mt-2">{error}</InlineNotice>
      )}
      {!walletOpen ? (
        <div className="mt-3 flex items-center gap-3">
          <div
            className="min-w-0 flex-1 overflow-hidden select-none touch-pan-y"
            {...walletSwipe.areaHandlers}
            tabIndex={walletGroupsVisible.length > 1 ? 0 : undefined}
            title={walletGroupsVisible.length > 1 ? `左右滑动切换（${walletSwipe.activeIdx + 1} / ${walletGroupsVisible.length}）` : undefined}
          >
            <div ref={walletSwipe.trackRef} className="flex items-start will-change-transform">
              {walletGroupsVisible.map((g, idx) => {
                const gUsedPct = walletUsedPercent(g.head.used, g.head.total);
                const gRingUsedPct =
                  g.head.source !== "wallet" && !g.head.unlimited && gUsedPct != null
                    ? Math.round(gUsedPct)
                    : null;
                const gBudget = walletBudgets[walletBudgetKey(g.head)] ?? null;
                const gMeter = resolveWalletMeter({
                  row: g.head,
                  budget: gBudget,
                  ringUsedPct: gRingUsedPct,
                  usedPct: gUsedPct,
                });
                const gTone: QuotaTone =
                  gMeter.tone === "danger" ? "err" : gMeter.tone === "warn" ? "warn" : null;
                const gBaseLabel = walletAmountCaption(g.head.source);
                const gLabel =
                  gMeter.mode === "budget" || gMeter.mode === "ratio"
                    ? `${gBaseLabel} · ${gMeter.remainPct}%`
                    : gMeter.mode === "balance"
                      ? `${gBaseLabel} · ${gMeter.statusWord}`
                      : gBaseLabel;
                return (
                  <div key={g.key} className="w-full shrink-0">
                    <QuotaSummary
                      inactive={idx !== walletSwipe.activeIdx}
                      items={[
                        {
                          label: gLabel,
                          ring: {
                            pct: gMeter.remainPct ?? 100,
                            tone: gTone,
                            label:
                              gMeter.mode === "budget"
                                ? `${gBaseLabel}：按自设参考满额剩余 ${gMeter.remainPct}%`
                                : gMeter.mode === "ratio"
                                  ? `${gBaseLabel}：剩余 ${gMeter.remainPct}%`
                                  : gLabel,
                          },
                          value: hideQuota
                            ? formatBalanceAmountMasked(g.head.currency)
                            : g.head.remaining != null || g.head.total != null
                              ? formatBalanceAmount(g.head.remaining ?? g.head.total ?? NaN, g.head.currency)
                              : g.head.tokenUnlimited || g.head.unlimited
                                ? "不限"
                                : "—",
                          tone: null,
                        },
                      ]}
                      empty="暂无数据"
                      onOpen={onWalletSummaryOpen}
                    />
                  </div>
                );
              })}
            </div>
          </div>
          <QuotaPager
            count={walletGroupsVisible.length}
            activeIdx={walletSwipe.activeIdx}
            labels={walletGroupsVisible.map((g) => walletAccountTitle(g, true))}
            onPrev={() => walletSwipe.go(-1)}
            onNext={() => walletSwipe.go(1)}
          />
        </div>
      ) : (
        <>
          {walletFilterOpen && walletGroups.length > 1 && (
            <QuotaOrderPanel
              title="账户显示与排序"
              hasCustom={
                walletPrefs.orderIds.length > 0 ||
                walletPrefs.hiddenIds.some((id) => walletGroups.some((g) => g.key === id))
              }
              items={orderedAllWallets.map((item) => ({
                id: item.key,
                label: walletAccountTitle(item, true),
                checked: !walletPrefs.hiddenIds.includes(item.key),
              }))}
              onToggle={(id) => updateWalletPrefs(toggleQuotaHidden(walletPrefs, id))}
              onMove={(id, dir) =>
                updateWalletPrefs(
                  moveQuotaOrder(
                    walletPrefs,
                    orderedAllWallets.map((x) => x.key),
                    id,
                    dir,
                  ),
                )
              }
              onReset={() => updateWalletPrefs(EMPTY_QUOTA_PREFS)}
              onDone={() => setWalletFilterOpen(false)}
            />
          )}
          <div key={group.key} className="mt-3">
            {row.error && (
              <p className={`text-xs ${row.ok ? "text-l4" : "text-err-text"}`}>
                {row.error}
              </p>
            )}
            <div className="text-xs font-medium tracking-wider text-l3">
              {walletAmountCaption(row.source)}
            </div>
            <div className="mt-0.5 flex items-baseline gap-2">
              <div className="text-2xl font-semibold tracking-tight tabular-nums text-l1">
                {hideQuota ? (
                  formatBalanceAmountMasked(row.currency)
                ) : hasAmount ? (
                  <>
                    {amount.prefix && (
                      <span className="text-base text-l3">{amount.prefix}</span>
                    )}
                    {amount.number}
                    {amount.unit && (
                      <span className="ml-1 text-sm text-l3">{amount.unit}</span>
                    )}
                  </>
                ) : row.tokenUnlimited || row.unlimited ? (
                  "不限"
                ) : (
                  "—"
                )}
              </div>
              {row.source === "wallet" && walletAbs && (
                <span className="font-mono text-xs tabular-nums text-l4">{walletAbs}</span>
              )}
            </div>
            {row.source === "wallet" && (
              <>
                {rowMeter.mode === "budget" ? (
                  <>
                    <div className="mt-2 h-2 overflow-hidden rounded bg-l4/20">
                      <div
                        className={`h-full rounded ${
                          rowMeter.tone === "danger"
                            ? "bg-err-text"
                            : rowMeter.tone === "warn"
                              ? "bg-warn-text"
                              : ""
                        }`}
                        style={{
                          width: `${Math.min(100, Math.max(0, rowMeter.remainPct))}%`,
                          ...(rowMeter.tone === "ok"
                            ? { backgroundColor: "var(--color-ok-meter)" }
                            : {}),
                        }}
                      />
                    </div>
                    <div className="mt-1 text-micro tabular-nums text-l4">
                      剩余 {rowMeter.remainPct}%（按参考满额 {formatBalanceAmount(rowMeter.budget, row.currency)}）
                    </div>
                  </>
                ) : rowMeter.mode === "ratio" && balanceBar ? (
                  <>
                    <div className="mt-2 h-2 overflow-hidden rounded bg-l4/20">
                      <div
                        className={`h-full rounded ${balanceBar.bar}`}
                        style={{ width: `${Math.min(100, Math.max(0, balanceBar.remainPct))}%` }}
                      />
                    </div>
                    {usedPct != null && (
                      <div className="mt-1 text-micro tabular-nums text-l4">
                        剩余 {Math.round(balanceBar.remainPct)}%
                      </div>
                    )}
                  </>
                ) : null}
                {!row.unlimited && (
                  <WalletBudgetInlineEditor
                    budgetKey={rowBudgetKey}
                    currency={row.currency}
                    budget={rowBudget}
                  />
                )}
              </>
            )}
            {group.members.length > 0 && (
              <div className="mt-5">
                <div className="text-xs font-medium tracking-wider text-l3">
                  密钥额度
                </div>
                <div className="mt-3 space-y-2">
                  {group.members.map((member) => {
                    const quota = walletTokenQuota(member);
                    const peers = group.members.map(
                      (m) => walletTokenQuota(m)?.used ?? null,
                    );
                    const keyHint = hintOf(member.gatewayId);
                    const note = [
                      member.gatewayName,
                      member.tokenName && member.tokenName !== member.gatewayName
                        ? `站点令牌 ${member.tokenName}`
                        : null,
                      keyHint ? `尾号 ${keyHint}` : null,
                      member.expiresAt != null
                        ? `${formatPlanTimestamp(member.expiresAt, Date.now())} 到期`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ");
                    if (!quota) {
                      return (
                        <WalletKeyRow
                          key={member.gatewayId}
                          name={member.gatewayName}
                          title={note}
                          usedPct={null}
                          used={null}
                          total={null}
                          currency={member.currency}
                          empty={member.error ?? "无数据"}
                          peers={peers}
                        />
                      );
                    }
                    return (
                      <WalletKeyRow
                        key={member.gatewayId}
                        name={member.gatewayName}
                        title={note}
                        unlimited={quota.unlimited}
                        usedPct={quota.pct}
                        used={quota.used}
                        total={quota.total}
                        currency={member.currency}
                        hideAmount={hideQuota}
                        peers={peers}
                      />
                    );
                  })}
                </div>
              </div>
            )}
            {expiringSoon.length > 0 && (
              <p className="mt-2 text-micro text-warn-text">
                {expiringSoon
                  .map(
                    (m) =>
                      `${multi ? m.gatewayName : "密钥"} ${
                        m.expiresAt == null
                          ? ""
                          : formatPlanTimestamp(m.expiresAt, Date.now())
                      } 到期`,
                  )
                  .join("；")}
              </p>
            )}
            {row.source === "token" && (
              <p className="mt-2 text-xs text-l3">
                {walletMissingHint(row.hasWalletToken)}
              </p>
            )}
          </div>
        </>
      )}
    </section>
  );
});

function StatCell({
  label,
  sub,
  value,
  title,
}: {
  label: string;
  sub?: string;
  value: string;
  title?: string;
}) {
  return (
    <div className="min-w-0" title={title}>
      <dt className="flex items-baseline gap-1 text-micro text-l3">
        <span className="truncate">{label}</span>
        {sub && <span className="shrink-0 tabular-nums text-l4">{sub}</span>}
      </dt>
      <dd className="mt-0.5 truncate text-sm font-medium tabular-nums text-l1">
        {value}
      </dd>
    </div>
  );
}

/** 分布区统一列表：名称（+说明）· 占比条 · tokens · 占比 · 费用；可下钻的行整行可点。
 *  不画表格分隔线（设计系统「块内密集行用间距 + hover，不画线」）；先露 10 行，其余「显示全部」。 */
function DistList({
  rows,
  expanded,
  onToggle,
  shareLabel,
}: {
  rows: DistRowData[];
  expanded: boolean;
  onToggle: () => void;
  shareLabel: string;
}) {
  const { shown, hidden } = visibleDistRows(rows, expanded);
  return (
    <>
      <div className="mb-1 flex items-center gap-3 border-b border-hairline px-2.5 pb-2 text-micro font-medium text-l3">
        <span className="min-w-0 flex-1">名称</span>
        <span className="hidden w-[28%] sm:block">{shareLabel}</span>
        <span className="w-16 text-right">Tokens</span>
        <span className="w-12 text-right">占比</span>
        <span className="w-20 text-right">估算</span>
      </div>
      <ul className="space-y-0.5">
        {shown.map((r) => {
          const inner = (
            <>
              <span className="flex min-w-0 flex-1 items-center gap-2.5">
                {r.leading ? (
                  <span className="flex size-5 shrink-0 items-center justify-center rounded-md bg-inset">
                    {r.leading}
                  </span>
                ) : r.dot ? (
                  <span
                    className="size-2 shrink-0 rounded-full"
                    style={{ backgroundColor: r.dot }}
                    aria-hidden="true"
                  />
                ) : null}
                <span className="min-w-0">
                  <span
                    className="flex items-center gap-1 truncate text-sm font-medium text-l1"
                    title={r.nameTitle}
                  >
                    <span className="truncate">{r.name}</span>
                    {r.onOpen && (
                      <ChevronRight
                        size={13}
                        strokeWidth={1.8}
                        aria-hidden="true"
                        className="shrink-0 text-l4 opacity-0 transition-opacity group-hover:opacity-100"
                      />
                    )}
                  </span>
                  {r.meta && (
                    <span className="block truncate text-micro text-l3">
                      {r.meta}
                    </span>
                  )}
                </span>
              </span>
              {/* 轨道 inset 底全圆角；前景有品牌色用品牌色（Agent / 对话），否则走强调色 */}
              <span className="hidden h-1.5 w-[28%] shrink-0 rounded-full bg-inset sm:block">
                <span
                  className="block h-1.5 rounded-full transition-[width]"
                  style={{
                    width: `${barWidthPct(r.share)}%`,
                    backgroundColor: r.dot ?? "var(--color-cta)",
                  }}
                />
              </span>
              <span className="w-16 shrink-0 text-right font-mono text-xs tabular-nums text-l2">
                {compact(r.tokens)}
              </span>
              <span className="w-12 shrink-0 text-right font-mono text-xs tabular-nums text-l3">
                {sharePctLabel(r.share)}
              </span>
              <span className="w-20 max-w-20 shrink-0 overflow-hidden text-right font-mono text-xs tabular-nums text-l1">
                {r.cost}
              </span>
            </>
          );
          const rowClass = `group flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors ${
            r.highlight ? "bg-hover ring-1 ring-cta/30" : ""
          }`;
          return (
            <li key={r.key}>
              {r.onOpen ? (
                <button
                  type="button"
                  onClick={r.onOpen}
                  title={r.openTitle}
                  className={`${rowClass} hover:bg-hover`}
                >
                  {inner}
                </button>
              ) : (
                <div className={rowClass}>{inner}</div>
              )}
            </li>
          );
        })}
      </ul>
      {(hidden > 0 || expanded) && rows.length > DIST_PREVIEW + 2 && (
        <button
          type="button"
          onClick={onToggle}
          className="mt-1 w-full rounded-md py-1.5 text-center text-xs text-l3 hover:bg-hover hover:text-l1"
        >
          {expanded ? "收起" : `显示全部 ${rows.length} 项（还有 ${hidden} 项）`}
        </button>
      )}
    </>
  );
}

export default function StatsPage({ visible }: { visible: boolean }) {
  const setPage = useAppStore((s) => s.setPage);
  const setOpenSessionReq = useAppStore((s) => s.setOpenSessionReq);
  const setSessionScopeReq = useAppStore((s) => s.setSessionScopeReq);
  const sessions = useAppStore((s) => s.sessions);
  const loadSessions = useAppStore((s) => s.loadSessions);
  const [range, setRange] = useState<Range>("week");
  const [filterAgent, setFilterAgent] = useState<string>("");
  const [filterProject, setFilterProject] = useState<string>("");
  const [registeredProjects, setRegisteredProjects] = useState<{ path: string; name: string }[]>([]);
  const [view, setView] = useState<DistView>(() =>
    sessionStorage.getItem("ccode.statsGateway") ? "gateway" : "sessions",
  );
  const [chartMetric, setChartMetric] = useState<ChartMetric>(
    () =>
      (safeLocalGet("ccode.stats.chartMetric") as ChartMetric) || "cost",
  );
  // 分布区「显示全部」只对当前页签生效：记下展开的是哪个页签，换页签自然回到先露 10 行
  const [distExpanded, setDistExpanded] = useState<DistView | null>(null);
  const [gatewayRows, setGatewayRows] = useState<GatewayUsageRow[]>([]);
  const [focusGateway, setFocusGateway] = useState<string | null>(() => {
    const v = sessionStorage.getItem("ccode.statsGateway");
    if (v) sessionStorage.removeItem("ccode.statsGateway");
    return v;
  });
  const [currency, setCurrency] = useState<"$" | "¥">(
    () => (safeLocalGet("ccode.statsCurrency") as "$" | "¥") || "$",
  );
  const [stats, setStats] = useState<UsageStatsDto | null>(null);
  const [trend, setTrend] = useState<UsageTrendDto | null>(null);
  const [topSessions, setTopSessions] = useState<UsageTopSessionDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [partialError, setPartialError] = useState<string | null>(null);
  const [sessionsLoadError, setSessionsLoadError] = useState<string | null>(
    null,
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);
  const [showInternal, setShowInternal] = useState(
    () => safeLocalGet("ccode.stats.showInternal") === "1",
  );
  const [chartMode, setChartMode] = useState<ChartMode>(() =>
    safeLocalGet("ccode.stats.chartMode") === "byAgent" ? "byAgent" : "total",
  );
  /** 活跃度区块的独立刷新信号：页级「刷新」重建索引后一并重拉（与 range 无关，不进 load） */
  const [activityRefresh, setActivityRefresh] = useState(0);

  // 订阅余量卡（智谱/Kimi/MiniMax 网关 + Claude/Codex/Grok/Kimi/Antigravity 官方多账号）：
  // 首屏从 store / 本地快照秒出，后台并发渐进刷新（plan-quota-partial），可见期 2 分钟自动轮询，手动刷新才 force
  const [planOpen, setPlanOpen] = useState(
    () => safeLocalGet("ccode.stats.planOpen") === "1",
  );
  const [walletOpen, setWalletOpen] = useState(
    () => safeLocalGet("ccode.stats.walletOpen") === "1",
  );
  const togglePlanOpen = useCallback(() => {
    setPlanOpen((v) => {
      safeLocalSet("ccode.stats.planOpen", v ? "0" : "1");
      return !v;
    });
  }, []);
  const toggleWalletOpen = useCallback(() => {
    setWalletOpen((v) => {
      safeLocalSet("ccode.stats.walletOpen", v ? "0" : "1");
      return !v;
    });
  }, []);
  const [planRows, setPlanRows] = useState<PlanQuotaDto[]>(loadCachedPlanRows);
  const [planLoading, setPlanLoading] = useState(false);
  const [planUsing, setPlanUsing] = useState<string | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const planSeq = useRef(0);
  const gateways = useAppStore((s2) => s2.gateways);
  const profiles = useAppStore((s2) => s2.profiles);
  const agents = useAppStore((s2) => s2.agents);
  const setPlanQuotaRows = useAppStore((s2) => s2.setPlanQuotaRows);
  const setWalletBalanceRows = useAppStore((s2) => s2.setWalletBalanceRows);
  const hasPlanSource = useMemo(
    () =>
      gateways.some((g) => gatewayHasPlanQuota(g)) ||
      profiles.some((p) => p.accountType === "official" && OFFICIAL_QUOTA_AGENTS.has(p.agent)) ||
      agents.some((a) => Boolean(a.binaryPath) && OFFICIAL_QUOTA_AGENTS.has(a.id)),
    [gateways, profiles, agents],
  );

  // 网关余额卡（New API 钱包，与订阅余量并列）：同样首屏秒出 + 可见期 2 分钟轮询
  const [walletRows, setWalletRows] = useState<GatewayBalanceDto[]>(loadCachedWalletRows);
  const [walletLoading, setWalletLoading] = useState(false);
  const [walletError, setWalletError] = useState<string | null>(null);
  const walletSeq = useRef(0);
  const hasWalletGateway = useMemo(
    () => gateways.some((g) => gatewayHasWallet(g)),
    [gateways],
  );
  /** 按当前网关列表收敛：网关删掉后旧行不得留在卡上；网关列表还没加载出来时不过滤（别把好数据滤没） */
  const walletRowsShown = useMemo(() => {
    if (gateways.length === 0) return walletRows;
    const known = new Set(gateways.map((g) => g.id));
    return walletRows.filter((r) => known.has(r.gatewayId));
  }, [walletRows, gateways]);

  const loadWallets = useCallback(async (force: boolean) => {
    const seq = ++walletSeq.current;
    setWalletLoading(true);
    try {
      const rows = await invoke<GatewayBalanceDto[]>("gateway_balance_overview", {
        force,
      });
      if (seq !== walletSeq.current) return;
      setWalletRows(rows);
      setWalletBalanceRows(rows);
      saveCachedWalletRows(rows);
      setWalletError(null);
    } catch (e) {
      if (seq === walletSeq.current) setWalletError(String(e));
    } finally {
      if (seq === walletSeq.current) setWalletLoading(false);
    }
  }, [setWalletBalanceRows]);

  const loadPlans = useCallback(
    async (force: boolean) => {
      const seq = ++planSeq.current;
      setPlanLoading(true);
      try {
        const rows = await invoke<PlanQuotaDto[]>("plan_quota_overview", { force });
        if (seq !== planSeq.current) return;
        setPlanRows(rows);
        setPlanQuotaRows(rows);
        saveCachedPlanRows(rows);
        setPlanError(null);
      } catch (e) {
        if (seq === planSeq.current) setPlanError(String(e));
      } finally {
        if (seq === planSeq.current) setPlanLoading(false);
      }
    },
    [setPlanQuotaRows],
  );

  /** 用一张重置卡：消费性写操作，先确认再触发；成功后整行换成刷新后的余量 */
  const useResetCard = useCallback(
    async (row: PlanQuotaDto, type: "five_hour" | "weekly" | "general") => {
      if (type === "general") {
        const exp = row.resetCards.generalExpiresAt;
        const ok = await confirmDialog(
          `用一张 ${planProviderLabel(row.provider)} 重置卡，立刻重置现在卡住你的额度？消费后不可撤销。${
            exp != null ? `将优先使用最早过期的一张（${formatPlanTimestamp(exp, Date.now())} 过期）。` : "将优先使用最早过期的一张。"
          }`,
          { danger: true, confirmText: "重置", focusCancel: true },
        );
        if (!ok) return;
        setPlanUsing(row.gatewayId + type);
        try {
          const fresh = await invoke<PlanQuotaDto>("plan_use_reset_card", { gatewayId: row.gatewayId, resetType: type });
          setPlanRows((cur) => {
            const next = cur.map((r) => (r.gatewayId === fresh.gatewayId ? fresh : r));
            setPlanQuotaRows(next);
            saveCachedPlanRows(next);
            return next;
          });
          setPlanError(null);
        } catch (e) {
          setPlanError(String(e));
        } finally {
          setPlanUsing(null);
        }
        return;
      }
      const label = planWindowLabel(type);
      const expiry =
        type === "five_hour"
          ? row.resetCards.fiveHourExpiresAt
          : row.resetCards.weeklyExpiresAt;
      const expiryAt = expiry != null ? formatPlanTimestamp(expiry, Date.now()) : null;
      // 把「这个窗口现在用了多少」写进确认文案：这是不可撤销的消费，
      // 确认前该看到自己按的是哪个数。**0% 时明说会白费但不拦**（2026-09-21 用户：「看着劝退吧 不拦截」）
      const used = row.windows.find((w) => w.window === type)?.usedPercent;
      const remainPct = used == null ? null : Math.round(planRemainingPercent(used));
      const usedNote =
        used == null || remainPct == null
          ? ""
          : used <= 0
            ? `该窗口当前剩余 100%，重置不会腾出任何额度，这张卡会白费。`
            : `该窗口当前剩余 ${remainPct}%。`;
      const ok = await confirmDialog(
        `立即重置「${label}」窗口的额度？${usedNote}将消耗一张重置卡，消费后不可撤销。${
          expiryAt ? `将优先使用最早过期的一张（${expiryAt} 过期）。` : "将优先使用最早过期的一张。"
        }`,
        { danger: true, confirmText: used != null && used <= 0 ? "仍要用" : "重置", focusCancel: true },
      );
      if (!ok) return;
      setPlanUsing(row.gatewayId + type);
      try {
        const fresh = await invoke<PlanQuotaDto>("plan_use_reset_card", {
          gatewayId: row.gatewayId,
          resetType: type,
        });
        setPlanRows((cur) => {
          const next = cur.map((r) => (r.gatewayId === fresh.gatewayId ? fresh : r));
          setPlanQuotaRows(next);
          saveCachedPlanRows(next);
          return next;
        });
        setPlanError(null);
      } catch (e) {
        setPlanError(String(e));
      } finally {
        setPlanUsing(null);
      }
    },
    [setPlanQuotaRows],
  );

  const handleRefreshPlan = useCallback(() => {
    void loadPlans(true);
  }, [loadPlans]);

  const handleRefreshWallet = useCallback(() => {
    void loadWallets(true);
  }, [loadWallets]);

  const handleUseResetCard = useCallback(
    (row: PlanQuotaDto, type: "five_hour" | "weekly" | "general") => {
      void useResetCard(row, type);
    },
    [useResetCard],
  );

  const handleOpenPlanConsole = useCallback((url: string) => {
    void openUrl(url).catch(() => setPlanError("无法打开外部链接"));
  }, []);

  const handleOpenWallet = useCallback((origin: string) => {
    void openUrl(walletUrl(origin)).catch(() => setWalletError("无法打开外部链接"));
  }, []);

  // 并发守卫：快速切换范围时旧响应不得覆盖新范围
  const loadSeq = useRef(0);

  async function load(r: Range, agent = filterAgent, project = filterProject) {
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const [res, gw, tr, top] = await Promise.all([
        invoke<UsageStatsDto>("get_usage_stats", {
          range: r,
          agent: agent || null,
          project: project || null,
        }),
        invoke<GatewayUsageRow[]>("usage_by_gateway", { range: r })
          .then((value) => ({ value, failed: false }))
          .catch(() => ({ value: [] as GatewayUsageRow[], failed: true })),
        invoke<UsageTrendDto>("usage_trend", { range: r })
          .then((value) => ({ value, failed: false }))
          .catch(() => ({ value: null, failed: true })),
        invoke<UsageTopSessionDto[]>("top_sessions", { range: r })
          .then((value) => ({ value, failed: false }))
          .catch(() => ({ value: [] as UsageTopSessionDto[], failed: true })),
      ]);
      if (seq !== loadSeq.current) return;
      setStats(res);
      setGatewayRows(gw.value);
      setTrend(tr.value);
      setTopSessions(top.value);
      setError(null);
      const failed = [
        gw.failed && "网关",
        tr.failed && "趋势",
        top.failed && "高费用会话",
      ].filter(Boolean) as string[];
      setPartialError(
        failed.length > 0
          ? `部分统计加载失败（${failed.join("、")}），当前数据可能不完整。`
          : null,
      );
    } catch (e) {
      if (seq === loadSeq.current) {
        setError(String(e));
        setPartialError(null);
      }
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }

  // 订阅余量渐进推送：每家厂商查完即推送，快的不等慢的（例如 Keychain / 慢节点）
  useEffect(() => {
    if (!visible) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<PlanQuotaDto[]>("plan-quota-partial", (ev) => {
      if (disposed || !Array.isArray(ev.payload) || ev.payload.length === 0) return;
      setPlanRows((cur) => {
        const merged = mergePartialPlanRows(cur, ev.payload);
        saveCachedPlanRows(merged);
        return merged;
      });
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [visible]);

  // 订阅余量 / 网关余额拉取与自动轮询：与时间范围 range 彻底解耦，切换「今日 / 7 天 / 30 天」不再白查余量
  useEffect(() => {
    if (!visible) return;
    void loadPlans(false);
    void loadWallets(false);
    return pollEvery(() => {
      void loadPlans(false);
      void loadWallets(false);
    }, 120_000);
  }, [visible, loadPlans, loadWallets]);

  useEffect(() => {
    if (visible) {
      void load(range, filterAgent, filterProject);
    void invoke<{ path: string; name: string }[]>("list_projects")
      .then((list) => {
        if (Array.isArray(list)) setRegisteredProjects(list);
      })
      .catch(() => {});
      setSessionsLoadError(null);
      void loadSessions().catch((reason) => {
        setSessionsLoadError(`会话明细加载失败：${String(reason)}`);
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, range, filterAgent, filterProject]);

  /** 重建用量索引后再拉取统计；顺带强制重查两张余额卡——页级「刷新」不该只刷费用 */
  async function onRebuild() {
    setRebuilding(true);
    setNotice(null);
    try {
      const res = await invoke<{ sessionsIndexed: number; rows: number }>(
        "rebuild_usage_index",
      );
      setNotice(`已索引 ${res.sessionsIndexed} 个对话`);
      setTimeout(() => setNotice(null), 4000);
      setError(null);
      await load(range);
      setActivityRefresh((k) => k + 1);
      void loadPlans(true);
      void loadWallets(true);
    } catch (e) {
      setError(String(e));
    } finally {
      setRebuilding(false);
    }
  }

  const empty =
    stats !== null &&
    stats.byAgent.length === 0 &&
    stats.byProject.length === 0 &&
    stats.byModel.length === 0 &&
    stats.cards.sessions === 0;
  const totalAgentTokens = Math.max(
    1,
    stats?.byAgent.reduce((s, a) => s + a.tokens, 0) ?? 1,
  );
  const rate = stats?.rateUsdCny ?? 7.2;
  const totalTokens = (stats?.cards.input ?? 0) + (stats?.cards.output ?? 0);

  const projectRows = useMemo(() => {
    if (!stats || showInternal) return stats?.byProject ?? [];
    const normal = stats.byProject.filter((p) => !p.internal);
    const internal = stats.byProject.filter((p) => p.internal);
    if (internal.length === 0) return normal;
    return [
      ...normal,
      {
        projectPath: "Mesa 内部 AI 任务",
        tokens: internal.reduce((n, p) => n + p.tokens, 0),
        sessions: internal.reduce((n, p) => n + p.sessions, 0),
        costUsd: internal.some((p) => p.costUsd != null)
          ? internal.reduce((n, p) => n + (p.costUsd ?? 0), 0)
          : null,
        costPartial: internal.some((p) => p.costPartial || p.costUsd == null),
        source: "ccode-ai",
        internal: true,
        official: false,
      },
    ].sort((a, b) => b.tokens - a.tokens);
  }, [showInternal, stats]);

  const modelRows = useMemo(() => {
    if (!stats || showInternal) return stats?.byModel ?? [];
    const normal = stats.byModel.filter((m) => !m.internal);
    const internal = stats.byModel.filter((m) => m.internal);
    if (internal.length === 0) return normal;
    return [
      ...normal,
      {
        model: "Mesa 内部 / 未识别模型",
        input: internal.reduce((n, m) => n + m.input, 0),
        output: internal.reduce((n, m) => n + m.output, 0),
        costUsd: internal.some((m) => m.costUsd != null)
          ? internal.reduce((n, m) => n + (m.costUsd ?? 0), 0)
          : null,
        costPartial: internal.some((m) => m.costPartial || m.costUsd == null),
        source: "ccode-ai",
        internal: true,
      },
    ].sort((a, b) => b.input + b.output - (a.input + a.output));
  }, [showInternal, stats]);

  // 任务成本：与项目排行同一开关口径——默认隐藏 internal 行，打开「显示内部活动」才展示
  const workspaceRows = useMemo(() => {
    const rows = stats?.byWorkspace ?? [];
    return showInternal ? rows : rows.filter((w) => !w.internal);
  }, [showInternal, stats]);

  const trendLive = Boolean(trend?.days.some((d) => d.hasUsage));
  const wow =
    trendLive && trend && trend.days.length > 0
      ? weekOverWeek(
          trend.days.map((d) => ({
            day: d.day,
            costUsd: d.costUsd,
            hasUsage: d.hasUsage,
          })),
          trend.days[trend.days.length - 1].day,
        )
      : null;
  const badge = wowLabel(wow, currency, rate);
  const inShare =
    totalTokens > 0 && stats
      ? Math.round((stats.cards.input / totalTokens) * 100)
      : 0;
  const distItems = DIST.filter((item) => {
    if (item.id === "sessions") return topSessions.length > 0;
    if (item.id === "agent") return (stats?.byAgent.length ?? 0) > 0;
    if (item.id === "project") return projectRows.length > 0;
    if (item.id === "gateway") return gatewayRows.length > 0;
    if (item.id === "model") return modelRows.length > 0;
    if (item.id === "day") return (stats?.daily?.length ?? 0) > 0;
    return workspaceRows.length > 0;
  });
  const dist: DistView = distItems.some((item) => item.id === view)
    ? view
    : (distItems[0]?.id ?? "agent");
  const costCell = (
    official: boolean,
    cost: number | null,
    partial: boolean,
  ): { cost: ReactNode; costText: string } =>
    official
      ? { cost: <SubscriptionCost />, costText: "订阅" }
      : (() => {
          const t = fmtCost(cost, currency, rate, partial);
          return { cost: <CostText>{t}</CostText>, costText: t };
        })();
  /** 当前页签的统一行。占比：「最贵」按费用占本区间总花费，其余按 tokens 占本页签合计 */
  const distRows: DistRowData[] = (() => {
    if (!stats) return [];
    if (dist === "sessions") {
      const total = stats.cards.costUsd ?? 0;
      return topSessions.map((s) => {
        const scanned = sessions.find(
          (x) => x.agent === s.agent && x.sessionId === s.sessionId,
        );
        const title = sessionDisplayTitle({
          customTitle: s.title,
          scannedTitle: scanned?.customTitle ?? scanned?.title,
          sessionId: s.sessionId,
        });
        return {
          key: `${s.agent}-${s.sessionId}`,
          name: title,
          nameTitle: title,
          meta: `${agentLabel(s.agent)} · ${basename(s.projectPath)}`,
          leading: <AgentIcon agent={s.agent} label={agentLabel(s.agent)} size={14} />,
          dot: agentBrand(s.agent),
          share: shareOf(s.costUsd ?? 0, total),
          tokens: s.tokens,
          ...costCell(false, s.costUsd, s.costPartial),
          onOpen: () => {
            setOpenSessionReq({ agent: s.agent, sessionId: s.sessionId });
            setPage("sessions");
          },
          openTitle: "打开这段对话的回放",
        };
      });
    }
    if (dist === "agent") {
      return stats.byAgent.map((a) => ({
        key: `${a.agent}-${a.official}`,
        name: agentLabel(a.agent),
        meta: [
          a.sessions && a.sessions > 0 ? `${a.sessions} 次对话` : null,
          `${a.modelCount} 个模型`,
          a.official ? "订阅" : null,
        ]
          .filter(Boolean)
          .join(" · "),
        leading: <AgentIcon agent={a.agent} label={agentLabel(a.agent)} size={14} />,
        dot: agentBrand(a.agent),
        share: shareOf(a.tokens, totalAgentTokens),
        tokens: a.tokens,
        ...costCell(a.official, a.costUsd, a.costPartial),
        onOpen: () => {
          setSessionScopeReq({
            kind: "agent",
            value: a.agent,
            label: agentLabel(a.agent),
          });
          setPage("sessions");
        },
        openTitle: `在对话页只看 ${agentLabel(a.agent)} 的对话`,
      }));
    }
    if (dist === "project") {
      const total = projectRows.reduce((n, p) => n + p.tokens, 0);
      return projectRows.map((p) => {
        const canJump = Boolean(p.projectPath) && !p.internal;
        return {
          key: `${p.internal}-${p.official}-${p.source}-${p.projectPath}`,
          name: basename(p.projectPath),
          nameTitle: p.projectPath,
          meta: `${p.sessions} 次对话`,
          share: shareOf(p.tokens, total),
          tokens: p.tokens,
          ...costCell(p.official, p.costUsd, p.costPartial),
          onOpen: canJump
            ? () => {
                void navigateToProjectDestination({
                  projectRoot: p.projectPath,
                  focus: "overview",
                });
              }
            : undefined,
          openTitle: canJump ? "打开这个项目" : undefined,
        };
      });
    }
    if (dist === "gateway") {
      const total = gatewayRows.reduce((n, g) => n + g.tokensIn + g.tokensOut, 0);
      return gatewayRows.map((g) => {
        const gw = gateways.find((x) => x.id === g.gatewayId);
        const vendor = gw ? vendorForGateway(gw) : null;
        return {
          key: `${g.bucket}-${g.gatewayId}`,
          name: g.gatewayName,
          nameTitle: g.gatewayName,
          meta: `${g.sessionCount} 次对话 · ${g.agents.join("、")}`,
          leading: vendor ? (
            <VendorIcon vendor={vendor} name={g.gatewayName} className="h-3.5 w-3.5 shrink-0" />
          ) : undefined,
          share: shareOf(g.tokensIn + g.tokensOut, total),
          tokens: g.tokensIn + g.tokensOut,
          ...costCell(g.bucket === "official", g.costUsd, g.costPartial),
          highlight: Boolean(focusGateway && g.gatewayId === focusGateway),
        };
      });
    }
    if (dist === "task") {
      const total = workspaceRows.reduce((n, w) => n + w.tokensIn + w.tokensOut, 0);
      return workspaceRows.map((w) => ({
        key: `${w.internal}-${w.official}-${w.repoName}-${w.workspaceName}`,
        name: <span className="font-mono">{w.workspaceName}</span>,
        nameTitle: w.workspaceName,
        meta: `${w.repoName} · ${w.models} 个模型`,
        share: shareOf(w.tokensIn + w.tokensOut, total),
        tokens: w.tokensIn + w.tokensOut,
        ...costCell(w.official, w.cost, w.costPartial),
      }));
    }
    if (dist === "day") {
      const days = [...(stats.daily ?? [])].reverse();
      const total = days.reduce((n, d) => n + d.input + d.output, 0);
      return days.map((d) => {
        const dayTokens = d.input + d.output;
        const metaParts = [`输入 ${compact(d.input)}`, `输出 ${compact(d.output)}`];
        if ((d.cacheRead ?? 0) > 0) metaParts.push(`缓存读 ${compact(d.cacheRead ?? 0)}`);
        return {
          key: `day-${d.day}`,
          name: <span className="font-mono tabular-nums">{d.day}</span>,
          nameTitle: d.day,
          meta: metaParts.join(" · "),
          share: shareOf(dayTokens, total),
          tokens: dayTokens,
          ...costCell(false, d.costUsd, d.costPartial),
        };
      });
    }
    const total = modelRows.reduce((n, m) => n + m.input + m.output, 0);
    return modelRows.map((m) => {
      const vendor = vendorForModelName(m.model);
      return {
        key: `${m.internal}-${m.official ? 1 : 0}-${m.source}-${m.model}`,
        name: m.model || "（未知）",
        nameTitle: m.model,
        meta: `输入 ${compact(m.input)} · 输出 ${compact(m.output)}`,
        leading: vendor ? (
          <VendorIcon vendor={vendor} name={m.model || "?"} className="h-3.5 w-3.5 shrink-0" />
        ) : undefined,
        share: shareOf(m.input + m.output, total),
        tokens: m.input + m.output,
        ...costCell(Boolean(m.official), m.costUsd, m.costPartial),
      };
    });
  })();
  const distLabel = DIST.find((d) => d.id === dist)?.label ?? "";
  async function copyDistTable() {
    const tsv = toTsv(
      [distLabel, "说明", "tokens", "占比", "费用"],
      distRows.map((r) => [
        r.nameTitle ?? (typeof r.name === "string" ? r.name : ""),
        r.meta ?? "",
        String(r.tokens),
        sharePctLabel(r.share),
        r.costText,
      ]),
    );
    try {
      await navigator.clipboard.writeText(tsv);
      toast(`已复制 ${distRows.length} 行，可直接粘进表格`, "success");
    } catch (e) {
      toast(`复制失败：${String(e)}`, "error");
    }
  }
  const rangeLabel = RANGES.find((item) => item.id === range)?.label ?? "";
  const costPts: ChartPt[] = (trend?.days ?? []).map((d) => ({
    day: d.day,
    value: d.costUsd ?? 0,
    tip: fmtCost(d.costUsd, currency, rate, d.costPartial),
    short: fmtCost(d.costUsd, currency, rate, d.costPartial),
  }));
  const tokenPts: ChartPt[] = (stats?.daily ?? []).map((d) => ({
    day: d.day,
    value: d.input + d.output,
    tip: `${compact(d.input + d.output)} tokens · ${fmtCost(d.costUsd, currency, rate, d.costPartial)}`,
    short: `${compact(d.input + d.output)} tokens`,
  }));
  const canCost = trendLive && costPts.length > 1;
  const canTokens = tokenPts.length > 1;
  const metric: ChartMetric =
    chartMetric === "cost" && canCost ? "cost" : canTokens ? "tokens" : "cost";
  const chartPts = metric === "cost" ? costPts : tokenPts;
  const multiAgentTrend = useMemo(() => {
    const days = (metric === "cost" ? costPts : tokenPts).map((p) => p.day);
    return buildMultiAgentTrend(days, stats?.dailyByAgent ?? [], metric);
  }, [metric, costPts, tokenPts, stats?.dailyByAgent]);
  const canByAgentChart = !filterAgent && multiAgentTrend.series.length > 1;
  const effectiveChartMode: ChartMode = canByAgentChart && chartMode === "byAgent" ? "byAgent" : "total";

  function toggleCurrency() {
    const next = currency === "$" ? "¥" : "$";
    setCurrency(next);
    safeLocalSet("ccode.statsCurrency", next);
  }

  const agentSessionsMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const row of stats?.byAgent ?? []) {
      map.set(row.agent, (map.get(row.agent) ?? 0) + (row.sessions ?? 0));
    }
    return map;
  }, [stats?.byAgent]);

  // 2026-10-29：页头与宽度维持原样（PageFrame wide）；工具条用分段控件 / 开关 / 细边按钮；
  // 下面一律卡片（参考 Claude 客户端用量页）：余量 / 余额两张可收起的卡并排，概览两张卡（花费、tokens）并排，再是趋势、活跃度、分布三张卡
  return (
    <PageFrame width="wide">
      <PageHeader
        title="用量"
        meta="只计经 Mesa 记下归属的会话 · ≥ 含未计价，~ 无价格"
      />
      <PageToolbar>
        <SegTabs variant="boxed" items={RANGES} value={range} onChange={setRange} />
        <UsageFilterBar
          availableAgents={stats?.availableAgents ?? []}
          availableProjects={stats?.availableProjects ?? []}
          registeredProjects={registeredProjects}
          agentSessions={filterAgent ? undefined : agentSessionsMap}
          filterAgent={filterAgent}
          filterProject={filterProject}
          onChangeAgent={setFilterAgent}
          onChangeProject={setFilterProject}
        />
        {(filterAgent || filterProject) && (
          <button
            type="button"
            onClick={() => {
              setFilterAgent("");
              setFilterProject("");
            }}
            className={ghostActionClass}
          >
            清除筛选
          </button>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-3">
          {/* 切换范围时保留旧数据，仅局部提示加载，骨架只用于首载 */}
          {loading && stats !== null && (
            <span className="text-xs text-l4">加载中…</span>
          )}
          <label className="flex cursor-pointer items-center gap-2 text-xs text-l3">
            显示内部活动
            <Toggle
              label="显示内部活动"
              checked={showInternal}
              onChange={(checked) => {
                setShowInternal(checked);
                safeLocalSet(
                  "ccode.stats.showInternal",
                  checked ? "1" : "0",
                );
              }}
            />
          </label>
          <span aria-hidden="true" className="hidden h-4 w-px bg-hairline sm:inline-block" />
          {/* 币种：两格分段切换（原先一颗裸「¥」，不悬停看不出能点；2026-10-23 审查） */}
          <div
            role="group"
            aria-label="货币"
            className="ccode-seg-boxed is-sm inline-flex items-center"
          >
            {(["$", "¥"] as const).map((c) => (
              <button
                key={c}
                type="button"
                aria-pressed={currency === c}
                title={c === "$" ? "按美元显示" : "按人民币显示"}
                onClick={() => {
                  if (currency !== c) toggleCurrency();
                }}
                className="ccode-seg-boxed-item flex items-center text-xs tabular-nums"
              >
                {c}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => void onRebuild()}
            disabled={rebuilding}
            className={paneOutlineButtonClass}
          >
            {rebuilding ? "索引中…" : "刷新"}
          </button>
        </div>
      </PageToolbar>
      {error && <NoticeBar tone="err" className="mb-3" onDismiss={() => setError(null)}>{error}</NoticeBar>}
      {partialError && (
        <InlineNotice tone="warn" className="mb-3">{partialError}</InlineNotice>
      )}
      {sessionsLoadError && (
        <InlineNotice tone="warn" className="mb-3">{sessionsLoadError}</InlineNotice>
      )}
      {notice && <NoticeBar className="mb-3" onDismiss={() => setNotice(null)}>{notice}</NoticeBar>}

      {((planRows.length > 0 || (planLoading && hasPlanSource)) ||
        (hasWalletGateway && (walletRowsShown.length > 0 || walletLoading))) && (
        <div
          className={`mb-4 grid gap-4 lg:grid-cols-2 ${
            (planOpen && planRows.length > 0) === (walletOpen && walletRowsShown.length > 0)
              ? ""
              : "items-start"
          }`}
        >
          {(planRows.length > 0 || (planLoading && hasPlanSource)) && (
            <PlanQuotaCard
              visible={visible}
              open={planOpen}
              onToggleOpen={togglePlanOpen}
              rows={planRows}
              loading={planLoading}
              usingKey={planUsing}
              error={planError}
              onRefresh={handleRefreshPlan}
              onUseResetCard={handleUseResetCard}
              onOpenConsole={handleOpenPlanConsole}
            />
          )}
          {hasWalletGateway && (walletRowsShown.length > 0 || walletLoading) && (
            <WalletBalanceCard
              open={walletOpen}
              onToggleOpen={toggleWalletOpen}
              rows={walletRowsShown}
              gateways={gateways}
              loading={walletLoading}
              error={walletError}
              onRefresh={handleRefreshWallet}
              onOpenWallet={handleOpenWallet}
            />
          )}
        </div>
      )}

      {!stats ? (
        <LoadingRows />
      ) : empty ? (
        <EmptyState
          title="还没有用量记录"
          detail="跑几个 Agent 会话后，这里会按天汇总 token 和费用。"
        />
      ) : (
        <>
          {/* 概览两张卡：主数字 + 一行紧凑明细格，口径说明收进标题旁 ⓘ 悬停，去掉卡底大段脚注与冗余进度条 */}
          <div className="mb-4 grid gap-4 md:grid-cols-2">
            <section className="ccode-well ccode-card flex flex-col p-4" aria-label="花费">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <h2 className="text-base font-medium text-l1">花费</h2>
                  <span
                    className="inline-flex text-l4 hover:text-l2"
                    title="按各厂商官方价（含缓存读写价）估算；官方订阅与 Mesa 内部 AI 统计 tokens 但不计入费用；≥ 表示含未计价模型；经中转站的实际扣费以中转站为准。"
                  >
                    <Info aria-hidden="true" className="h-3.5 w-3.5" />
                  </span>
                </div>
                {badge && (
                  <span
                    title={badge.title}
                    className={`inline-flex items-center rounded-full px-2 py-0.5 text-micro font-medium tabular-nums ${
                      badge.tone === "up"
                        ? "bg-warn text-warn-text"
                        : badge.tone === "down"
                          ? "bg-ok text-ok-text"
                          : "bg-inset text-l3"
                    }`}
                  >
                    {badge.text}
                  </span>
                )}
              </div>
              <div className="mt-2 flex flex-wrap items-baseline gap-x-2">
                <span className="text-2xl font-semibold tracking-tight tabular-nums text-l1">
                  {fmtCost(stats.cards.costUsd, currency, rate, stats.cards.costPartial)}
                </span>
                <span className="text-xs text-l4">
                  按量已计价（自定义定价优先）
                </span>
                {stats.cards.costPartial && (
                  <span
                    data-stats-unpriced-scope="1"
                    className="rounded bg-warn/45 px-1.5 py-0.5 text-micro text-warn-text"
                  >
                    含未计价按量模型（缺价格不记作免费）
                  </span>
                )}
              </div>
              <dl className="mt-4 grid grid-cols-[repeat(auto-fit,minmax(5.5rem,1fr))] gap-x-4 gap-y-2.5 border-t border-hairline pt-3">
                <StatCell
                  label="对话"
                  value={`${stats.cards.sessions.toLocaleString("en-US")} 次`}
                />
                {wow && (
                  <StatCell
                    label="本周"
                    value={fmtCost(wow.thisWeek, currency, rate, false)}
                    title={badge?.title}
                  />
                )}
                {stats.cards.officialTokens > 0 && (
                  <StatCell
                    label="订阅不计费"
                    sub="tokens"
                    value={compact(stats.cards.officialTokens)}
                    title={`官方订阅：${stats.cards.officialTokens.toLocaleString("en-US")} tokens（不计入费用）`}
                  />
                )}
                {stats.cards.internalTokens > 0 && (
                  <StatCell
                    label="内部不计费"
                    sub="tokens"
                    value={compact(stats.cards.internalTokens)}
                    title={`Mesa 内部 AI：${stats.cards.internalTokens.toLocaleString("en-US")} tokens（不计入费用）`}
                  />
                )}
                {(() => {
                  const saved = effectiveCacheSavings(stats.cards);
                  if (!saved) return null;
                  return (
                    <StatCell
                      label="缓存节省"
                      value={fmtCost(saved.usd, currency, rate, false)}
                      title={
                        saved.includesOfficial
                          ? "按各家官方标价推算：提示词缓存命中相比全价输入累计省下的等效费用（含官方订阅会话）"
                          : "提示词缓存命中相比全价输入累计省下的估算费用"
                      }
                    />
                  );
                })()}
              </dl>
              {(() => {
                const costAgents = mergeAgentCosts(stats.byAgent);
                const costTotal = costAgents.reduce((sum, a) => sum + a.costUsd, 0);
                const costTip = (a: (typeof costAgents)[number]) => {
                  const usd = (v: number) => fmtCost(v, currency, rate, false);
                  const split = a.officialUsd > 0 && a.apiUsd > 0
                    ? `\n官方订阅折算 ${usd(a.officialUsd)} · API ${usd(a.apiUsd)}`
                    : "";
                  return `${agentLabel(a.agent)}：${usd(a.costUsd)}（${((a.costUsd / costTotal) * 100).toFixed(1)}%）${split}`;
                };
                if (costTotal <= 0) return null;
                return (
                  <div className="mt-auto space-y-1.5 pt-3">
                    <div
                      className="flex h-1.5 w-full overflow-hidden rounded-full bg-l4/15"
                      aria-label="按 Agent 统计的花费构成"
                    >
                      {costAgents.map((a) => {
                        const pct = (a.costUsd / costTotal) * 100;
                        return (
                          <span
                            key={a.agent}
                            style={{
                              width: `${Math.max(1.5, pct)}%`,
                              backgroundColor: agentBrand(a.agent),
                            }}
                            className="transition-[width]"
                            title={costTip(a)}
                          />
                        );
                      })}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-micro text-l4">
                      {costAgents.slice(0, 4).map((a) => {
                        const pct = (a.costUsd / costTotal) * 100;
                        return (
                          <span key={a.agent} title={costTip(a)} className="inline-flex items-center gap-1 tabular-nums">
                            <span
                              aria-hidden="true"
                              className="size-1.5 rounded-full"
                              style={{ backgroundColor: agentBrand(a.agent) }}
                            />
                            <span>{agentLabel(a.agent)}</span>
                            <span>{pct >= 1 ? `${Math.round(pct)}%` : "<1%"}</span>
                          </span>
                        );
                      })}
                    </div>
                  </div>
                );
              })()}
            </section>
            <section className="ccode-well ccode-card flex flex-col p-4" aria-label="tokens">
              {(() => {
                const cacheDenom = stats.cards.input + stats.cards.cacheRead;
                const cacheHitPct =
                  stats.cards.cacheRead > 0 && cacheDenom > 0
                    ? Math.round((stats.cards.cacheRead / cacheDenom) * 100)
                    : 0;
                return (
                  <>
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <h2 className="text-base font-medium text-l1">Tokens</h2>
                        <span
                          className="inline-flex text-l4 hover:text-l2"
                          title="上方大数字统计新输入与输出（与下方趋势折线同口径）；缓存读写单独列示，底部彩条为四类总计占比；悬停各数字可看精确全数。"
                        >
                          <Info aria-hidden="true" className="h-3.5 w-3.5" />
                        </span>
                      </div>
                      {cacheHitPct > 0 && (
                        <span
                          className="inline-flex items-center rounded-full bg-ok px-2 py-0.5 text-micro font-medium tabular-nums text-ok-text"
                          title="缓存读取占总提示词（输入 + 缓存读）的比例"
                        >
                          缓存复用 {cacheHitPct}%
                        </span>
                      )}
                    </div>
                    <div className="mt-2 flex flex-wrap items-baseline gap-x-2">
                      <span
                        className="text-2xl font-semibold tracking-tight tabular-nums text-l1"
                        title={`${totalTokens.toLocaleString("en-US")} tokens`}
                      >
                        {compact(totalTokens)}
                      </span>
                      <span className="text-xs text-l4">输入 + 输出</span>
                    </div>
                    <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-2.5 border-t border-hairline pt-3 sm:grid-cols-4">
                      <StatCell
                        label="输入"
                        value={compact(stats.cards.input)}
                        title={`输入：${stats.cards.input.toLocaleString("en-US")} tokens（占输入+输出的 ${inShare}%）`}
                      />
                      <StatCell
                        label="输出"
                        value={compact(stats.cards.output)}
                        title={`输出：${stats.cards.output.toLocaleString("en-US")} tokens（占输入+输出的 ${100 - inShare}%）`}
                      />
                      <StatCell
                        label="缓存读"
                        value={compact(stats.cards.cacheRead)}
                        title={`缓存读：${stats.cards.cacheRead.toLocaleString("en-US")} tokens`}
                      />
                      <StatCell
                        label="缓存写"
                        value={compact(stats.cards.cacheWrite)}
                        title={`缓存写：${stats.cards.cacheWrite.toLocaleString("en-US")} tokens`}
                      />
                    </dl>
                    {(() => {
                      const comp = tokenCompositionSegments({
                        input: stats.cards.input,
                        cacheRead: stats.cards.cacheRead,
                        cacheWrite: stats.cards.cacheWrite,
                        output: stats.cards.output,
                      });
                      if (comp.total <= 0) return null;
                      const colorOf: Record<string, string> = {
                        input: "bg-cta",
                        cacheRead: "bg-ok-text/75",
                        cacheWrite: "bg-l3/50",
                        output: "bg-l1/65",
                      };
                      return (
                        <div className="mt-auto space-y-1.5 pt-3">
                          <div
                            className="flex h-1.5 w-full overflow-hidden rounded-full bg-l4/15"
                            aria-label="按四类总计的 Token 构成"
                          >
                            {comp.segments.map((seg) =>
                              seg.tokens > 0 ? (
                                <span
                                  key={seg.kind}
                                  style={{ width: `${seg.widthPct}%` }}
                                  className={`${colorOf[seg.kind]} transition-[width]`}
                                  title={`${seg.label}：${seg.tokens.toLocaleString("en-US")} tokens（占四类总计 ${seg.pct.toFixed(1)}%）`}
                                />
                              ) : null,
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-micro text-l4">
                            {comp.segments.map((seg) =>
                              seg.tokens > 0 ? (
                                <span key={seg.kind} className="inline-flex items-center gap-1 tabular-nums">
                                  <span
                                    aria-hidden="true"
                                    className={`size-1.5 rounded-full ${colorOf[seg.kind]}`}
                                  />
                                  <span>{seg.label}</span>
                                  <span>{seg.pct >= 1 ? `${Math.round(seg.pct)}%` : "<1%"}</span>
                                </span>
                              ) : null,
                            )}
                          </div>
                        </div>
                      );
                    })()}
                  </>
                );
              })()}
            </section>
          </div>
            {chartPts.length > 1 && (
              <section className="mb-4 ccode-well ccode-card p-4" aria-label="走势">
                <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h2 className="text-base font-medium text-l1">
                      {metric === "cost" ? "每天花费" : "每天 tokens"}
                    </h2>
                    <p className="mt-0.5 text-xs text-l3">
                      {rangeLabel} · {effectiveChartMode === "byAgent" ? "按各家 Agent 分列" : "按天合计"}
                      {metric === "tokens" ? "（输入 + 输出）" : ""}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2.5">
                  {/* 右上常驻峰值读数（合计与按 Agent 两种模式均显示，与顶部参考虚线对应） */}
                  {(() => {
                    if (effectiveChartMode === "total") {
                      const top = chartPts.reduce((a, b) => (b.value > a.value ? b : a), chartPts[0]);
                      return top.value > 0 ? (
                        <span className="text-xs tabular-nums text-l3" title={`${top.day} 最高`}>
                          最高 {top.short} · {top.day.slice(5)}
                        </span>
                      ) : null;
                    }
                    let bestVal = 0;
                    let bestDay = "";
                    for (const s of multiAgentTrend.series) {
                      s.values.forEach((v, idx) => {
                        if (v > bestVal) {
                          bestVal = v;
                          bestDay = multiAgentTrend.days[idx] ?? "";
                        }
                      });
                    }
                    if (bestVal <= 0) return null;
                    const bestShort =
                      metric === "cost"
                        ? fmtCost(bestVal, currency, rate, false)
                        : `${compact(bestVal)} tokens`;
                    return (
                      <span className="text-xs tabular-nums text-l3" title={`${bestDay} 单家最高`}>
                        最高 {bestShort} · {bestDay.slice(5)}
                      </span>
                    );
                  })()}
                  {canByAgentChart && (
                    <SegTabs
                      variant="boxed"
                      size="sm"
                      items={CHART_MODES}
                      value={effectiveChartMode}
                      onChange={(id) => {
                        setChartMode(id);
                        safeLocalSet("ccode.stats.chartMode", id);
                      }}
                    />
                  )}
                  {canCost && canTokens && (
                    <SegTabs
                      variant="boxed"
                      size="sm"
                      items={CHART_METRICS}
                      value={metric}
                      onChange={(id) => {
                        setChartMetric(id);
                        safeLocalSet("ccode.stats.chartMetric", id);
                      }}
                    />
                  )}
                  </div>
                </div>
                {effectiveChartMode === "byAgent" ? (
                  <MultiAgentChart
                    model={multiAgentTrend}
                    metric={metric}
                    currency={currency}
                    rate={rate}
                    aria={
                      metric === "cost"
                        ? `${rangeLabel}各家 Agent 每天花费对比`
                        : `${rangeLabel}各家 Agent 每天用量对比`
                    }
                  />
                ) : (
                  <UsageChart
                    pts={chartPts}
                    formatMid={(v) =>
                      metric === "cost" ? fmtCost(v, currency, rate, false) : compact(v)
                    }
                    aria={
                      metric === "cost"
                        ? `${rangeLabel}花费折线`
                        : `${rangeLabel}用量折线`
                    }
                  />
                )}
              </section>
            )}
        </>
      )}

      {/* 活跃度区块挂在 empty 三元之外：页面空态是 range 口径，历史有数据的用户
          恰恰要在空 range 下看到这张图；位置稳定也避免分支切换时组件重挂载 */}
      <ActivityHeatmap
        visible={visible}
        currency={currency}
        rate={rate}
        showInternal={showInternal}
        refreshKey={activityRefresh}
      />

      {stats && !empty && distItems.length > 0 && (
        <section className="mb-4 ccode-well ccode-card p-4" aria-label="分布">
          <div className="mb-2 flex min-h-8 flex-wrap items-center gap-2">
            <h2 className="text-base font-medium text-l1">分布</h2>
            <div className="ml-auto flex flex-wrap items-center gap-2">
            <SegTabs variant="boxed" size="sm" items={distItems} value={dist} onChange={setView} />
              {dist === "gateway" && focusGateway && (
                <button
                  type="button"
                  className={ghostActionClass}
                  onClick={() => setFocusGateway(null)}
                >
                  取消高亮
                </button>
              )}
              <button
                type="button"
                className={ghostActionClass}
                onClick={() => void copyDistTable()}
                title="复制当前页签为表格（制表符分隔），可直接粘进 Excel / Numbers"
              >
                <Copy size={13} strokeWidth={1.8} className="mr-1" aria-hidden="true" />
                复制表格
              </button>
            </div>
          </div>
          <div className="border-t border-hairline pt-2">
          <DistList
            rows={distRows}
            expanded={distExpanded === dist}
            onToggle={() =>
              setDistExpanded((cur) => (cur === dist ? null : dist))
            }
            shareLabel={dist === "sessions" ? "占花费" : "占用量"}
          />
          </div>
        </section>
      )}
    </PageFrame>
  );
}
