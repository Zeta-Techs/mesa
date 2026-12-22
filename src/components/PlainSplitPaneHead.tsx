import { X } from "lucide-react";

/** 不同项目的两段对话并排看时的栏头：只标出是哪段、在哪个目录，不带传话与指挥操作 */
export default function PlainSplitPaneHead({
  title,
  cwd,
  onClose,
}: {
  title: string;
  cwd: string | null;
  onClose: () => void;
}) {
  return (
    <div
      data-plain-split-head="1"
      className="flex h-8 shrink-0 items-center gap-2 border-b border-hairline px-3 text-xs text-l2"
    >
      <span className="truncate font-medium text-l1">{title}</span>
      {cwd && <span className="min-w-0 flex-1 truncate text-micro text-l4" title={cwd}>{cwd}</span>}
      <button
        type="button"
        onClick={onClose}
        title="收起这一栏，对话继续运行"
        aria-label="收起这一栏"
        className="ml-auto shrink-0 rounded p-0.5 text-l3 hover:bg-hover hover:text-l1"
      >
        <X size={13} aria-hidden="true" />
      </button>
    </div>
  );
}
