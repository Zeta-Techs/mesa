/**
 * 主聊天层 `ChatModelMenu` 与项目群/负责人私聊/项目助手 `ChatSlotModelMenu` 共用的模型菜单底座：
 * - 官方模型别名查询、模型能力/视觉支持查询、弹层上下翻转与视口余量测算、收藏夹与 Agent 顺序跨组件实时同步；
 * - 无感直打秒搜可编辑节点识别（兼容 INPUT / TEXTAREA / SELECT / contentEditable）；
 * - 搜索顶栏、收藏|搜索合体胶囊、多配置供应商余量微卡、星簇思考强度滑块与折射石英自动晶柱。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { Lock, Search, Star, X } from "lucide-react";
import type {
  Gateway,
  GatewayBalanceDto,
  ModelCapabilityDto,
  PlanQuotaDto,
  Profile,
} from "../types";
import { cachedOfficialAliases, loadOfficialAliases } from "../store";
import type { OfficialAliasTable } from "../official-model-names";
import { modelCapsLabel } from "../model-caps-label";
import { clipBounds, pickPopoverSide, popoverRoom } from "../popover-side";
import {
  AGENT_ORDER_CHANGED_EVENT,
  FAVORITE_CHANGED_EVENT,
  profileCardQuota,
  profileCardVendor,
  readAgentOrder,
  readFavoriteCombos,
  toggleFavoriteCombo,
  writeFavoriteCombos,
} from "../chat-model-picker";
import type { LaunchCombo } from "../launch-combos";
import { effortDepth, effortTone } from "../effort-depth";
import EffortMark from "./EffortMark";
import VendorIcon from "./VendorIcon";

/** 官方账号别名 → 本机 CLI 实测的完整型号 */
export function useOfficialAliases(enabled: boolean): OfficialAliasTable {
  const [table, setTable] = useState<OfficialAliasTable>(() => cachedOfficialAliases());
  useEffect(() => {
    if (!enabled) return;
    let stale = false;
    void loadOfficialAliases().then((t) => {
      if (!stale) setTable(t);
    });
    return () => {
      stale = true;
    };
  }, [enabled]);
  return table;
}

/** 模型能力标注（200K · 思考 · 看图）与视觉看图预警真源 */
export function useModelCaps(
  models: readonly string[],
  gatewayId: string | null,
): { labels: Record<string, string>; vision: Record<string, boolean | null> } {
  const [caps, setCaps] = useState<{
    labels: Record<string, string>;
    vision: Record<string, boolean | null>;
  }>({
    labels: {},
    vision: {},
  });
  const key = useMemo(() => [...new Set(models.filter(Boolean))].join("\n"), [models]);
  useEffect(() => {
    if (!key) return;
    let stale = false;
    invoke<ModelCapabilityDto[]>("model_capabilities", {
      models: key.split("\n"),
      gatewayId,
    })
      .then((list) => {
        if (stale) return;
        const labels: Record<string, string> = {};
        const vision: Record<string, boolean | null> = {};
        for (const c of list) {
          labels[c.model] = modelCapsLabel(c);
          vision[c.model] = c.vision;
        }
        setCaps({ labels, vision });
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [key, gatewayId]);
  return caps;
}

/** 弹层上下翻转测高 + 当前选中项滚动居中 + resize 自适应 */
export function useModelMenuPlacement({
  open,
  rootRef,
  menuRef,
  bodyRef,
  cap,
  deps,
}: {
  open: boolean;
  rootRef: RefObject<HTMLDivElement | null>;
  menuRef: RefObject<HTMLDivElement | null>;
  bodyRef: RefObject<HTMLDivElement | null>;
  cap: number;
  deps: readonly unknown[];
}): { side: "above" | "below"; room: number } {
  const [side, setSide] = useState<"above" | "below">("above");
  const [room, setRoom] = useState(cap);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const menu = menuRef.current;
      if (!rootRef.current || !menu) return;
      const anchor = rootRef.current.getBoundingClientRect();
      const body = bodyRef.current;
      const natural = menu.offsetHeight + (body ? body.scrollHeight - body.clientHeight : 0);
      const bounds = clipBounds(rootRef.current);
      const s = pickPopoverSide(anchor, bounds, Math.min(natural, cap));
      setSide(s);
      setRoom(popoverRoom(anchor, bounds, s, cap));
    };
    place();
    const body = bodyRef.current;
    const selected = body?.querySelector<HTMLElement>('[data-selected="true"]');
    if (body && selected) {
      const top = selected.offsetTop;
      if (top + selected.offsetHeight > body.clientHeight) {
        body.scrollTop = top - body.clientHeight / 2;
      }
    }
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, cap, rootRef, menuRef, bodyRef, ...deps]);

  return { side, room };
}

/** 与主聊天层 / 槽位选单实时同步的常用收藏与左栏 Agent 排序 */
export function useModelPickerPrefs(open: boolean) {
  const [favorites, setFavorites] = useState<LaunchCombo[]>(() => readFavoriteCombos());
  const [agentOrder, setAgentOrder] = useState<string[]>(() => readAgentOrder());

  useEffect(() => {
    const syncFav = () => setFavorites(readFavoriteCombos());
    const syncOrder = () => setAgentOrder(readAgentOrder());
    window.addEventListener(FAVORITE_CHANGED_EVENT, syncFav);
    window.addEventListener(AGENT_ORDER_CHANGED_EVENT, syncOrder);
    return () => {
      window.removeEventListener(FAVORITE_CHANGED_EVENT, syncFav);
      window.removeEventListener(AGENT_ORDER_CHANGED_EVENT, syncOrder);
    };
  }, []);

  useEffect(() => {
    if (open) {
      setFavorites(readFavoriteCombos());
      setAgentOrder(readAgentOrder());
    }
  }, [open]);

  const toggleFavorite = useCallback((target: LaunchCombo) => {
    setFavorites((prev) => {
      const next = toggleFavoriteCombo(prev, target);
      writeFavoriteCombos(next);
      return next;
    });
  }, []);

  return { favorites, agentOrder, setAgentOrder, toggleFavorite };
}

function isEditableElement(node: EventTarget | null): boolean {
  if (!node || typeof node !== "object") return false;
  const el = node as HTMLElement;
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (el.isContentEditable) return true;
  if (el.contentEditable === "true" || el.contentEditable === "") return true;
  if (typeof el.getAttribute === "function") {
    const attr = el.getAttribute("contenteditable");
    if (attr === "true" || attr === "") return true;
  }
  if (typeof el.closest === "function" && el.closest('[contenteditable="true"], [contenteditable=""]')) {
    return true;
  }
  return false;
}

/** 判断键盘事件的触发目标或当前焦点是否位于可编辑输入区内（防止直打秒搜吞掉用户输入） */
export function isEditableKeyTarget(target: EventTarget | null): boolean {
  if (isEditableElement(target)) return true;
  if (typeof document !== "undefined" && isEditableElement(document.activeElement)) return true;
  return false;
}

/** 速达抽屉顶部搜索框 */
export function ModelPickerSearchBar({
  inputRef,
  query,
  onChange,
  onClose,
  placeholder = "搜模型、配置或 Agent…（空着即看收藏）",
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  query: string;
  onChange: (next: string) => void;
  onClose: () => void;
  placeholder?: string;
}) {
  return (
    <div className="ccode-picker-search-bar ccode-search-shell shrink-0">
      <Search size={13} strokeWidth={2} aria-hidden="true" className="shrink-0 text-cta-pill-text" />
      <input
        ref={inputRef}
        type="text"
        value={query}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label="搜索模型、配置或 Agent"
        className="min-w-0 flex-1 bg-transparent text-xs text-l1 placeholder:text-l4 outline-none"
      />
      {query && (
        <button
          type="button"
          aria-label="清空搜索"
          onClick={() => {
            onChange("");
            inputRef.current?.focus();
          }}
          className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-l4 hover:bg-hover hover:text-l1"
        >
          <X size={11} strokeWidth={2} aria-hidden="true" />
        </button>
      )}
      <button
        type="button"
        onClick={onClose}
        className="shrink-0 rounded-md bg-l1/[0.06] px-2 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1"
      >
        返回
      </button>
    </div>
  );
}

/** 右上角「★ 收藏 | 🔍 搜索」合体微胶囊 */
export function ModelPickerQuickPill({
  showFavorites = true,
  favoriteCount,
  hasRecentDot = false,
  favLabel = "常用收藏",
  favTitle,
  onOpenFavorites,
  onOpenSearch,
}: {
  showFavorites?: boolean;
  favoriteCount: number;
  hasRecentDot?: boolean;
  favLabel?: string;
  favTitle: string;
  onOpenFavorites: () => void;
  onOpenSearch: () => void;
}) {
  return (
    <div className="ccode-picker-quick-pill shrink-0" role="group" aria-label="收藏与搜索">
      {showFavorites && (
        <>
          <button
            type="button"
            data-quick-fav
            aria-label={favLabel}
            title={favTitle}
            onClick={onOpenFavorites}
            className="inline-flex h-5 items-center gap-1 rounded px-1.5 text-micro text-l3 outline-none transition-colors hover:bg-hover hover:text-l1 focus-visible:bg-hover"
          >
            <Star
              size={11}
              strokeWidth={1.9}
              fill={favoriteCount > 0 ? "currentColor" : "none"}
              className={favoriteCount > 0 ? "text-warn-text" : ""}
              aria-hidden="true"
            />
            {favoriteCount > 0 ? (
              <span className="font-mono text-micro tabular-nums text-l3">{favoriteCount}</span>
            ) : hasRecentDot ? (
              <span aria-hidden="true" className="size-1 rounded-full bg-l3" />
            ) : null}
          </button>
          <span aria-hidden="true" className="mx-0.5 h-2.5 w-px bg-hairline" />
        </>
      )}
      <button
        type="button"
        data-quick-search
        aria-label="搜索模型与配置"
        title="搜索模型与配置（弹层开着时直接打字也能搜）"
        onClick={onOpenSearch}
        className="inline-flex h-5 items-center justify-center rounded px-1.5 text-l3 outline-none transition-colors hover:bg-hover hover:text-l1 focus-visible:bg-hover"
      >
        <Search size={11.5} strokeWidth={2} aria-hidden="true" />
      </button>
    </div>
  );
}

/** 多配置紧凑轻胶囊（供应商小图标 + 实时余量/余额读数 + 底部细进度条） */
export function ModelPickerProfileChip({
  name,
  subHint,
  officialFallback,
  profile,
  active,
  disabled,
  planQuotaRows,
  walletBalanceRows,
  gateways,
  onClick,
}: {
  name: string;
  subHint: string | null;
  officialFallback: string | null;
  profile: Profile | undefined;
  active: boolean;
  disabled?: boolean;
  planQuotaRows: readonly PlanQuotaDto[];
  walletBalanceRows: readonly GatewayBalanceDto[];
  gateways: readonly Gateway[];
  onClick: () => void;
}) {
  const quota = profileCardQuota(profile, planQuotaRows, walletBalanceRows, gateways);
  const vendor = profileCardVendor(profile, gateways);
  const rightTag = quota?.shortText ?? officialFallback;
  return (
    <button
      type="button"
      data-active={active}
      disabled={disabled}
      onClick={onClick}
      className="ccode-picker-pchip disabled:cursor-not-allowed disabled:opacity-45"
      title={[name, subHint, quota?.fullText].filter(Boolean).join(" · ")}
    >
      {vendor && (
        <VendorIcon
          vendor={vendor}
          name={name}
          className={`size-3.5 shrink-0 ${active ? "text-l1" : "text-l2"}`}
        />
      )}
      <span className={`truncate text-xs ${active ? "font-medium text-l1" : "text-l2"}`}>
        {name}
      </span>
      {rightTag && (
        <span
          className={`shrink-0 font-mono text-[10.5px] tabular-nums ${
            quota?.tone === "danger"
              ? "text-err-text"
              : quota?.tone === "warn"
                ? "text-warn-text"
                : quota && active
                  ? "text-cta-pill-text"
                  : "text-l4"
          }`}
        >
          {rightTag}
        </span>
      )}
      {quota?.remainPct != null && (
        <span className="ccode-picker-pchip-bar" data-tone={quota.tone} aria-hidden="true">
          <span style={{ width: `${Math.max(4, Math.min(100, quota.remainPct))}%` }} />
        </span>
      )}
    </button>
  );
}

/** 有机十字星簇坐标（x, y, 是否十字星）：随思考档位递增星簇密度与层次 */
const STARDUST_CLUSTERS: readonly [number, number, boolean][] = [
  [24, 7, true],
  [30, 14, false],
  [36, 9, false],
  [64, 15, true],
  [70, 8, false],
  [76, 13, false],
  [58, 11, false],
  [106, 7, true],
  [112, 14, true],
  [118, 9, false],
  [100, 16, false],
  [124, 14, false],
  [150, 9, true],
  [156, 15, false],
  [163, 7, true],
  [168, 13, false],
  [144, 16, false],
  [176, 10, false],
  [158, 11, false],
  [198, 8, true],
  [205, 15, true],
  [212, 9, false],
  [220, 14, true],
  [228, 8, false],
  [236, 15, true],
  [244, 10, false],
  [252, 14, false],
  [192, 14, false],
];

/**
 * 不可手调思考强度的模型态：折射石英自动晶柱（同高度承接布局，配磨砂小锁与简明说明）。
 */
export function AutoEffortCrystal({ label, note }: { label: string; note: string }) {
  return (
    <div className="ccode-effort-panel" data-effort-auto="1">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-medium text-l2">
          <EffortMark depth={null} className="h-3 w-auto" />
          <span>思考强度</span>
        </span>
        <span className="truncate text-xs font-semibold text-l3">{label}</span>
      </div>
      <div
        className="ccode-quartz-bar"
        role="img"
        aria-label={`思考强度：${label}（不可手动调节）`}
      >
        <span className="ccode-quartz-facets" aria-hidden="true" />
        <span className="ccode-quartz-glint" aria-hidden="true" />
        <span className="ccode-quartz-lock" aria-hidden="true">
          <Lock size={10} strokeWidth={2.2} />
        </span>
      </div>
      <p className="m-0 text-micro leading-4 text-l4">{note}</p>
    </div>
  );
}

/**
 * 思考强度滑块（方案 B 随档位变色星簇光轨）：
 * 胶囊凹槽轨道随思考强度自动变色（默认银灰 → 低青绿 → 中星蓝 → 高靛紫 → 极高星尘紫粉），
 * 内含流动光带与按档位递增的有机十字星簇闪烁，保留原生隐形 range 管拖动 / 键盘 / 读屏与松手提交口径。
 */
export function EffortSlider({
  choices,
  current,
  onCommit,
  disabled = false,
  subtitle,
}: {
  choices: { value: string; label: string }[];
  current: string | null;
  onCommit: (value: string) => void;
  disabled?: boolean;
  subtitle?: ReactNode;
}) {
  const knownIdx = current === null ? -1 : choices.findIndex((c) => c.value === current);
  const [draft, setDraft] = useState<number | null>(null);
  useEffect(() => setDraft(null), [current]);
  const idx = draft ?? knownIdx;
  const last = choices.length - 1;
  const pct = (i: number) => (last > 0 ? (i / last) * 100 : 0);
  const activeVal = idx >= 0 ? choices[idx].value : "";
  const label = idx >= 0 ? choices[idx].label : "默认思考强度";
  const displayText = idx >= 0 && activeVal === "" ? "默认思考强度" : label;
  const levels = choices.map((c) => c.value).filter(Boolean);
  const depth = idx >= 0 ? effortDepth(activeVal, levels) : null;
  const tone = effortTone(depth, activeVal);
  const starCount =
    tone === "extra" ? 28 : tone === "high" ? 20 : tone === "medium" ? 13 : tone === "low" ? 8 : 4;

  function commit(rangeEl?: HTMLInputElement) {
    const picked = draft ?? (knownIdx < 0 && rangeEl ? Number(rangeEl.value) : null);
    if (picked === null || picked === knownIdx || !choices[picked]) {
      setDraft(null);
      return;
    }
    onCommit(choices[picked].value);
    setDraft(null);
  }
  const labelAll = choices.length <= 6;
  const dragging = draft !== null;
  const frac = idx >= 0 && last > 0 ? idx / last : 0;
  const thumbLeft = idx <= 0 ? "13px" : idx >= last ? "calc(100% - 13px)" : `calc(13px + (100% - 26px) * ${frac})`;
  const fillWidth = idx <= 0 ? "19px" : idx >= last ? "100%" : `calc(20px + (100% - 22px) * ${frac})`;

  return (
    <div className="ccode-effort-panel group/effort" data-effort-tone={tone}>
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-medium text-l2">
          <EffortMark depth={depth} className="h-3 w-auto" />
          <span>思考强度</span>
        </span>
        <span
          className={`ccode-effort-tone-text truncate text-xs font-semibold ${idx < 0 ? "text-l4" : ""}`}
          data-effort-tone={tone}
          title="当前思考强度"
        >
          {displayText}
        </span>
      </div>
      {subtitle}
      <div className={disabled ? "opacity-50" : ""}>
        <div
          className={`ccode-stardust-slider ${dragging ? "is-dragging" : ""}`}
          data-effort-tone={tone}
          data-effort-known={idx >= 0 ? "1" : "0"}
        >
          <div className="ccode-stardust-clip" aria-hidden="true">
            {idx >= 0 && (
              <div
                className="ccode-stardust-fill"
                style={{ width: fillWidth, opacity: idx <= 0 ? 0 : 1 }}
              >
                <span className="ccode-stardust-sheen" />
                <svg
                  className="ccode-stardust-constellation"
                  viewBox="0 0 280 22"
                  preserveAspectRatio="none"
                >
                  {STARDUST_CLUSTERS.slice(0, starCount).map(([x, y, isCross], i) => {
                    const dur = `${(2.0 + (i % 5) * 0.42).toFixed(2)}s`;
                    const delay = `${((i % 7) * 0.3).toFixed(2)}s`;
                    return isCross ? (
                      <g
                        key={i}
                        className="ccode-stardust-star"
                        style={{ animationDuration: dur, animationDelay: delay }}
                      >
                        <rect x={x - 2} y={y} width={5} height={1} fill="#ffffff" fillOpacity={0.94} />
                        <rect x={x} y={y - 2} width={1} height={5} fill="#ffffff" fillOpacity={0.94} />
                        <rect x={x} y={y} width={1} height={1} fill="#ffffff" />
                      </g>
                    ) : (
                      <rect
                        key={i}
                        className="ccode-stardust-star"
                        style={{ animationDuration: dur, animationDelay: delay }}
                        x={x}
                        y={y}
                        width={1.6}
                        height={1.6}
                        rx={0.5}
                        fill="#ffffff"
                        fillOpacity={0.8}
                      />
                    );
                  })}
                </svg>
              </div>
            )}
          </div>
          <div className="ccode-stardust-ticks" aria-hidden="true">
            {choices.map((c) => (
              <span key={c.value || "default"} className="ccode-stardust-tick" />
            ))}
          </div>
          {idx >= 0 && (
            <span
              aria-hidden="true"
              className="ccode-stardust-thumb"
              style={{ left: thumbLeft }}
            />
          )}
          <input
            type="range"
            min={0}
            max={last}
            step={1}
            value={Math.max(0, idx)}
            aria-label="思考强度"
            aria-valuetext={label}
            disabled={disabled}
            onPointerDown={(e) => {
              if (disabled || e.button !== 0 || knownIdx >= 0) return;
              const rect = e.currentTarget.getBoundingClientRect();
              const pad = 12;
              const span = Math.max(1, rect.width - pad * 2);
              const r = Math.min(1, Math.max(0, (e.clientX - rect.left - pad) / span));
              setDraft(Math.round(r * last));
            }}
            onChange={(e) => setDraft(Number(e.target.value))}
            onPointerUp={(e) => commit(e.currentTarget)}
            onKeyUp={(e) => {
              if (e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End") {
                commit(e.currentTarget);
              }
            }}
            className="absolute inset-0 m-0 h-full w-full cursor-pointer appearance-none bg-transparent opacity-0 disabled:cursor-default [&::-moz-range-thumb]:size-5 [&::-webkit-slider-thumb]:size-5 [&::-webkit-slider-thumb]:appearance-none"
          />
        </div>
        {labelAll ? (
          <div className="relative mx-3 mt-1.5 h-4 text-micro">
            {choices.map((c, i) => (
              <span
                key={c.value || "default"}
                aria-hidden="true"
                onClick={() => (disabled || i === knownIdx ? undefined : onCommit(c.value))}
                className={`absolute top-0 -translate-x-1/2 cursor-pointer whitespace-nowrap leading-4 transition-colors ${
                  i === idx ? "font-medium text-l1" : "text-l4 hover:text-l2"
                }`}
                style={{ left: `${pct(i)}%` }}
              >
                {c.label}
              </span>
            ))}
          </div>
        ) : (
          <div className="mt-1.5 flex justify-between px-1 text-micro leading-4 text-l4">
            <span>{choices[0]?.label}</span>
            <span>{choices[last]?.label}</span>
          </div>
        )}
      </div>
    </div>
  );
}
