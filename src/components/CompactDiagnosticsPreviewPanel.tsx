import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { FileArchive } from "lucide-react";
import { collectFrontendDiagnostics } from "../diagnostics";
import {
  cancelOutboundFeedback,
  scrubCompactDiagnosticText,
  type CompactDiagnosticsPreviewDto,
} from "../outbound-boundaries";
import { toast } from "../toast";
import { Checkbox, rowActionClass } from "./PageFrame";

export default function CompactDiagnosticsPreviewPanel({
  disabled,
  onAttachPath,
  onExportFull,
}: {
  disabled: boolean;
  onAttachPath: (path: string) => void;
  onExportFull?: () => void;
}) {
  const [preview, setPreview] = useState<CompactDiagnosticsPreviewDto | null>(null);
  const [excluded, setExcluded] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  async function openPreview(nextExcluded = excluded) {
    if (busy || disabled) return;
    setBusy(true);
    try {
      const dto = await invoke<CompactDiagnosticsPreviewDto>("preview_compact_diagnostics", {
        frontend: collectFrontendDiagnostics(),
        excludedSections: nextExcluded,
      });
      setPreview(dto);
    } catch (err) {
      toast(String(err), "error");
    } finally {
      setBusy(false);
    }
  }

  async function confirmExportCompact() {
    if (busy || disabled) return;
    setBusy(true);
    try {
      const path = await invoke<string>("export_compact_diagnostics_bundle", {
        frontend: collectFrontendDiagnostics(),
        excludedSections: excluded,
      });
      setPreview(null);
      onAttachPath(path);
      toast("已附上精简诊断包（不含日志、路径、私密标题与研究内容）", "success");
    } catch (err) {
      toast(String(err), "error");
    } finally {
      setBusy(false);
    }
  }

  function handleCancelPreview() {
    cancelOutboundFeedback();
    setPreview(null);
  }

  function toggleSection(sectionId: string, include: boolean) {
    const next = include ? excluded.filter((x) => x !== sectionId) : [...new Set([...excluded, sectionId])];
    setExcluded(next);
    void openPreview(next);
  }

  return (
    <div className="inline-flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          className={`${rowActionClass} gap-1.5`}
          disabled={disabled || busy}
          onClick={() => void openPreview()}
          title="默认生成本机可读的精简诊断预览（不含日志、路径与研究内容），可剔除字段后再附上"
        >
          <FileArchive size={13} strokeWidth={1.8} aria-hidden="true" />
          {busy ? "正在准备…" : "精简诊断包"}
        </button>
        {onExportFull && (
          <button
            type="button"
            className="rounded-md px-1.5 py-1 text-micro text-l3 underline hover:text-l1 disabled:opacity-50"
            disabled={disabled || busy}
            onClick={onExportFull}
            title="另选导出含应用诊断日志与子孙进程生命周期的完整诊断包"
          >
            完整诊断包（另选）
          </button>
        )}
      </div>
      {preview && (
        <div className="mt-1 rounded-md border border-hairline bg-strip p-2.5 text-micro text-l2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-l1">精简诊断预览（默认不含日志与研究内容）</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void confirmExportCompact()}
                className="rounded border border-hairline bg-cta/10 px-2 py-0.5 font-medium text-cta-pill-text hover:bg-cta/20"
              >
                确认附上精简诊断
              </button>
              <button
                type="button"
                onClick={handleCancelPreview}
                className="text-l4 hover:text-l1"
              >
                取消（不生成不外发）
              </button>
            </div>
          </div>
          <div className="mt-1.5 flex flex-wrap gap-3">
            {preview.sections.map((sec) => (
              <Checkbox
                key={sec.id}
                checked={sec.included}
                onChange={(checked) => toggleSection(sec.id, checked)}
                label={<span className="text-micro text-l2">{sec.label}</span>}
              />
            ))}
          </div>
          <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded border border-hairline bg-canvas p-2 font-mono text-micro text-l2">
            {scrubCompactDiagnosticText(preview.combinedJson)}
          </pre>
        </div>
      )}
    </div>
  );
}
