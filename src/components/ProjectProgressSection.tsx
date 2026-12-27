import { Check } from "lucide-react";
import type { FlowProgress, FlowProgressItem } from "../flow-resume";

const SEGMENT: Record<FlowProgressItem["state"], string> = {
  saved: "bg-ok-text/70",
  active: "bg-cta",
  next: "bg-hairline",
  later: "bg-hairline",
  covered: "bg-ok-text/30",
  skipped: "bg-hairline",
};

/** 概览里的「整体进度」：一条分段进度，下面按顺序列出每一步；点已保存的打开成果，点其余的去那一步 */
export default function ProjectProgressSection({ progress, onOpenFile, onOpenStep }: {
  progress: FlowProgress;
  onOpenFile: (relPath: string) => void;
  onOpenStep: (item: FlowProgressItem) => void;
}) {
  const { saved, covered, total } = progress;
  return (
    <div className="px-1.5">
      <div className="flex items-baseline gap-2">
        <span className="text-sm font-medium tabular-nums text-l1">{saved + covered} / {total} 步</span>
        <span className="text-micro text-l3">{covered > 0 ? `其中 ${covered} 步手上已有材料` : saved === total ? "全部已保存进项目" : "已保存进项目"}</span>
      </div>
      <div className="mt-2 flex gap-0.5" role="img" aria-label={`共 ${total} 步，已保存 ${saved} 步${covered > 0 ? `，${covered} 步手上已有材料` : ""}`}>
        {progress.items.map((item) => (
          <span key={item.index} className={`h-1 min-w-1 flex-1 rounded-full ${SEGMENT[item.state]}`} />
        ))}
      </div>
      <ol className="-mx-1.5 mt-2">
        {progress.items.map((item) => {
          const current = item.state === "active" || item.state === "next";
          return (
            <li key={item.index}>
              <button
                type="button"
                data-progress-step={item.state}
                title={item.file ? `打开 ${item.file}` : `去「${item.name}」`}
                onClick={() => (item.file ? onOpenFile(item.file) : onOpenStep(item))}
                className="flex w-full items-baseline gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-hover"
              >
                <span className="flex w-4 shrink-0 justify-center self-center tabular-nums text-micro text-l4" aria-hidden="true">
                  {item.state === "saved" ? <Check size={12} strokeWidth={2} className="text-ok-text" /> : item.index + 1}
                </span>
                <span className="min-w-0 flex-1">
                  <span className={`block truncate ${current ? "font-medium text-l1" : item.state === "saved" ? "text-l2" : "text-l3"}`}>{item.name}</span>
                  {item.waiting && <span className="block truncate text-micro text-l3">{item.waiting}</span>}
                </span>
                {item.note && (
                  <span className={`shrink-0 text-micro tabular-nums ${item.state === "active" ? "text-cta-pill-text" : "text-l4"}`}>{item.note}</span>
                )}
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
