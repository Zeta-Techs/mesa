import { useEffect, useMemo, useRef, useState } from "react";
import { MessageSquarePlus, X } from "lucide-react";
import { createImeLock } from "../ime-guard";
import {
  formatReviewAnnotations,
  splitPlanSections,
  type ReviewAnnotation,
} from "../inline-review";

/**
 * 原生模式（Codex / ACP）先出方案收尾方案卡：
 * 方案正文已在上方对话流完整排好，卡片保持紧凑不重复铺全文，默认提供「逐段批注」「按方案开工（帮我批准 / 请求批准）」「继续讨论」；
 * 点「逐段批注」可在卡片内按章节逐条写意见，一键打包发回继续改方案（仍在先出方案内，不切权限）。
 */
export default function NativePlanReadyCard({
  agentLabel,
  planText,
  canAuto,
  canAsk,
  onStart,
  onRevise,
  onDismiss,
}: {
  agentLabel: string;
  planText: string;
  canAuto: boolean;
  canAsk: boolean;
  onStart: (tier: "auto" | "ask") => Promise<void>;
  onRevise: (text: string) => void | string | null | Promise<string | null | void>;
  onDismiss: () => void;
}) {
  const sections = useMemo(() => splitPlanSections(planText), [planText]);
  const [annotateOpen, setAnnotateOpen] = useState(false);
  const [activeSec, setActiveSec] = useState<string | null>(null);
  const [secDraft, setSecDraft] = useState("");
  const [annotations, setAnnotations] = useState<ReviewAnnotation[]>([]);
  const [startingTier, setStartingTier] = useState<"auto" | "ask" | null>(null);
  const [revising, setRevising] = useState(false);
  const [reviseError, setReviseError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const secImeRef = useRef(createImeLock());
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      secImeRef.current.dispose();
    };
  }, []);

  async function handleStart(tier: "auto" | "ask") {
    if (startingTier || revising) return;
    setStartingTier(tier);
    try {
      await onStart(tier);
    } finally {
      if (mountedRef.current) setStartingTier(null);
    }
  }

  function addSectionAnnotation(sec: { id: string; heading: string; body: string }) {
    if (!secDraft.trim() || revising) return;
    setAnnotations((prev) => [
      ...prev,
      {
        id: `${sec.id}:${Date.now()}`,
        source: `方案 · ${sec.heading}`,
        excerpt: sec.body || sec.heading,
        comment: secDraft.trim(),
      },
    ]);
    setSecDraft("");
    setActiveSec(null);
    setReviseError(null);
  }

  async function submitAnnotations() {
    if (annotations.length === 0 || revising || startingTier) return;
    const text = formatReviewAnnotations(annotations, "请按以下方案批注修改方案，先不开工：");
    if (!text) return;
    setRevising(true);
    setReviseError(null);
    try {
      const err = await Promise.resolve(onRevise(text));
      if (!mountedRef.current) return;
      if (typeof err === "string" && err.trim()) {
        setReviseError(err.trim());
        return;
      }
      setAnnotations([]);
      setAnnotateOpen(false);
    } catch (reason) {
      if (mountedRef.current) {
        setReviseError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      if (mountedRef.current) setRevising(false);
    }
  }

  return (
    <div
      data-acp-plan-bar="1"
      className="relative mb-3 overflow-hidden rounded-xl border border-composer-edge bg-composer shadow-[0_8px_24px_-12px_rgb(0_0_0/0.42)]"
    >
      <div className="flex flex-wrap items-center gap-2 px-3.5 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium text-l1">
            {agentLabel} 写好了方案，等你决定要不要开工
          </div>
          <div className="mt-0.5 text-micro text-l4">
            {sections.length > 1 ? `已识别 ${sections.length} 个章节 · ` : ""}
            确认后将无重启切出先出方案并直接实施
          </div>
        </div>
        {sections.length > 0 && (
          <button
            type="button"
            disabled={Boolean(startingTier)}
            onClick={() => {
              setAnnotateOpen((v) => !v);
              setActiveSec(null);
            }}
            className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-2 text-micro transition-colors disabled:opacity-45 ${
              annotateOpen
                ? "border-field bg-seg-sel text-l1"
                : "border-hairline bg-canvas/70 text-l2 hover:border-field hover:bg-hover hover:text-l1"
            }`}
          >
            <MessageSquarePlus size={12} aria-hidden="true" />
            <span>{annotateOpen ? "收起批注" : "逐段批注"}</span>
            {annotations.length > 0 && (
              <span className="ml-0.5 rounded-full border border-hairline bg-inset px-1.5 font-mono text-micro text-l2">
                {annotations.length}
              </span>
            )}
          </button>
        )}
      </div>

      {annotateOpen && sections.length > 0 && (
        <div className="border-t border-hairline/70 bg-canvas/60 px-3.5 py-2.5">
          <div data-plan-annotate-list="1" className="max-h-64 space-y-2 overflow-y-auto ccode-chat-scroll">
            {sections.map((sec) => (
              <div key={sec.id} className="ccode-well rounded-lg border border-hairline px-2.5 py-2">
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-xs font-medium text-l1">{sec.heading}</span>
                  <button
                    type="button"
                    onClick={() => {
                      setActiveSec(sec.id);
                      setSecDraft("");
                    }}
                    className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1"
                  >
                    <MessageSquarePlus size={11} aria-hidden="true" />
                    <span>批注</span>
                  </button>
                </div>
                {sec.body && (
                  <div className="mt-1 line-clamp-3 whitespace-pre-wrap break-words text-xs leading-5 text-l3">
                    {sec.body}
                  </div>
                )}
                {activeSec === sec.id && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      addSectionAnnotation(sec);
                    }}
                    className="mt-2 flex items-center gap-1.5 border-t border-hairline pt-1.5"
                  >
                    <input
                      autoFocus
                      value={secDraft}
                      onChange={(e) => setSecDraft(e.target.value)}
                      onCompositionStart={secImeRef.current.onCompositionStart}
                      onCompositionEnd={secImeRef.current.onCompositionEnd}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && secImeRef.current.blocksKey(e)) e.preventDefault();
                      }}
                      aria-label={`批注方案：${sec.heading}`}
                      placeholder="写下对这一节的修改意见…"
                      className="h-7 min-w-0 flex-1 bg-transparent text-xs text-l1 caret-l1 outline-none placeholder:text-l4"
                    />
                    <button
                      type="submit"
                      disabled={!secDraft.trim()}
                      className="rounded-md border border-cta-bd bg-cta px-2 py-0.5 text-micro font-medium text-cta-text shadow-[inset_0_1px_0_rgb(255_255_255/0.16)] hover:brightness-105 disabled:opacity-40"
                    >
                      添加
                    </button>
                    <button
                      type="button"
                      aria-label="取消这一节批注"
                      onClick={() => setActiveSec(null)}
                      className="rounded p-1 text-l4 hover:bg-hover hover:text-l1"
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  </form>
                )}
              </div>
            ))}
          </div>
          {annotations.length > 0 && (
            <div
              data-plan-annotations="1"
              className="mt-2 rounded-lg border border-hairline bg-composer px-2.5 py-2 text-xs"
            >
              <div className="mb-1 flex items-center gap-2">
                <span className="font-medium text-l1">已添加 {annotations.length} 条方案批注</span>
                <button
                  type="button"
                  disabled={revising || Boolean(startingTier)}
                  onClick={() => void submitAnnotations()}
                  className="ml-auto rounded-md border border-cta-bd bg-cta px-2.5 py-1 text-micro font-medium text-cta-text shadow-[inset_0_1px_0_rgb(255_255_255/0.16)] hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {revising ? "正在送达…" : "按批注改方案"}
                </button>
                <button
                  type="button"
                  disabled={revising || Boolean(startingTier)}
                  onClick={() => setAnnotations([])}
                  className="rounded px-1.5 py-1 text-micro text-l4 hover:bg-hover hover:text-l2 disabled:opacity-40"
                >
                  清空
                </button>
              </div>
              {reviseError && (
                <div role="alert" className="mb-1 text-micro text-err-text">
                  {reviseError}
                </div>
              )}
              <ul className="space-y-1">
                {annotations.map((a) => (
                  <li key={a.id} className="flex items-start gap-1.5 text-micro text-l2">
                    <span className="min-w-0 flex-1">
                      <span className="font-medium text-l3">{a.source}</span>：{a.comment}
                    </span>
                    <button
                      type="button"
                      aria-label="删除这条方案批注"
                      onClick={() => setAnnotations((prev) => prev.filter((item) => item.id !== a.id))}
                      className="shrink-0 rounded p-0.5 text-l4 hover:bg-hover hover:text-l1"
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 border-t border-hairline/70 px-3.5 py-2 text-xs">
        <span className="mr-auto text-micro text-l4">
          {startingTier ? "正在切换权限并开始实施…" : "也可以直接在下方输入框提出修改意见"}
        </span>
        <button
          type="button"
          disabled={Boolean(startingTier)}
          onClick={onDismiss}
          className="rounded px-2 py-1 text-xs text-l4 hover:bg-hover hover:text-l2 disabled:opacity-45"
        >
          继续讨论
        </button>
        {canAsk && (
          <button
            type="button"
            disabled={Boolean(startingTier)}
            onClick={() => void handleStart("ask")}
            className={
              canAuto
                ? "rounded-md border border-hairline bg-canvas/55 px-2.5 py-1 text-xs text-l2 transition-colors hover:border-field hover:bg-hover hover:text-l1 disabled:opacity-45"
                : "ccode-decision-primary rounded-md border border-cta-bd bg-cta px-2.5 py-1 text-xs font-medium text-cta-text shadow-[inset_0_1px_0_rgb(255_255_255/0.18)] hover:brightness-105 disabled:opacity-45"
            }
          >
            按方案开工（请求批准）
          </button>
        )}
        {canAuto && (
          <button
            type="button"
            disabled={Boolean(startingTier)}
            onClick={() => void handleStart("auto")}
            className="ccode-decision-primary rounded-md border border-cta-bd bg-cta px-2.5 py-1 text-xs font-medium text-cta-text shadow-[inset_0_1px_0_rgb(255_255_255/0.18)] hover:brightness-105 disabled:opacity-45"
          >
            按方案开工（帮我批准）
          </button>
        )}
      </div>
    </div>
  );
}
