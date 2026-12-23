import { createContext, useContext, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  BarChart3,
  Check,
  Clock,
  Copy,
  Eye,
  EyeOff,
  ExternalLink,
  GitCompareArrows,
  HelpCircle,
  KeyRound,
  ListChecks,
  Mail,
  Minus,
  Plus,
  Search,
  ShieldCheck,
  SlidersHorizontal,
} from "lucide-react";
import { chartToCsv, compareToMarkdownTable, sortAndFilterCompareRows } from "../visual-reply";
import { formatSecretInjectedNotice, type SessionSecretSetResultDto } from "../session-secrets";
import {
  formatCardFormReply,
  type CardTone,
  type ChartCardSpec,
  type CompareCardSpec,
  type DraftsCardSpec,
  type FormCardSpec,
  type LinksCardSpec,
  type MesaCardSpec,
  type MetricsCardSpec,
  type QuizCardSpec,
  type ScaleCardSpec,
  type SecretCardSpec,
  type StepsCardSpec,
  type TimelineCardSpec,
} from "../chat-cards";
import Select from "./Select";

/**
 * 聊天层交互卡片回传回调（由 ChatSurface 提供）：
 * 返回 null 表示已发给当前对话；返回字符串表示当前不能发（如正挂着审批卡）并展示给用户。
 * 只读回放视图不提供该 context，卡片自动降级为「复制回复内容」。
 */
export const ChatCardReplyContext = createContext<((text: string) => Promise<string | null>) | null>(null);

/* 风格 A（主题建筑感）统一外壳：展示卡安静融入内容井，交互卡与输入框同底 + 顶部主题色微光沿 */
const DISPLAY_SHELL =
  "ccode-well my-3 rounded-xl border border-hairline p-4 shadow-[inset_0_1px_0_rgb(255_255_255/0.035)]";
const INTERACT_SHELL =
  "my-3 rounded-xl border border-composer-edge bg-composer p-4 shadow-[inset_0_1px_0_rgb(255_255_255/0.06),0_4px_16px_rgb(0_0_0/0.12)]";
const PRIMARY_BTN =
  "inline-flex h-7 items-center justify-center gap-1.5 rounded-md border border-cta-bd bg-cta px-3 text-xs font-medium text-cta-text shadow-[inset_0_1px_0_rgb(255_255_255/0.18)] transition-all hover:brightness-105 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45";
const SEC_BTN =
  "inline-flex h-7 items-center justify-center gap-1.5 rounded-md border border-hairline bg-canvas/55 px-2.5 text-xs text-l2 transition-colors hover:border-field hover:bg-hover hover:text-l1 disabled:cursor-not-allowed disabled:opacity-45";
const GHOST_BTN =
  "inline-flex h-7 items-center justify-center gap-1 rounded-md px-2 text-xs text-l3 transition-colors hover:bg-hover hover:text-l1 disabled:cursor-not-allowed disabled:opacity-45";

function useCopyFlash() {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  function copy(text: string, key = "default") {
    void navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1300);
  }
  return { copiedKey, copy };
}

function toneTextClass(tone?: CardTone): string {
  if (tone === "ok") return "text-ok-text";
  if (tone === "warn") return "text-warn-text";
  if (tone === "err") return "text-err-text";
  return "text-l3";
}

/** 01 · 关键指标卡 */
function MetricsCard({ spec }: { spec: MetricsCardSpec }) {
  const cols =
    spec.items.length === 1
      ? "grid-cols-1"
      : spec.items.length === 2
        ? "grid-cols-1 sm:grid-cols-2"
        : spec.items.length === 3
          ? "grid-cols-1 sm:grid-cols-3"
          : "grid-cols-2 sm:grid-cols-4";
  return (
    <section className={DISPLAY_SHELL} data-mesa-card="metrics" aria-label={spec.title ?? "关键指标"}>
      {(spec.title || spec.subtitle) && (
        <header className="mb-3">
          {spec.title && <div className="text-sm font-semibold text-l1">{spec.title}</div>}
          {spec.subtitle && <div className="mt-0.5 text-xs text-l3">{spec.subtitle}</div>}
        </header>
      )}
      <div className={`grid gap-2.5 ${cols}`}>
        {spec.items.map((item, idx) => (
          <div key={`${item.label}-${idx}`} className="rounded-lg border border-hairline bg-canvas px-3 py-2.5">
            <div className="truncate text-micro text-l3" title={item.label}>
              {item.label}
            </div>
            <div className="mt-1 flex items-baseline gap-0.5 font-mono text-lg font-semibold tracking-tight tabular-nums text-l1">
              <span>{item.value}</span>
              {item.unit && <span className="font-sans text-xs font-normal text-l3">{item.unit}</span>}
            </div>
            {item.delta && (
              <div className={`mt-0.5 truncate text-micro ${toneTextClass(item.tone)}`} title={item.delta}>
                {item.delta}
              </div>
            )}
          </div>
        ))}
      </div>
      {spec.footnote && <footer className="mt-2.5 text-micro text-l4">{spec.footnote}</footer>}
    </section>
  );
}

/** 02 · 方案横向对比与首选建议卡（支持按列数值/文本排序、关键字筛选与复制 Markdown 表格） */
function CompareCard({ spec }: { spec: CompareCardSpec }) {
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [query, setQuery] = useState("");
  const { copiedKey, copy } = useCopyFlash();
  const hasRec = spec.rows.some((r) => r.recommended);
  const visibleRows = useMemo(
    () => sortAndFilterCompareRows(spec.rows, query, sortCol, sortDir),
    [spec.rows, query, sortCol, sortDir],
  );

  function toggleSort(colIdx: number) {
    if (sortCol !== colIdx) {
      setSortCol(colIdx);
      setSortDir("asc");
    } else if (sortDir === "asc") {
      setSortDir("desc");
    } else {
      setSortCol(null);
    }
  }

  return (
    <section className={DISPLAY_SHELL} data-mesa-card="compare" aria-label={spec.title ?? "方案对比"}>
      <header className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-l1">
            <GitCompareArrows size={14} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
            <span className="truncate">{spec.title ?? "方案对比"}</span>
          </div>
          {spec.subtitle && <div className="mt-0.5 text-xs text-l3">{spec.subtitle}</div>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {spec.rows.length >= 5 && (
            <label className="relative flex items-center">
              <Search size={11} strokeWidth={1.8} className="pointer-events-none absolute left-2 text-l4" aria-hidden="true" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="筛选行…"
                aria-label="筛选对比表行"
                className="h-7 w-32 rounded-md border border-hairline bg-canvas pl-6 pr-2 text-micro text-l1 outline-none placeholder:text-l4 focus:border-field"
              />
            </label>
          )}
          {hasRec && (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-raised px-2 py-0.5 text-micro text-l2">
              <span className="size-1.5 rounded-full bg-cta" aria-hidden="true" />
              已标首选
            </span>
          )}
          <button
            type="button"
            className={SEC_BTN}
            onClick={() => copy(compareToMarkdownTable(spec.columns, visibleRows), "compare")}
          >
            <Copy size={11} strokeWidth={1.8} aria-hidden="true" />
            {copiedKey === "compare" ? "已复制" : "复制表格"}
          </button>
        </div>
      </header>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-xs">
          <thead>
            <tr>
              {spec.columns.map((col, i) => {
                const active = sortCol === i;
                return (
                  <th
                    key={`${col}-${i}`}
                    aria-sort={active ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                    className="whitespace-nowrap border-b border-hairline px-2.5 py-2 text-left text-micro font-medium text-l3"
                  >
                    <button
                      type="button"
                      onClick={() => toggleSort(i)}
                      className="inline-flex items-center gap-1 text-left hover:text-l1"
                      title="点击按本列排序"
                    >
                      <span>{col}</span>
                      {active ? (
                        sortDir === "asc" ? (
                          <ArrowUp size={11} strokeWidth={2} className="text-l1" aria-hidden="true" />
                        ) : (
                          <ArrowDown size={11} strokeWidth={2} className="text-l1" aria-hidden="true" />
                        )
                      ) : (
                        <ArrowUpDown size={10} strokeWidth={1.6} className="opacity-40" aria-hidden="true" />
                      )}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {visibleRows.length === 0 ? (
              <tr>
                <td colSpan={spec.columns.length} className="px-2.5 py-4 text-center text-micro text-l4">
                  没有匹配「{query}」的对比项
                </td>
              </tr>
            ) : (
              visibleRows.map((row, ri) => (
                <tr
                  key={ri}
                  className={row.recommended ? "bg-hover/80" : undefined}
                >
                  {row.cells.map((cell, ci) => (
                    <td
                      key={ci}
                      className={`border-b border-hairline/70 px-2.5 py-2 align-top ${
                        ci === 0 ? "font-medium text-l1" : "text-l2"
                      } ${ri === visibleRows.length - 1 ? "border-b-0" : ""} ${
                        row.recommended && ci === 0 ? "shadow-[inset_2px_0_0_var(--color-cta)]" : ""
                      }`}
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      {spec.recommendation && (
        <div className="mt-3 flex items-stretch gap-2.5 rounded-lg border border-hairline bg-canvas/55 px-3 py-2.5">
          <span className="w-0.5 shrink-0 rounded-full bg-l3" aria-hidden="true" />
          <div className="min-w-0">
            <div className="text-xs font-semibold text-l1">{spec.recommendation.title}</div>
            {spec.recommendation.body && (
              <div className="mt-0.5 text-xs leading-5 text-l3">{spec.recommendation.body}</div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

/** 03 · 可勾选步骤清单卡 */
function StepsCard({ spec }: { spec: StepsCardSpec }) {
  const [checked, setChecked] = useState<boolean[]>(() => spec.items.map((item) => Boolean(item.done)));
  const doneCount = checked.filter(Boolean).length;
  const pct = Math.round((doneCount / Math.max(1, spec.items.length)) * 100);

  return (
    <section className={DISPLAY_SHELL} data-mesa-card="steps" aria-label={spec.title ?? "步骤清单"}>
      <header className="mb-2.5 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-l1">
            <ListChecks size={14} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
            <span className="truncate">{spec.title ?? "执行步骤"}</span>
          </div>
          {spec.subtitle && <div className="mt-0.5 text-xs text-l3">{spec.subtitle}</div>}
        </div>
        <span className="shrink-0 font-mono text-micro tabular-nums text-l3">
          {doneCount} / {spec.items.length}
        </span>
      </header>
      <div className="mb-3 h-1 overflow-hidden rounded-full bg-hairline">
        <div
          className="h-full rounded-full bg-ok-text transition-all duration-200"
          style={{ width: `${pct}%` }}
        />
      </div>
      <ul className="space-y-1">
        {spec.items.map((item, idx) => {
          const isDone = checked[idx];
          return (
            <li key={`${item.title}-${idx}`}>
              <button
                type="button"
                onClick={() =>
                  setChecked((prev) => prev.map((v, i) => (i === idx ? !v : v)))
                }
                aria-pressed={isDone}
                className={`flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover ${
                  isDone ? "opacity-65" : ""
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md border font-mono text-micro transition-colors ${
                    isDone
                      ? "border-ok-text/40 bg-ok text-ok-text"
                      : "border-field text-l3"
                  }`}
                >
                  {isDone ? <Check size={11} strokeWidth={2.4} /> : idx + 1}
                </span>
                <span className="min-w-0 flex-1">
                  <span
                    className={`block text-xs font-medium ${
                      isDone ? "text-l3 line-through" : "text-l1"
                    }`}
                  >
                    {item.title}
                  </span>
                  {item.detail && (
                    <span className="mt-0.5 block text-micro leading-4 text-l3">{item.detail}</span>
                  )}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** 04 · 纵轴时间线卡 */
function TimelineCard({ spec }: { spec: TimelineCardSpec }) {
  return (
    <section className={DISPLAY_SHELL} data-mesa-card="timeline" aria-label={spec.title ?? "时间线"}>
      <header className="mb-3 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-l1">
            <Clock size={14} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
            <span className="truncate">{spec.title ?? "推进脉络"}</span>
          </div>
          {spec.subtitle && <div className="mt-0.5 text-xs text-l3">{spec.subtitle}</div>}
        </div>
        {spec.badge && (
          <span className="shrink-0 rounded-full border border-cta/30 bg-cta/12 px-2 py-0.5 text-micro text-cta-pill-text">
            {spec.badge}
          </span>
        )}
      </header>
      <ol className="relative ml-1.5 space-y-3.5 border-l border-hairline pl-4">
        {spec.items.map((item, idx) => {
          const dotCls =
            item.status === "done"
              ? "border-ok-text bg-ok-text"
              : item.status === "now"
                ? "border-cta bg-cta shadow-[0_0_0_3px_color-mix(in_srgb,var(--color-cta)_22%,transparent)]"
                : "border-l4 bg-canvas";
          return (
            <li key={`${item.title}-${idx}`} className="relative">
              <span
                aria-hidden="true"
                className={`absolute -left-[21px] top-1 size-2.5 rounded-full border-[1.5px] ${dotCls}`}
              />
              <div className="flex flex-wrap items-baseline gap-2">
                <span className="text-xs font-medium text-l1">{item.title}</span>
                {item.meta && <span className="font-mono text-micro text-l4">{item.meta}</span>}
              </div>
              {item.detail && <div className="mt-0.5 text-xs leading-5 text-l3">{item.detail}</div>}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/** 05 · 折线 / 柱状交互图表卡 */
const CHART_STROKES = [
  "var(--color-cta-pill-text)",
  "var(--color-done)",
  "var(--color-l3)",
];

function ChartCard({ spec }: { spec: ChartCardSpec }) {
  const [mode, setMode] = useState<"line" | "bar">(spec.mode ?? "line");
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [hiddenSeries, setHiddenSeries] = useState<Set<number>>(() => new Set());
  const { copiedKey, copy } = useCopyFlash();

  const activeSeries = useMemo(
    () =>
      spec.series
        .map((s, si) => ({ s, si }))
        .filter(({ si }) => !hiddenSeries.has(si)),
    [spec.series, hiddenSeries],
  );
  const seriesToPlot = activeSeries.length > 0 ? activeSeries : spec.series.map((s, si) => ({ s, si }));

  const bounds = useMemo(() => {
    const all = seriesToPlot.flatMap(({ s }) => s.values);
    const rawMin = Math.min(...all);
    const rawMax = Math.max(...all);
    const min = mode === "bar" ? Math.min(0, rawMin) : rawMin - (rawMax - rawMin || 1) * 0.12;
    const max = rawMax + (rawMax - rawMin || 1) * 0.12;
    return { min, max: max === min ? min + 1 : max };
  }, [seriesToPlot, mode]);

  const W = 680;
  const H = 220;
  const padL = 48;
  const padR = 20;
  const padT = 16;
  const padB = 30;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const n = spec.labels.length;

  const yOf = (v: number) => padT + plotH - ((v - bounds.min) / (bounds.max - bounds.min)) * plotH;
  const xOf = (i: number) =>
    padL + (mode === "line" ? (i / Math.max(1, n - 1)) * plotW : ((i + 0.5) / n) * plotW);

  const ticks = [0, 0.33, 0.66, 1].map((t) => bounds.min + (bounds.max - bounds.min) * t);
  const unit = spec.unit ?? "";

  function toggleSeries(si: number) {
    setHiddenSeries((prev) => {
      const next = new Set(prev);
      if (next.has(si)) {
        next.delete(si);
      } else if (next.size + 1 < spec.series.length) {
        next.add(si);
      }
      return next;
    });
  }

  return (
    <section className={DISPLAY_SHELL} data-mesa-card="chart" aria-label={spec.title ?? "数据图表"}>
      <header className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-l1">
            <BarChart3 size={14} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
            <span className="truncate">{spec.title ?? "数据趋势"}</span>
          </div>
          {spec.subtitle && <div className="mt-0.5 text-xs text-l3">{spec.subtitle}</div>}
        </div>
        <div className="flex items-center gap-1.5">
          <div className="inline-flex items-center gap-0.5 rounded-lg border border-hairline bg-canvas p-0.5 text-micro">
            <button
              type="button"
              onClick={() => setMode("line")}
              className={`rounded-md px-2.5 py-1 transition-colors ${
                mode === "line" ? "bg-raised font-medium text-l1" : "text-l3 hover:text-l1"
              }`}
            >
              折线图
            </button>
            <button
              type="button"
              onClick={() => setMode("bar")}
              className={`rounded-md px-2.5 py-1 transition-colors ${
                mode === "bar" ? "bg-raised font-medium text-l1" : "text-l3 hover:text-l1"
              }`}
            >
              柱状图
            </button>
          </div>
          <button
            type="button"
            className={SEC_BTN}
            onClick={() => copy(chartToCsv(spec.labels, seriesToPlot.map((x) => x.s)), "chart-csv")}
          >
            <Copy size={11} strokeWidth={1.8} aria-hidden="true" />
            {copiedKey === "chart-csv" ? "已复制" : "复制数据"}
          </button>
        </div>
      </header>

      <div className="relative">
        <svg viewBox={`0 0 ${W} ${H}`} className="block w-full overflow-visible">
          {ticks.map((v, ti) => {
            const y = yOf(v);
            const txt = Math.abs(v) >= 100 ? Math.round(v).toString() : Number(v.toFixed(1)).toString();
            return (
              <g key={ti}>
                <line
                  x1={padL}
                  x2={W - padR}
                  y1={y}
                  y2={y}
                  stroke="var(--color-hairline)"
                  strokeWidth="0.7"
                />
                <text
                  x={padL - 8}
                  y={y + 3.5}
                  textAnchor="end"
                  fontSize="10.5"
                  fill="var(--color-l4)"
                  className="font-mono"
                >
                  {txt}
                  {unit}
                </text>
              </g>
            );
          })}

          {spec.labels.map((lbl, i) => (
            <text
              key={`${lbl}-${i}`}
              x={xOf(i)}
              y={H - 8}
              textAnchor="middle"
              fontSize="10.5"
              fill={hoverIdx === i ? "var(--color-l1)" : "var(--color-l3)"}
            >
              {lbl}
            </text>
          ))}

          {mode === "line"
            ? seriesToPlot.map(({ s, si }) => {
                const color = CHART_STROKES[si % CHART_STROKES.length];
                const pts = s.values.map((v, i) => `${xOf(i)},${yOf(v)}`).join(" ");
                return (
                  <g key={s.name}>
                    <polyline
                      fill="none"
                      stroke={color}
                      strokeWidth={si === 0 ? "2.2" : "1.8"}
                      strokeDasharray={si === 1 ? "4 3" : undefined}
                      points={pts}
                    />
                    {s.values.map((v, i) => (
                      <circle
                        key={i}
                        cx={xOf(i)}
                        cy={yOf(v)}
                        r={hoverIdx === i ? "4.6" : "3.4"}
                        fill="var(--color-canvas)"
                        stroke={color}
                        strokeWidth="2"
                      />
                    ))}
                  </g>
                );
              })
            : spec.labels.map((_, i) => {
                const groupW = Math.min(54, (plotW / n) * 0.68);
                const bw = Math.max(6, groupW / seriesToPlot.length - 3);
                const startX = xOf(i) - (seriesToPlot.length * (bw + 3) - 3) / 2;
                return (
                  <g key={i}>
                    {seriesToPlot.map(({ s, si }, plotIdx) => {
                      const v = s.values[i];
                      const y = yOf(v);
                      const h = Math.max(2, padT + plotH - y);
                      return (
                        <rect
                          key={s.name}
                          x={startX + plotIdx * (bw + 3)}
                          y={y}
                          width={bw}
                          height={h}
                          rx="3.5"
                          fill={CHART_STROKES[si % CHART_STROKES.length]}
                          opacity={hoverIdx === null || hoverIdx === i ? (si === 0 ? 0.92 : 0.72) : 0.4}
                        />
                      );
                    })}
                  </g>
                );
              })}

          {/* 透明交互热区 */}
          {spec.labels.map((_, i) => {
            const stepW = plotW / Math.max(1, n);
            return (
              <rect
                key={`hit-${i}`}
                x={Math.max(padL, xOf(i) - stepW / 2)}
                y={padT}
                width={stepW}
                height={plotH}
                fill="transparent"
                className="cursor-crosshair"
                onMouseEnter={() => setHoverIdx(i)}
                onMouseLeave={() => setHoverIdx(null)}
              />
            );
          })}
        </svg>
      </div>

      <footer className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-micro text-l3">
        <div className="flex flex-wrap items-center gap-2">
          {spec.series.map((s, si) => {
            const hidden = hiddenSeries.has(si);
            return (
              <button
                key={s.name}
                type="button"
                onClick={() => spec.series.length > 1 && toggleSeries(si)}
                className={`inline-flex items-center gap-1.5 rounded px-1.5 py-0.5 transition-opacity ${
                  spec.series.length > 1 ? "hover:bg-hover" : "cursor-default"
                } ${hidden ? "line-through opacity-40" : ""}`}
                title={spec.series.length > 1 ? "点击显示或隐藏该数据系列" : undefined}
              >
                <span
                  className="h-0.5 w-3 rounded-full"
                  style={{ background: CHART_STROKES[si % CHART_STROKES.length] }}
                  aria-hidden="true"
                />
                <span>{s.name}</span>
              </button>
            );
          })}
        </div>
        {hoverIdx !== null && (
          <div className="rounded-md border border-hairline bg-canvas px-2 py-0.5 font-mono text-micro tabular-nums text-l1">
            {spec.labels[hoverIdx]} ·{" "}
            {seriesToPlot.map(({ s }) => `${s.name} ${s.values[hoverIdx]}${unit}`).join(" / ")}
          </div>
        )}
      </footer>
    </section>
  );
}

/** 06 · 多版本草稿 / 翻译对照卡 */
function DraftsCard({ spec }: { spec: DraftsCardSpec }) {
  const [active, setActive] = useState(0);
  const { copiedKey, copy } = useCopyFlash();
  const cur = spec.items[Math.min(active, spec.items.length - 1)];

  return (
    <section className={DISPLAY_SHELL} data-mesa-card="drafts" aria-label={spec.title ?? "草稿对照"}>
      <header className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-l1">
            <Mail size={14} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
            <span className="truncate">{spec.title ?? "草稿版本"}</span>
          </div>
          {spec.subtitle && <div className="mt-0.5 text-xs text-l3">{spec.subtitle}</div>}
        </div>
        {spec.items.length > 1 && (
          <div className="inline-flex flex-wrap items-center gap-0.5 rounded-lg border border-hairline bg-canvas p-0.5 text-micro">
            {spec.items.map((item, i) => (
              <button
                key={`${item.label}-${i}`}
                type="button"
                onClick={() => setActive(i)}
                className={`rounded-md px-2.5 py-1 transition-colors ${
                  i === active ? "bg-raised font-medium text-l1" : "text-l3 hover:text-l1"
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
        )}
      </header>
      {cur.subject && (
        <div className="mb-2 text-xs text-l3">
          主题：<span className="font-medium text-l1">{cur.subject}</span>
        </div>
      )}
      <pre className="whitespace-pre-wrap break-words rounded-lg border border-hairline bg-canvas p-3 font-sans text-xs leading-6 text-l2">
        {cur.body}
      </pre>
      <footer className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
        <span className="text-micro text-l3">{cur.note ?? ""}</span>
        <button
          type="button"
          className={SEC_BTN}
          onClick={() => copy(cur.subject ? `主题：${cur.subject}\n\n${cur.body}` : cur.body, `draft-${active}`)}
        >
          <Copy size={12} strokeWidth={1.8} aria-hidden="true" />
          {copiedKey === `draft-${active}` ? "已复制" : "复制正文"}
        </button>
      </footer>
    </section>
  );
}

/** 07 · 文献 / 链接预览卡 */
function LinksCard({ spec }: { spec: LinksCardSpec }) {
  const { copiedKey, copy } = useCopyFlash();
  return (
    <section className={DISPLAY_SHELL} data-mesa-card="links" aria-label={spec.title ?? "参考与链接"}>
      {(spec.title || spec.subtitle) && (
        <header className="mb-3">
          {spec.title && <div className="text-sm font-semibold text-l1">{spec.title}</div>}
          {spec.subtitle && <div className="mt-0.5 text-xs text-l3">{spec.subtitle}</div>}
        </header>
      )}
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        {spec.items.map((item, idx) => {
          const badgeCls =
            item.badgeTone === "accent"
              ? "border-cta/30 bg-cta/12 text-cta-pill-text"
              : item.badgeTone === "ok"
                ? "border-ok-text/30 bg-ok text-ok-text"
                : "border-hairline bg-inset text-l2";
          return (
            <div
              key={`${item.title}-${idx}`}
              className="flex flex-col gap-1.5 rounded-lg border border-hairline bg-canvas p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-mono text-micro text-l4">{item.host ?? "来源"}</span>
                {item.badge && (
                  <span className={`shrink-0 rounded border px-1.5 py-px text-micro font-medium ${badgeCls}`}>
                    {item.badge}
                  </span>
                )}
              </div>
              <div className="text-xs font-semibold leading-5 text-l1">{item.title}</div>
              {item.desc && <div className="text-micro leading-5 text-l3">{item.desc}</div>}
              {(item.url || item.citeKey) && (
                <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-1">
                  {item.citeKey && (
                    <button
                      type="button"
                      className={SEC_BTN}
                      onClick={() => copy(`[@${item.citeKey}]`, `cite-${idx}`)}
                    >
                      {copiedKey === `cite-${idx}` ? "已复制引用键" : `[@${item.citeKey}]`}
                    </button>
                  )}
                  {item.url && (
                    <button
                      type="button"
                      className={GHOST_BTN}
                      onClick={() => void openUrl(item.url!).catch(() => {})}
                    >
                      打开链接
                      <ExternalLink size={11} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** 08 · 交互自测问答卡 */
function QuizCard({ spec }: { spec: QuizCardSpec }) {
  const [idx, setIdx] = useState(0);
  const [picked, setPicked] = useState<number | null>(null);
  const [score, setScore] = useState(0);
  const finished = idx >= spec.items.length;

  if (finished) {
    return (
      <section className={INTERACT_SHELL} data-mesa-card="quiz" aria-label={spec.title ?? "小测验"}>
        <header className="mb-2 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-l1">{spec.title ?? "自测完成"}</span>
          </div>
          <span className="rounded-full bg-ok px-2 py-0.5 font-mono text-micro font-medium tabular-nums text-ok-text">
            得分 {score} / {spec.items.length}
          </span>
        </header>
        <p className="mb-3 text-xs text-l2">
          {score === spec.items.length ? "全部答对。" : `答对 ${score} 题，可随时再测一次巩固。`}
        </p>
        <button
          type="button"
          className={SEC_BTN}
          onClick={() => {
            setIdx(0);
            setPicked(null);
            setScore(0);
          }}
        >
          再测一次
        </button>
      </section>
    );
  }

  const item = spec.items[idx];
  return (
    <section className={INTERACT_SHELL} data-mesa-card="quiz" aria-label={spec.title ?? "小测验"}>
      <header className="mb-2.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <HelpCircle size={13} strokeWidth={1.8} className="text-l3" aria-hidden="true" />
          <span className="text-sm font-semibold text-l1">{spec.title ?? "概念速测"}</span>
        </div>
        <span className="font-mono text-micro tabular-nums text-l3">
          第 {idx + 1} / {spec.items.length} 题
        </span>
      </header>
      <div className="mb-3 text-sm font-medium leading-6 text-l1">{item.question}</div>
      <div className="space-y-1.5">
        {item.options.map((opt, oi) => {
          let cls = "border-hairline bg-canvas/55 text-l1 hover:border-field hover:bg-hover";
          let mark = "";
          if (picked !== null) {
            if (oi === item.answer) {
              cls = "border-ok-text bg-ok text-ok-text";
              mark = "✓ 正确";
            } else if (oi === picked) {
              cls = "border-err-text bg-err text-err-text";
              mark = "× 你的选择";
            } else {
              cls = "border-hairline bg-canvas/35 text-l3 opacity-70";
            }
          }
          return (
            <button
              key={`${opt}-${oi}`}
              type="button"
              disabled={picked !== null}
              onClick={() => {
                setPicked(oi);
                if (oi === item.answer) setScore((s) => s + 1);
              }}
              className={`flex w-full items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-xs transition-colors ${cls}`}
            >
              <span>{opt}</span>
              {mark && <span className="shrink-0 text-micro font-medium">{mark}</span>}
            </button>
          );
        })}
      </div>
      {picked !== null && (
        <>
          {item.explanation && (
            <div className="mt-2.5 rounded-lg border border-hairline bg-canvas px-3 py-2 text-xs leading-5 text-l2">
              {item.explanation}
            </div>
          )}
          <div className="mt-3 flex items-center justify-between gap-2">
            <span className="text-micro text-l3">{picked === item.answer ? "回答准确" : "记住这一条"}</span>
            <button
              type="button"
              className={PRIMARY_BTN}
              onClick={() => {
                setIdx((n) => n + 1);
                setPicked(null);
              }}
            >
              {idx + 1 === spec.items.length ? "查看成绩" : "下一题"}
            </button>
          </div>
        </>
      )}
    </section>
  );
}

/** 09 · 交互提问表单卡（支持直接回传给当前 AI 对话） */
function FormCard({ spec }: { spec: FormCardSpec }) {
  const sendReply = useContext(ChatCardReplyContext);
  const { copiedKey, copy } = useCopyFlash();
  const [values, setValues] = useState<Record<string, string | number | string[]>>(() => {
    const init: Record<string, string | number | string[]> = {};
    for (const f of spec.fields) {
      if (f.kind === "radio") init[f.id] = f.defaultValue ?? f.options[0].value;
      else if (f.kind === "multi") init[f.id] = f.defaultValue ?? [];
      else if (f.kind === "select") init[f.id] = f.defaultValue ?? f.options[0];
      else if (f.kind === "range") init[f.id] = f.defaultValue ?? f.min;
      else init[f.id] = f.defaultValue ?? "";
    }
    return init;
  });
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    const formatted = formatCardFormReply(spec, values);
    if (!sendReply) {
      copy(formatted, "form-fallback");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const err = await sendReply(formatted);
      if (err) setError(err);
      else setSubmitted(formatted);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className={INTERACT_SHELL} data-mesa-card="form" onSubmit={(e) => void onSubmit(e)} aria-label={spec.title}>
      <header className="mb-3 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-l1">{spec.title}</span>
          </div>
          {spec.subtitle && <div className="mt-0.5 text-xs text-l3">{spec.subtitle}</div>}
        </div>
        <span className="shrink-0 text-micro text-l3">{submitted ? "已回传" : "等你选择"}</span>
      </header>

      <div className="space-y-3.5">
        {spec.fields.map((field) => {
          if (field.kind === "radio") {
            const cur = values[field.id];
            return (
              <div key={field.id}>
                <div className="mb-1.5 text-micro text-l3">{field.label}</div>
                <div className="space-y-1.5">
                  {field.options.map((opt) => {
                    const selected = cur === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        disabled={Boolean(submitted)}
                        onClick={() => setValues((prev) => ({ ...prev, [field.id]: opt.value }))}
                        className={`flex w-full items-start gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors ${
                          selected
                            ? "border-field bg-hover"
                            : "border-hairline bg-canvas/50 hover:border-field hover:bg-hover"
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border ${
                            selected ? "border-cta" : "border-field"
                          }`}
                        >
                          {selected && <span className="size-2 rounded-full bg-cta" />}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block text-xs font-medium text-l1">{opt.label}</span>
                          {opt.desc && <span className="block text-micro text-l3">{opt.desc}</span>}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          }

          if (field.kind === "multi") {
            const cur = Array.isArray(values[field.id]) ? (values[field.id] as string[]) : [];
            return (
              <div key={field.id}>
                <div className="mb-1.5 text-micro text-l3">{field.label}</div>
                <div className="flex flex-wrap gap-1.5">
                  {field.options.map((opt) => {
                    const on = cur.includes(opt);
                    return (
                      <button
                        key={opt}
                        type="button"
                        disabled={Boolean(submitted)}
                        onClick={() =>
                          setValues((prev) => {
                            const prevArr = Array.isArray(prev[field.id]) ? (prev[field.id] as string[]) : [];
                            const next = prevArr.includes(opt)
                              ? prevArr.filter((x) => x !== opt)
                              : [...prevArr, opt];
                            return { ...prev, [field.id]: next };
                          })
                        }
                        className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs transition-colors ${
                          on
                            ? "border-field bg-seg-sel font-medium text-l1"
                            : "border-hairline bg-transparent text-l2 hover:bg-hover hover:text-l1"
                        }`}
                      >
                        {on && <Check size={11} strokeWidth={2.4} aria-hidden="true" />}
                        {opt}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          }

          if (field.kind === "select") {
            const cur = typeof values[field.id] === "string" ? (values[field.id] as string) : field.options[0];
            return (
              <label key={field.id} className="block">
                <span className="mb-1 block text-micro text-l3">{field.label}</span>
                <Select
                  value={cur}
                  disabled={Boolean(submitted)}
                  onChange={(e) => setValues((prev) => ({ ...prev, [field.id]: e.target.value }))}
                  className="h-8 w-full rounded-md border border-field bg-canvas px-2.5 text-xs text-l1 outline-none focus:border-cta"
                >
                  {field.options.map((opt) => (
                    <option key={opt} value={opt}>
                      {opt}
                    </option>
                  ))}
                </Select>
              </label>
            );
          }

          if (field.kind === "range") {
            const cur = typeof values[field.id] === "number" ? (values[field.id] as number) : field.min;
            return (
              <label key={field.id} className="block">
                <span className="mb-1.5 flex items-center justify-between text-micro text-l3">
                  <span>{field.label}</span>
                  <span className="font-mono font-medium tabular-nums text-l1">
                    {cur}
                    {field.unit ?? ""}
                  </span>
                </span>
                <input
                  type="range"
                  min={field.min}
                  max={field.max}
                  step={field.step ?? 1}
                  value={cur}
                  disabled={Boolean(submitted)}
                  onChange={(e) => setValues((prev) => ({ ...prev, [field.id]: Number(e.target.value) }))}
                  className="w-full cursor-pointer accent-cta"
                />
              </label>
            );
          }

          const cur = typeof values[field.id] === "string" ? (values[field.id] as string) : "";
          return (
            <label key={field.id} className="block">
              <span className="mb-1 block text-micro text-l3">{field.label}</span>
              <input
                type="text"
                value={cur}
                disabled={Boolean(submitted)}
                placeholder={field.placeholder ?? "选填…"}
                onChange={(e) => setValues((prev) => ({ ...prev, [field.id]: e.target.value }))}
                className="h-8 w-full rounded-md border border-field bg-canvas px-2.5 text-xs text-l1 caret-l1 outline-none placeholder:text-l4 focus:border-cta"
              />
            </label>
          );
        })}
      </div>

      {error && <p className="mt-2.5 text-xs text-err-text">{error}</p>}

      {submitted ? (
        <div className="mt-3 flex items-center justify-between gap-2 rounded-lg bg-ok px-3 py-2 text-xs text-ok-text">
          <span className="truncate">✓ 已将你的选择发给 AI</span>
          <button
            type="button"
            className="shrink-0 rounded px-1.5 py-0.5 text-micro underline underline-offset-2"
            onClick={() => setSubmitted(null)}
          >
            修改重发
          </button>
        </div>
      ) : (
        <footer className="mt-3.5 flex items-center justify-end gap-2 border-t border-hairline/70 pt-3">
          {sendReply ? (
            <button type="submit" disabled={busy} className={PRIMARY_BTN}>
              {busy ? "发送中…" : spec.submitLabel ?? "确认并回给 AI"}
            </button>
          ) : (
            <button type="submit" className={SEC_BTN}>
              <Copy size={12} strokeWidth={1.8} aria-hidden="true" />
              {copiedKey === "form-fallback" ? "已复制回复" : "复制我的选择"}
            </button>
          )}
        </footer>
      )}
    </form>
  );
}

/** 10 · 配比与份量实时缩放卡 */
function ScaleCard({ spec }: { spec: ScaleCardSpec }) {
  const [stepIdx, setStepIdx] = useState(spec.defaultStepIndex ?? 0);
  const { copiedKey, copy } = useCopyFlash();
  const curVal = spec.steps[Math.min(stepIdx, spec.steps.length - 1)];
  const factor = curVal / spec.base;
  const suffix = spec.unitSuffix ? ` ${spec.unitSuffix}` : "";

  function copyCurrent() {
    const lines = [`${spec.title}（${curVal}${suffix}）`].concat(
      spec.items.map((it) => `- ${it.name}：${+(it.amount * factor).toFixed(2)} ${it.unit}`.trim()),
    );
    copy(lines.join("\n"), "scale");
  }

  return (
    <section className={DISPLAY_SHELL} data-mesa-card="scale" aria-label={spec.title}>
      <header className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-l1">
            <SlidersHorizontal size={14} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
            <span className="truncate">{spec.title}</span>
          </div>
          {spec.subtitle && <div className="mt-0.5 text-xs text-l3">{spec.subtitle}</div>}
        </div>
        <div className="flex items-center gap-2">
          {spec.unitLabel && <span className="text-micro text-l3">{spec.unitLabel}</span>}
          <div className="inline-flex items-center gap-1 rounded-lg border border-hairline bg-canvas p-0.5">
            <button
              type="button"
              aria-label="减少份量"
              disabled={stepIdx <= 0}
              onClick={() => setStepIdx((i) => Math.max(0, i - 1))}
              className="flex size-6 items-center justify-center rounded-md text-l2 hover:bg-hover hover:text-l1 disabled:opacity-35"
            >
              <Minus size={12} strokeWidth={2} />
            </button>
            <span className="px-2 font-mono text-xs font-semibold tabular-nums text-l1">
              {curVal}
              {suffix}
            </span>
            <button
              type="button"
              aria-label="增加份量"
              disabled={stepIdx >= spec.steps.length - 1}
              onClick={() => setStepIdx((i) => Math.min(spec.steps.length - 1, i + 1))}
              className="flex size-6 items-center justify-center rounded-md text-l2 hover:bg-hover hover:text-l1 disabled:opacity-35"
            >
              <Plus size={12} strokeWidth={2} />
            </button>
          </div>
          <button type="button" className={SEC_BTN} onClick={copyCurrent}>
            <Copy size={12} strokeWidth={1.8} aria-hidden="true" />
            {copiedKey === "scale" ? "已复制" : "复制配比"}
          </button>
        </div>
      </header>

      <div className={`grid gap-2.5 ${spec.instructions ? "grid-cols-1 sm:grid-cols-2" : "grid-cols-1"}`}>
        <div className="rounded-lg border border-hairline bg-canvas p-3">
          <div className="mb-1.5 text-micro font-medium text-l3">用量换算</div>
          <table className="w-full border-collapse text-xs">
            <tbody>
              {spec.items.map((it, idx) => (
                <tr key={`${it.name}-${idx}`}>
                  <td
                    className={`py-1.5 font-medium text-l1 ${
                      idx < spec.items.length - 1 ? "border-b border-hairline/70" : ""
                    }`}
                  >
                    {it.name}
                  </td>
                  <td
                    className={`py-1.5 text-right font-mono tabular-nums text-l2 ${
                      idx < spec.items.length - 1 ? "border-b border-hairline/70" : ""
                    }`}
                  >
                    {+(it.amount * factor).toFixed(2)} {it.unit}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {spec.instructions && (
          <div className="rounded-lg border border-hairline bg-canvas p-3">
            <div className="mb-1.5 text-micro font-medium text-l3">步骤要点</div>
            <ol className="list-decimal space-y-1.5 pl-4 text-xs leading-5 text-l2">
              {spec.instructions.map((s, idx) => (
                <li key={idx}>{s}</li>
              ))}
            </ol>
          </div>
        )}
      </div>
    </section>
  );
}

/** 11 · 防泄露临时口令输入卡（明文直进 Rust 内存与 0600 文件，绝不回传给模型或进入对话记录） */
function SecretCard({ spec, cwd }: { spec: SecretCardSpec; cwd?: string | null }) {
  const sendReply = useContext(ChatCardReplyContext);
  const { copiedKey, copy } = useCopyFlash();
  const [value, setValue] = useState("");
  const [showPlain, setShowPlain] = useState(false);
  const [busy, setBusy] = useState(false);
  const [injected, setInjected] = useState<{ maskedTail: string; notice: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!value.trim()) {
      setError("请输入要注入的口令或密钥");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await invoke<SessionSecretSetResultDto>("session_secret_set", {
        scope: cwd ?? null,
        varName: spec.varName,
        value,
      });
      const notice = formatSecretInjectedNotice(res.summary.varName, res.envFilePath);
      setValue("");
      setShowPlain(false);
      setInjected({ maskedTail: res.summary.maskedTail, notice });
      if (sendReply) {
        const sendErr = await sendReply(notice);
        if (sendErr) setError(`口令已安全注入，但未自动通知对话：${sendErr}`);
      }
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  async function onRevoke() {
    setError(null);
    try {
      await invoke("session_secret_remove", { scope: cwd ?? null, varName: spec.varName });
      setInjected(null);
    } catch (reason) {
      setError(String(reason));
    }
  }

  return (
    <form
      className={INTERACT_SHELL}
      data-mesa-card="secret"
      onSubmit={(e) => void onSubmit(e)}
      aria-label={spec.title ?? `注入临时口令 ${spec.varName}`}
    >
      <header className="mb-2.5 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-l1">
            <KeyRound size={14} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
            <span className="truncate">{spec.title ?? `安全注入 $${spec.varName}`}</span>
          </div>
          {spec.subtitle && <div className="mt-0.5 text-xs text-l3">{spec.subtitle}</div>}
        </div>
        <span className="shrink-0 rounded bg-canvas px-1.5 py-0.5 font-mono text-micro text-l3">
          ${spec.varName}
        </span>
      </header>

      <p className="mb-2.5 text-micro leading-5 text-l3">
        {spec.hint ?? "明文仅留在本机内存和 0600 临时文件中供脚本读取，不会写入对话记录或发给模型，退出 Mesa 自动销毁。"}
      </p>

      {injected ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-ok-text/30 bg-ok/40 px-3 py-2 text-xs">
          <span className="flex items-center gap-1.5 text-ok-text">
            <ShieldCheck size={13} strokeWidth={2} aria-hidden="true" />
            已安全注入 ${spec.varName}（{injected.maskedTail}）
          </span>
          <div className="flex items-center gap-1.5">
            {!sendReply && (
              <button
                type="button"
                className={SEC_BTN}
                onClick={() => copy(injected.notice, "secret-notice")}
              >
                <Copy size={11} strokeWidth={1.8} aria-hidden="true" />
                {copiedKey === "secret-notice" ? "已复制提示" : "复制无明文提示"}
              </button>
            )}
            <button type="button" className={GHOST_BTN} onClick={() => void onRevoke()}>
              撤销口令
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <input
              type={showPlain ? "text" : "password"}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder={`输入 ${spec.varName}（不进对话历史）`}
              autoComplete="new-password"
              spellCheck={false}
              className="h-8 w-full rounded-md border border-field bg-canvas pl-2.5 pr-8 font-mono text-xs text-l1 outline-none placeholder:font-sans placeholder:text-l4 focus:border-cta"
            />
            <button
              type="button"
              onClick={() => setShowPlain((v) => !v)}
              aria-label={showPlain ? "隐藏明文" : "临时查看明文"}
              className="absolute right-1.5 top-1 inline-flex size-6 items-center justify-center rounded text-l3 hover:bg-hover hover:text-l1"
            >
              {showPlain ? <EyeOff size={12} strokeWidth={1.8} /> : <Eye size={12} strokeWidth={1.8} />}
            </button>
          </div>
          <button type="submit" disabled={busy || !value.trim()} className={PRIMARY_BTN}>
            {busy ? "正在注入…" : spec.submitLabel ?? (sendReply ? "安全注入并通知 AI" : "安全注入")}
          </button>
        </div>
      )}

      {error && <div className="mt-2 text-micro text-err-text">{error}</div>}
    </form>
  );
}

/** 统一卡片分发入口 */
export default function MesaChatCard({ spec, cwd }: { spec: MesaCardSpec; cwd?: string | null }) {
  switch (spec.type) {
    case "metrics":
      return <MetricsCard spec={spec} />;
    case "compare":
      return <CompareCard spec={spec} />;
    case "steps":
      return <StepsCard spec={spec} />;
    case "timeline":
      return <TimelineCard spec={spec} />;
    case "chart":
      return <ChartCard spec={spec} />;
    case "drafts":
      return <DraftsCard spec={spec} />;
    case "links":
      return <LinksCard spec={spec} />;
    case "quiz":
      return <QuizCard spec={spec} />;
    case "form":
      return <FormCard spec={spec} />;
    case "scale":
      return <ScaleCard spec={spec} />;
    case "secret":
      return <SecretCard spec={spec} cwd={cwd} />;
  }
}
