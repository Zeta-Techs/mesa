import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { categoryLabel, contextFmtTokens, type ContextCategory, type ContextDetailGroup } from "../context-breakdown";

/** 上下文卡里的「延迟加载」几行：工具定义还没进上下文，不参与占比 */
export function DeferredRows({ rows }: { rows: ContextCategory[] }) {
  return (
    <div className="mt-1.5 space-y-1.5" title="用到时才加载，现在不占上下文">
      {rows.map((row) => (
        <div key={row.key} className="flex items-center gap-2 tabular-nums leading-[20px] text-l3">
          <span className="size-2 shrink-0 rounded-full border border-dashed border-l4" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{categoryLabel(row.key)}（延迟加载）</span>
          <span>{contextFmtTokens(row.tokens)}</span>
          <span className="w-[3.25rem] text-right text-l4">不占用</span>
        </div>
      ))}
    </div>
  );
}

/** 逐项明细：一类一行、点开看每一项各占多少，一次只展开一类 */
export default function ContextDetails({ groups }: { groups: ContextDetailGroup[] }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className="mt-2.5 border-t border-hairline/70 pt-1.5 text-xs">
      {groups.map((g) => {
        const shown = open === g.key;
        return (
          <div key={g.key}>
            <button
              type="button"
              aria-expanded={shown}
              className="-mx-1.5 flex h-7 w-[calc(100%+0.75rem)] items-center gap-1.5 rounded-md px-1.5 text-left text-l2 hover:bg-hover"
              onClick={() => setOpen(shown ? null : g.key)}
            >
              <ChevronRight
                size={12}
                strokeWidth={1.8}
                aria-hidden="true"
                className={`shrink-0 text-l4 transition-transform duration-150 ${shown ? "rotate-90" : ""}`}
              />
              <span className="min-w-0 flex-1 truncate">{categoryLabel(g.key)}</span>
              <span className="tabular-nums text-l4">{g.items.length} 项</span>
            </button>
            {shown && (
              <ul className="mb-1 max-h-40 space-y-1 overflow-y-auto pr-1 pl-[1.125rem] tabular-nums leading-[18px]">
                {g.items.map((item, i) => (
                  <li key={`${item.source ?? ""}|${item.name}|${i}`} className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-l2" title={item.name}>
                      {item.name}
                    </span>
                    {item.source && (
                      <span className="max-w-[6rem] shrink-0 truncate text-micro text-l4" title={item.source}>
                        {item.source}
                      </span>
                    )}
                    <span className="shrink-0 text-l3">{contextFmtTokens(item.tokens)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        );
      })}
    </div>
  );
}
