import { useState } from "react";
import { FoldMark, fieldClass } from "./PageFrame";

/** 改模型在 CLI 选择器里的显示名：默认收成一行，点开逐个填；留空 = 「连接名 · 模型」 */
export function ModelDisplayNames({
  title,
  hint,
  models,
  names,
  connName,
  onChange,
}: {
  title: string;
  /** 写在展开后的一行说明（如只在设为全局后生效） */
  hint?: string | null;
  models: string[];
  names: Record<string, string>;
  connName: string;
  onChange: (names: Record<string, string>) => void;
}) {
  const [open, setOpen] = useState(false);
  const changed = models.filter((m) => names[m]?.trim()).length;
  return (
    <>
      <button
        type="button"
        className="flex items-center gap-1.5 text-l3 hover:text-l1"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <FoldMark open={open} />
        <span className="text-xs">{title}</span>
        {!open && changed > 0 && <span className="text-micro text-l3">已改 {changed} 个</span>}
      </button>
      {open && (
        <>
          {hint && <p className="mt-1.5 text-micro leading-4 text-l3">{hint}</p>}
          <div className="mt-2 grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 text-xs">
            {models.map((m) => (
              <div key={m} className="contents">
                <span className="truncate font-mono text-l2" title={m}>
                  {m}
                </span>
                <input
                  className={`${fieldClass} h-8 text-xs`}
                  aria-label={`${m} 在选择器里的显示名`}
                  placeholder={`${connName || "连接名"} · ${m}`}
                  value={names[m] ?? ""}
                  onChange={(e) => {
                    const next = { ...names };
                    if (e.target.value.trim()) next[m] = e.target.value;
                    else delete next[m];
                    onChange(next);
                  }}
                />
              </div>
            ))}
          </div>
        </>
      )}
    </>
  );
}
