import { MessagesSquare, TriangleAlert } from "lucide-react";
import type { GroupConsultSummaryDto } from "../project-group";

/**
 * §17.5 群里研讨线程卡：
 * - 展示参与人数、回答进度、每位成员各自一句结论；
 * - 同模型族两位同场时温和提示一句；
 * - 点击打开宽屏研讨页对照查看；Mesa 绝不替他们写总结、不投票。
 */
export default function GroupConsultCard({
  consult,
  onOpen,
}: {
  consult: GroupConsultSummaryDto;
  onOpen: (consultId: string) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onOpen(consult.id)}
      className="ccode-well block w-full rounded-xl border border-hairline px-3.5 py-3 text-left text-xs transition-colors hover:bg-hover/50"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <MessagesSquare size={14} strokeWidth={1.8} className="shrink-0 text-cta" aria-hidden="true" />
          <span className="truncate font-medium text-l1">{consult.title}</span>
          <span className="shrink-0 rounded-full bg-inset px-2 py-0.5 text-micro text-l3">
            研讨 · {consult.answeredCount}/{consult.memberCount} 位已答
          </span>
        </div>
        {consult.sameFamilyWarning && (
          <span className="inline-flex shrink-0 items-center gap-1 text-micro text-warn-text">
            <TriangleAlert size={12} strokeWidth={1.8} aria-hidden="true" />
            <span>含同模型族</span>
          </span>
        )}
      </div>

      {consult.question && (
        <p className="mt-1 truncate text-micro text-l3">议题：{consult.question}</p>
      )}

      <ul className="mt-2 space-y-1">
        {consult.conclusions.map((c) => (
          <li key={`${consult.id}:${c.name}`} className="flex items-baseline gap-1.5 text-micro">
            <span className="shrink-0 font-medium text-l1">{c.name}：</span>
            <span className={`min-w-0 flex-1 truncate ${c.answered ? "text-l2" : "text-l4"}`}>
              {c.conclusion}
            </span>
          </li>
        ))}
      </ul>
    </button>
  );
}
