/** PDF 预览顶上的返回条：从稿件引用跳过来时才有；原句对不上时在这里说明。 */
import type { EvidenceJump } from "../citation-evidence";
import type { QuoteCheck } from "../pdf-search";
import { quietActionClass } from "./PageFrame";

function checkText(check: QuoteCheck | null): string | null {
  switch (check?.status) {
    case "elsewhere":
      return `登记的原句在第 ${check.page} 页，不在登记的那一页`;
    case "missing":
      return "登记的原句在这份 PDF 里没有找到，请核对";
    case "unknown":
      return "这份 PDF 取不出文字，原句没法自动核对";
    default:
      return null;
  }
}

export default function EvidenceReturnBar({ from, check, onBack }: {
  from: EvidenceJump["from"] | null;
  check: QuoteCheck | null;
  onBack: () => void;
}) {
  if (!from) return null;
  const note = checkText(check);
  return (
    <div data-evidence-return="1" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-hairline bg-strip px-3 py-1 text-xs text-l2">
      <button type="button" className={quietActionClass} onClick={onBack}>
        回到 {from.path.split(/[\\/]/).pop()}{from.line ? ` 第 ${from.line} 行` : ""}
      </button>
      {note && <span role="status" className="text-warn-text">{note}</span>}
    </div>
  );
}
