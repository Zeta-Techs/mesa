import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import type { AppSettings } from "../store";
import type { PricingPreviewDto, UnpricedModelDto } from "../types";
import {
  DAILY_SPEND_GUARD_DEFAULT_USD,
  emptyPricingRow,
  normalizeActiveDailySpendGuard,
  parsePricingFile,
  priceLabel,
  pricingRowProblem,
  resolveDailySpendGuardCommit,
  resolvePricingSaveCompletion,
  serializePricingRows,
  shouldApplyPricingRead,
  type PricingRow,
} from "../pricing-rows";
import { compact as compactTokens } from "../stats-insight";
import { toast } from "../toast";
import { imeBlocksEnter } from "../ime-guard";
import { MenuSelect, Toggle } from "./PageFrame";
import {
  Card,
  fieldFixed,
  ghostActionClass,
  groupRows,
  Row,
  rowActionClass,
  SubHeading,
} from "./SettingsPrimitives";

/** 自定义定价表格的列：前缀 · 币种 · 输入 / 输出 / 缓存读 / 缓存写 · 删除（表头与每行共用） */
const PRICING_GRID =
  "grid grid-cols-[minmax(120px,1fr)_6.5rem_repeat(4,4.75rem)_28px] items-center gap-2";

function commitBoundedNumber(
  raw: string,
  min: number,
  max: number,
  apply: (n: number) => void,
  onInvalid?: () => void,
) {
  const trimmed = raw.trim();
  const n = Number(trimmed);
  if (!trimmed || !Number.isFinite(n) || (min > 0 && n <= 0)) {
    onInvalid?.();
    return;
  }
  apply(Math.min(max, Math.max(min, Math.round(n * 100) / 100)));
}

export interface SettingsStatsBudgetController {
  rate: string;
  setRateDraft: (next: string) => void;
  commitRate: () => void;
  guardEnabled: boolean;
  dailySpendGuard: string;
  guardError: string | null;
  setDailySpendGuardDraft: (next: string) => void;
  commitDailySpendGuard: () => void;
  toggleDailySpendGuard: (enabled: boolean) => void;
  pricingRows: PricingRow[];
  pricingDirty: boolean;
  savingPricing: boolean;
  pricingPreview: Record<string, PricingPreviewDto>;
  unpriced: UnpricedModelDto[] | null;
  updatePricingRow: (index: number, change: Partial<PricingRow>) => void;
  removePricingRow: (index: number) => void;
  appendPricingRow: (prefix?: string) => void;
  discardPricingDraft: () => void;
  savePricing: () => Promise<void>;
}

/**
 * 驻留在 SettingsPage 顶层的「用量与预算」状态控制器：
 * - 双次切分区或关闭再打开设置时，保留未保存的自定义定价草稿与上次已保存快照；
 * - 读写均按请求序号 + 草稿编辑版本号校验，慢读晚到或保存期间继续编辑均不会覆盖最新输入；
 * - 每日花费安全上限将启用开关与金额校验分离，回车+失焦合并为单次提交。
 */
export function useSettingsStatsBudget({
  visible,
  active,
  settings,
  patch,
  setError,
  setNotice,
}: {
  visible: boolean;
  active: boolean;
  settings: AppSettings | null;
  patch: (next: Partial<AppSettings>) => void | Promise<void>;
  setError: (err: string | null) => void;
  setNotice: (msg: string | { text: string; openPath: string } | null) => void;
}): SettingsStatsBudgetController {
  const [rate, setRate] = useState("");
  const rateEditingRef = useRef(false);

  const [dailySpendGuard, setDailySpendGuard] = useState("");
  const [guardError, setGuardError] = useState<string | null>(null);
  const guardEditingRef = useRef(false);
  const lastValidGuardRef = useRef<number>(DAILY_SPEND_GUARD_DEFAULT_USD);

  const activeLimit = normalizeActiveDailySpendGuard(settings?.dailySpendGuardUsd);
  if (activeLimit !== null) {
    lastValidGuardRef.current = activeLimit;
  }

  const [pricingRows, setPricingRows] = useState<PricingRow[]>([]);
  const [pricingRateExtra, setPricingRateExtra] = useState<number | null>(null);
  const [pricingDirty, setPricingDirty] = useState(false);
  const pricingDirtyRef = useRef(false);
  const editVersionRef = useRef(0);
  const readReqSeqRef = useRef(0);
  const activeSaveCountRef = useRef(0);
  const lastSavedSnapshotRef = useRef<{ rows: PricingRow[]; rate: number | null }>({
    rows: [],
    rate: null,
  });

  function markPricingDirty(dirty: boolean) {
    pricingDirtyRef.current = dirty;
    setPricingDirty(dirty);
  }

  const [savingPricing, setSavingPricing] = useState(false);
  const [pricingPreview, setPricingPreview] = useState<Record<string, PricingPreviewDto>>({});
  const [unpriced, setUnpriced] = useState<UnpricedModelDto[] | null>(null);

  async function loadUnpriced() {
    try {
      setUnpriced(await invoke<UnpricedModelDto[]>("usage_unpriced_models"));
    } catch {
      setUnpriced(null);
    }
  }

  useEffect(() => {
    if (!settings) return;
    if (!rateEditingRef.current) {
      setRate(String(settings.rateUsdCny));
    }
    if (!guardEditingRef.current) {
      const normalized = normalizeActiveDailySpendGuard(settings.dailySpendGuardUsd);
      setDailySpendGuard(normalized !== null ? String(normalized) : "");
    }
  }, [settings]);

  const pricingPrefixKey = [...new Set(pricingRows.map((r) => r.prefix.trim()).filter(Boolean))].join("\n");
  useEffect(() => {
    if (!visible || !active || !pricingPrefixKey) return;
    const timer = setTimeout(() => {
      invoke<PricingPreviewDto[]>("usage_pricing_preview", { prefixes: pricingPrefixKey.split("\n") })
        .then((list) => setPricingPreview(Object.fromEntries(list.map((d) => [d.prefix, d]))))
        .catch(() => {});
    }, 300);
    return () => clearTimeout(timer);
  }, [visible, active, pricingPrefixKey]);

  useEffect(() => {
    if (!visible || !active) return;
    void loadUnpriced();
    if (pricingDirtyRef.current) return;
    const reqId = ++readReqSeqRef.current;
    const versionAtStart = editVersionRef.current;
    invoke<string>("read_pricing_file")
      .then((t) => {
        if (
          !shouldApplyPricingRead({
            reqId,
            latestReqId: readReqSeqRef.current,
            versionAtStart,
            currentVersion: editVersionRef.current,
            isDirty: pricingDirtyRef.current,
          })
        ) {
          return;
        }
        try {
          const { rows, rate: fileRate } = parsePricingFile(t);
          const cloned = rows.map((r) => ({ ...r }));
          lastSavedSnapshotRef.current = { rows: cloned, rate: fileRate };
          setPricingRows(rows);
          setPricingRateExtra(fileRate);
        } catch (e) {
          lastSavedSnapshotRef.current = { rows: [], rate: null };
          setPricingRows([]);
          setPricingRateExtra(null);
          setError(`pricing.json 解析失败（${e}），编辑后保存将覆盖原文件`);
        }
        markPricingDirty(false);
      })
      .catch((e) => {
        if (reqId === readReqSeqRef.current && !pricingDirtyRef.current) {
          setError(String(e));
        }
      });
  }, [visible, active, setError]);

  function setRateDraft(next: string) {
    rateEditingRef.current = true;
    setRate(next);
  }

  function commitRate() {
    if (!rateEditingRef.current) return;
    rateEditingRef.current = false;
    commitBoundedNumber(
      rate,
      0.01,
      100,
      (n) => {
        setRate(String(n));
        if (n !== settings?.rateUsdCny) void patch({ rateUsdCny: n });
      },
      () => setRate(String(settings?.rateUsdCny ?? 7.2)),
    );
  }

  function setDailySpendGuardDraft(next: string) {
    guardEditingRef.current = true;
    setGuardError(null);
    setDailySpendGuard(next);
  }

  function commitDailySpendGuard() {
    if (!guardEditingRef.current) return;
    guardEditingRef.current = false;
    const result = resolveDailySpendGuardCommit({
      raw: dailySpendGuard,
      currentLimit: settings?.dailySpendGuardUsd,
    });
    if (result.kind === "invalid") {
      setDailySpendGuard(result.revertText);
      setGuardError(result.message);
      return;
    }
    setGuardError(null);
    setDailySpendGuard(result.normalizedText);
    if (result.kind === "save") {
      lastValidGuardRef.current = result.value;
      void patch({ dailySpendGuardUsd: result.value });
    }
  }

  function toggleDailySpendGuard(enabled: boolean) {
    guardEditingRef.current = false;
    setGuardError(null);
    if (!enabled) {
      setDailySpendGuard("");
      if (activeLimit !== null) {
        void patch({ dailySpendGuardUsd: 0 });
      }
      return;
    }
    const candidate = resolveDailySpendGuardCommit({
      raw: dailySpendGuard,
      currentLimit: null,
    });
    const nextValue =
      candidate.kind === "save"
        ? candidate.value
        : lastValidGuardRef.current >= 0.01
          ? lastValidGuardRef.current
          : DAILY_SPEND_GUARD_DEFAULT_USD;
    lastValidGuardRef.current = nextValue;
    setDailySpendGuard(String(nextValue));
    void patch({ dailySpendGuardUsd: nextValue });
  }

  function bumpPricingEdit(nextRows: PricingRow[]) {
    editVersionRef.current += 1;
    setPricingRows(nextRows);
    markPricingDirty(true);
  }

  function updatePricingRow(index: number, change: Partial<PricingRow>) {
    const next = [...pricingRows];
    next[index] = { ...pricingRows[index], ...change };
    bumpPricingEdit(next);
  }

  function removePricingRow(index: number) {
    bumpPricingEdit(pricingRows.filter((_, j) => j !== index));
  }

  function appendPricingRow(prefix = "") {
    bumpPricingEdit([...pricingRows, emptyPricingRow(prefix)]);
  }

  function discardPricingDraft() {
    editVersionRef.current += 1;
    const saved = lastSavedSnapshotRef.current;
    setPricingRows(saved.rows.map((r) => ({ ...r })));
    setPricingRateExtra(saved.rate);
    markPricingDirty(false);
    setError(null);
  }

  async function savePricing() {
    const submittedVersion = editVersionRef.current;
    const snapshotRows = pricingRows.map((r) => ({ ...r }));
    const snapshotRate = pricingRateExtra;
    activeSaveCountRef.current += 1;
    setSavingPricing(true);
    setError(null);
    try {
      const problem = snapshotRows.map(pricingRowProblem).find(Boolean);
      if (problem) throw new Error(problem);
      const text = serializePricingRows(snapshotRows, snapshotRate);
      await invoke("write_pricing_file", { text });
      lastSavedSnapshotRef.current = {
        rows: snapshotRows.map((r) => ({ ...r })),
        rate: snapshotRate,
      };
      const { clearDirty } = resolvePricingSaveCompletion({
        submittedVersion,
        currentVersion: editVersionRef.current,
      });
      if (clearDirty) {
        markPricingDirty(false);
        setNotice("已保存，用量页下次查询生效");
      } else {
        setNotice("前一次修改已保存；当前草稿仍有新的未保存改动");
      }
      void loadUnpriced();
    } catch (e) {
      const message = String(e);
      setError(message);
      toast(`定价保存失败：${message}`, "error");
    } finally {
      activeSaveCountRef.current = Math.max(0, activeSaveCountRef.current - 1);
      if (activeSaveCountRef.current === 0) {
        setSavingPricing(false);
      }
    }
  }

  return {
    rate,
    setRateDraft,
    commitRate,
    guardEnabled: activeLimit !== null,
    dailySpendGuard,
    guardError,
    setDailySpendGuardDraft,
    commitDailySpendGuard,
    toggleDailySpendGuard,
    pricingRows,
    pricingDirty,
    savingPricing,
    pricingPreview,
    unpriced,
    updatePricingRow,
    removePricingRow,
    appendPricingRow,
    discardPricingDraft,
    savePricing,
  };
}

export function SettingsStatsBudgetSection({
  settings,
  patch,
  ctrl,
}: {
  settings: AppSettings | null;
  patch: (next: Partial<AppSettings>) => void | Promise<void>;
  ctrl: SettingsStatsBudgetController;
}) {
  const {
    rate,
    setRateDraft,
    commitRate,
    guardEnabled,
    dailySpendGuard,
    guardError,
    setDailySpendGuardDraft,
    commitDailySpendGuard,
    toggleDailySpendGuard,
    pricingRows,
    pricingDirty,
    savingPricing,
    pricingPreview,
    unpriced,
    updatePricingRow,
    removePricingRow,
    appendPricingRow,
    discardPricingDraft,
    savePricing,
  } = ctrl;

  return (
    <>
      {groupRows([
        <SubHeading key="heading" title="费用折算与预算防护" />,
        <Row key="rate" label="汇率（USD→CNY）" hint="用量页下次查询生效">
          <input
            type="number"
            aria-label="汇率（USD→CNY）"
            step={0.01}
            min={0.01}
            className={`${fieldFixed} w-24`}
            value={rate}
            onChange={(e) => setRateDraft(e.target.value)}
            onBlur={commitRate}
            onKeyDown={(e) => {
              if (
                e.key !== "Enter" ||
                imeBlocksEnter({
                  isComposing: e.nativeEvent.isComposing,
                  keyCode: e.nativeEvent.keyCode,
                  composingLock: false,
                })
              ) {
                return;
              }
              commitRate();
            }}
          />
        </Row>,
        <Row
          key="guard"
          label="每日花费安全上限（美元）"
          hint="今日估算 API 花费达到该值后，启动新对话或定时任务前拦下提醒；关闭右侧开关才取消限制"
        >
          <div className="flex flex-col items-end gap-1">
            <div className="flex items-center gap-2.5">
              <input
                type="number"
                aria-label="每日花费安全上限（美元）"
                step={0.5}
                min={0.01}
                placeholder="不限"
                className={`${fieldFixed} w-24`}
                value={dailySpendGuard}
                onChange={(e) => setDailySpendGuardDraft(e.target.value)}
                onBlur={commitDailySpendGuard}
                onKeyDown={(e) => {
                  if (
                    e.key !== "Enter" ||
                    imeBlocksEnter({
                      isComposing: e.nativeEvent.isComposing,
                      keyCode: e.nativeEvent.keyCode,
                      composingLock: false,
                    })
                  ) {
                    return;
                  }
                  commitDailySpendGuard();
                }}
              />
              <Toggle
                label="启用每日花费安全上限"
                checked={guardEnabled}
                onChange={toggleDailySpendGuard}
              />
            </div>
            {guardError && (
              <p role="status" className="max-w-xs text-right text-xs text-err-text">
                {guardError}
              </p>
            )}
          </div>
        </Row>,
        <Row
          key="overage"
          label="撞超额扣费前自动拦截"
          hint="开启后：检测到官方订阅窗口已满（≥99.5%）或中转钱包余额见底（≤0）时，启动前拦下提醒"
        >
          <Toggle
            label="撞超额扣费前自动拦截"
            checked={Boolean(settings?.stopBeforePaidOverage)}
            onChange={(checked) => patch({ stopBeforePaidOverage: checked })}
          />
        </Row>,
        <Card
          key="pricing"
          title="自定义定价"
          hint="按模型名前缀匹配，盖过公共模型库和内置价目；单位：每百万 token"
          action={
            (pricingDirty || savingPricing) && (
              <div className="flex items-center gap-2">
                {pricingDirty && (
                  <span className="text-micro text-l4" data-pricing-state="dirty">
                    未保存草稿
                  </span>
                )}
                {pricingDirty && !savingPricing && (
                  <button
                    type="button"
                    onClick={discardPricingDraft}
                    className={ghostActionClass}
                  >
                    恢复已保存
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void savePricing()}
                  disabled={!pricingDirty && savingPricing}
                  className={rowActionClass}
                >
                  {savingPricing && !pricingDirty ? "保存中…" : "保存"}
                </button>
              </div>
            )
          }
        >
          {pricingRows.length === 0 && (
            <p className="px-1 py-1 text-xs text-l4">
              还没有自定义价目。用量页算不出价或价格不对时再加
            </p>
          )}
          {pricingRows.length > 0 && (
            <div className="overflow-x-auto pb-1">
              <div className="min-w-[34rem]">
                <div className={`${PRICING_GRID} mb-1 px-1 text-xs text-l4`}>
                  <span>模型前缀</span>
                  <span>币种</span>
                  <span>输入</span>
                  <span>输出</span>
                  <span title="命中缓存的输入；不填按输入价 1 折">缓存读</span>
                  <span title="写入缓存的输入；不填按输入价">缓存写</span>
                  <span />
                </div>
                <div className="space-y-2">
                  {pricingRows.map((row, i) => {
                    const update = (change: Partial<PricingRow>) => updatePricingRow(i, change);
                    const input = Number(row.input);
                    const hasInput = row.input.trim() !== "" && Number.isFinite(input);
                    const preview = pricingPreview[row.prefix.trim()];
                    const problem = pricingRowProblem(row);
                    return (
                      <div key={i}>
                        <div className={PRICING_GRID}>
                          <input
                            className={`${fieldFixed} w-full`}
                            aria-label="模型前缀"
                            placeholder="如 kimi-k3"
                            value={row.prefix}
                            onChange={(e) => update({ prefix: e.target.value })}
                          />
                          <MenuSelect
                            aria-label="币种"
                            className="w-full"
                            menuMinWidth={120}
                            value={row.currency}
                            onChange={(v) => update({ currency: v as PricingRow["currency"] })}
                            options={[
                              { value: "USD", label: "美元 $" },
                              { value: "CNY", label: "人民币 ¥" },
                            ]}
                          />
                          <input
                            className={`${fieldFixed} w-full`}
                            aria-label="输入价"
                            inputMode="decimal"
                            value={row.input}
                            onChange={(e) => update({ input: e.target.value })}
                          />
                          <input
                            className={`${fieldFixed} w-full`}
                            aria-label="输出价"
                            inputMode="decimal"
                            value={row.output}
                            onChange={(e) => update({ output: e.target.value })}
                          />
                          <input
                            className={`${fieldFixed} w-full`}
                            aria-label="缓存读价"
                            inputMode="decimal"
                            placeholder={hasInput ? priceLabel(input * 0.1) : "输入 1 折"}
                            value={row.cacheRead}
                            onChange={(e) => update({ cacheRead: e.target.value })}
                          />
                          <input
                            className={`${fieldFixed} w-full`}
                            aria-label="缓存写价"
                            inputMode="decimal"
                            placeholder={hasInput ? priceLabel(input) : "同输入"}
                            value={row.cacheWrite}
                            onChange={(e) => update({ cacheWrite: e.target.value })}
                          />
                          <button
                            type="button"
                            aria-label={`删除 ${row.prefix || "该行"}`}
                            className="flex h-7 w-7 items-center justify-center rounded-sm text-xs text-l4 hover:bg-hover hover:text-err-text"
                            onClick={() => removePricingRow(i)}
                          >
                            <X size={13} strokeWidth={1.8} aria-hidden="true" />
                          </button>
                        </div>
                        {problem ? (
                          <p className="mt-1 px-1 text-xs text-err-text">{problem}</p>
                        ) : (
                          preview && (
                            <p className="mt-1 flex flex-wrap items-center gap-x-2 px-1 text-xs text-l4">
                              <span>
                                {preview.base
                                  ? `不填时按 $${priceLabel(preview.base.input)} / $${priceLabel(preview.base.output)}（${
                                      preview.base.source === "builtin" ? "内置价目" : "公共模型库"
                                    }）`
                                  : "内置价目和公共模型库里都查不到这个模型"}
                              </span>
                              {preview.base && !row.input.trim() && !row.output.trim() && row.currency === "USD" && (
                                <button
                                  type="button"
                                  className="text-l3 underline-offset-2 hover:text-l1 hover:underline"
                                  onClick={() =>
                                    update({
                                      input: priceLabel(preview.base!.input),
                                      output: priceLabel(preview.base!.output),
                                      cacheRead: priceLabel(preview.base!.cacheRead),
                                      cacheWrite: priceLabel(preview.base!.cacheWrite),
                                    })
                                  }
                                >
                                  照这个价改
                                </button>
                              )}
                              <span>·</span>
                              <span className="min-w-0 truncate" title={preview.matched.map((m) => m.model).join("、")}>
                                {preview.matchedCount === 0
                                  ? "用量里还没有这个前缀的模型"
                                  : `管到用量里 ${preview.matched
                                      .slice(0, 3)
                                      .map((m) => m.model)
                                      .join("、")}${preview.matchedCount > 3 ? ` 等 ${preview.matchedCount} 个模型` : ""}`}
                              </span>
                              {row.currency === "CNY" && hasInput && (
                                <>
                                  <span>·</span>
                                  <span>按汇率 {rate || "7.2"} 折成美元记账</span>
                                </>
                              )}
                            </p>
                          )
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
          <button
            type="button"
            className={`${rowActionClass} mt-2`}
            onClick={() => appendPricingRow()}
          >
            ＋ 添加模型
          </button>
          {(() => {
            const listed = new Set(pricingRows.map((r) => r.prefix.trim().toLowerCase()));
            const pending = (unpriced ?? []).filter(
              (m) => !listed.has(m.model.toLowerCase()),
            );
            if (unpriced === null || pending.length === 0) return null;
            return (
              <div className="mt-3">
                <p className="mb-1 px-1 text-micro font-medium text-l3">
                  用量里查不到价格的模型
                  <span className="ml-1.5 font-normal text-l4">这些模型的花费没算进用量页</span>
                </p>
                <ul>
                  {pending.map((m) => (
                    <li
                      key={m.model}
                      className="flex items-center gap-3 rounded-md px-1 py-1 text-xs hover:bg-hover"
                    >
                      <span className="min-w-0 flex-1 truncate font-mono text-l2">{m.model}</span>
                      <span className="shrink-0 text-l4">
                        {compactTokens(m.tokens)} token · 最近 {m.lastDay}
                      </span>
                      <button
                        type="button"
                        className={`${ghostActionClass} shrink-0`}
                        onClick={() => appendPricingRow(m.model)}
                      >
                        填价
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            );
          })()}
        </Card>,
      ])}
    </>
  );
}
