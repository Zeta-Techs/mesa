import { useEffect, useState } from "react";
import { Check, Copy, FileText, LogOut, Save } from "lucide-react";
import { Modal } from "./Modal";

/**
 * 多栏协作桌「收桌决策纪要」预览与按需落盘弹窗：
 * - 基于本桌真实跨栏往来记录、机械核验结论、增量改动文件与各栏最新结论生成 Markdown 纪要（零额外调 AI、零自动偷偷写盘）；
 * - 用户可在文本框中自由增删修改，仅在点击「保存纪要」时才由后端脱敏写入项目 `.ccode/local/desk-notes/`（或配置目录 `desk-notes/`）。
 */
export default function CollabDeskSummaryModal({
  open,
  initialMarkdown,
  exitMode,
  saving = false,
  onClose,
  onExitWithoutSave,
  onSave,
  onCopySuccess,
}: {
  open: boolean;
  initialMarkdown: string;
  /** true = 点「退出协作桌」时触发（提供「不保存直接退出」与「保存并退出」）；false = 从顶条 ⋯ 随时打开预览 */
  exitMode: boolean;
  saving?: boolean;
  onClose: () => void;
  onExitWithoutSave: () => void;
  onSave: (markdown: string, shouldExit: boolean) => Promise<void> | void;
  onCopySuccess?: () => void;
}) {
  const [draft, setDraft] = useState(initialMarkdown);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (open) {
      setDraft(initialMarkdown);
      setCopied(false);
    }
  }, [open, initialMarkdown]);

  async function handleCopy() {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(draft);
      }
      setCopied(true);
      onCopySuccess?.();
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      /* 剪贴板权限受限时静默忽略 */
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title={
        <span className="inline-flex items-center gap-1.5">
          <FileText size={15} strokeWidth={1.8} aria-hidden="true" className="text-cta" />
          <span>{exitMode ? "收桌决策纪要（点保存才落盘）" : "本桌协作决策纪要"}</span>
        </span>
      }
      description="已汇总本桌各栏分工、跨栏指令、机械核验结果与改动清单；可先编辑再复制或保存，不点保存不会写入任何文件。"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div>
            {exitMode ? (
              <button
                type="button"
                data-desk-summary-skip-exit="1"
                onClick={onExitWithoutSave}
                className="inline-flex h-8 items-center gap-1.5 rounded-md border border-field bg-canvas px-3 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
              >
                <LogOut size={12.5} strokeWidth={1.8} aria-hidden="true" />
                <span>不保存直接退出</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={onClose}
                className="inline-flex h-8 items-center rounded-md border border-field bg-canvas px-3 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
              >
                关闭
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-desk-summary-copy="1"
              onClick={() => void handleCopy()}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-field bg-canvas px-3 text-xs text-l1 transition-colors hover:bg-hover"
            >
              {copied ? (
                <Check size={12.5} strokeWidth={2} aria-hidden="true" className="text-done" />
              ) : (
                <Copy size={12.5} strokeWidth={1.8} aria-hidden="true" />
              )}
              <span>{copied ? "已复制" : "复制纪要"}</span>
            </button>
            <button
              type="button"
              data-desk-summary-save="1"
              disabled={saving || !draft.trim()}
              onClick={() => void onSave(draft, exitMode)}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-cta-bd bg-cta px-3 text-xs font-medium text-cta-text transition-colors hover:brightness-105 disabled:opacity-40"
            >
              <Save size={12.5} strokeWidth={1.8} aria-hidden="true" />
              <span>{saving ? "保存中…" : exitMode ? "保存纪要并退出" : "保存纪要"}</span>
            </button>
          </div>
        </div>
      }
    >
      <div className="space-y-2">
        <textarea
          data-desk-summary-textarea="1"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          rows={15}
          aria-label="协作桌决策纪要正文"
          className="w-full resize-y rounded-lg border border-field bg-inset/40 p-3 font-mono text-xs leading-relaxed text-l1 outline-none focus:border-cta"
        />
        <p className="text-micro text-l4">
          保存位置：项目内落盘至 <code>.ccode/local/desk-notes/</code>（自动免进 Git 脏状态，所有内容出站均做敏感凭据脱敏）。
        </p>
      </div>
    </Modal>
  );
}
