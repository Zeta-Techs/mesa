import { useEffect, useRef, useState } from "react";
import { SlidersHorizontal } from "lucide-react";
import { formatBalanceAmount } from "../gateway-balance";
import { parseWalletBudgetInput, setWalletBudget } from "../wallet-budget";

/**
 * 预付钱包详情卡内的「参考满额」就地设置行（侧栏圆环浮层与聊天底栏浮层共用）：
 * - 未设置时为一行轻按钮「设参考满额（按百分比看余量）」；
 * - 设置后显示当前满额与「修改 / 清除」，展开即原地输入保存，清空即退回纯余额模式。
 */
export default function WalletBudgetInlineEditor({
  budgetKey,
  currency,
  budget,
}: {
  budgetKey: string;
  currency: string;
  budget: number | null;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  const sym = currency === "CNY" ? "¥" : currency === "USD" ? "$" : "";

  function openEditor() {
    setDraft(budget != null ? String(budget) : "");
    setEditing(true);
  }

  function commit() {
    const parsed = parseWalletBudgetInput(draft);
    setWalletBudget(budgetKey, parsed);
    setEditing(false);
  }

  if (editing) {
    return (
      <div className="mt-2 rounded-lg border border-hairline bg-inset/70 p-2">
        <div className="mb-1.5 flex items-center justify-between gap-2 text-micro text-l3">
          <span>参考满额（留空即回纯余额）</span>
        </div>
        <div className="flex items-center gap-1.5">
          <div className="flex h-7 min-w-0 flex-1 items-center gap-1 rounded-md border border-field bg-canvas px-2">
            {sym && <span className="shrink-0 text-micro text-l4">{sym}</span>}
            <input
              ref={inputRef}
              type="text"
              inputMode="decimal"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commit();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setEditing(false);
                }
              }}
              placeholder={currency === "CNY" ? "如 5000" : "如 100"}
              aria-label="预付钱包参考满额"
              className="min-w-0 flex-1 bg-transparent text-xs tabular-nums text-l1 outline-none placeholder:text-l4"
            />
          </div>
          <button
            type="button"
            onClick={commit}
            className="h-7 shrink-0 rounded-md bg-cta px-2 text-micro font-medium text-cta-text transition-opacity hover:opacity-90"
          >
            保存
          </button>
          <button
            type="button"
            onClick={() => setEditing(false)}
            className="h-7 shrink-0 rounded-md px-1.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            取消
          </button>
        </div>
      </div>
    );
  }

  if (budget != null) {
    return (
      <div className="mt-1.5 flex items-center justify-between gap-2 text-micro text-l4">
        <span className="truncate tabular-nums">
          参考满额 {formatBalanceAmount(budget, currency)}
        </span>
        <span className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={openEditor}
            className="rounded px-1 py-0.5 text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            修改
          </button>
          <button
            type="button"
            onClick={() => setWalletBudget(budgetKey, null)}
            className="rounded px-1 py-0.5 text-l4 transition-colors hover:bg-hover hover:text-l1"
          >
            清除
          </button>
        </span>
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={openEditor}
      className="mt-2 flex h-7 w-full items-center gap-1.5 rounded-md px-1.5 text-left text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
    >
      <SlidersHorizontal size={11} strokeWidth={1.7} aria-hidden="true" className="shrink-0" />
      <span>设参考满额，按百分比看余量</span>
    </button>
  );
}
