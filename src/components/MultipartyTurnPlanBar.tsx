import { CheckCircle2, FileText, Loader2, Square, TriangleAlert } from "lucide-react";
import ChatMarkdown from "./ChatMarkdown";
import type { MultipartyMessageDto, MultipartyRefCheck, MultipartyTurnGroup } from "../multiparty";

function formatDurationSec(ms?: number | null): string | null {
  if (!ms || ms < 500) return null;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms / 1000)}s`;
}

function howLabel(how?: string | null): string {
  if (how === "direct") return "直连只读";
  if (how === "readonly") return "只读 CLI";
  return "只读";
}

function RefChips({
  refs,
  cwd,
  onOpenFile,
}: {
  refs: readonly MultipartyRefCheck[];
  cwd?: string | null;
  onOpenFile?: (file: { path: string; root: string; line: number | null }) => void;
}) {
  if (refs.length === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5" aria-label="引用文件核验">
      {refs.map((r, idx) => {
        const ok = r.state === "ok";
        const canOpen = ok && Boolean(cwd && onOpenFile);
        const body = (
          <>
            <FileText size={10.5} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
            <span className="max-w-[14rem] truncate font-mono">{r.path}</span>
            {r.loc && <span className="text-l4">{r.loc}</span>}
            {!ok && <span className="text-warn-text">未找到</span>}
          </>
        );
        if (canOpen) {
          return (
            <button
              key={`${r.path}-${idx}`}
              type="button"
              onClick={() => onOpenFile!({ path: r.path, root: cwd!, line: null })}
              className="inline-flex items-center gap-1 rounded-md border border-hairline bg-canvas/75 px-1.5 py-0.5 text-micro text-l2 transition-colors hover:border-field hover:bg-hover hover:text-l1"
              title={`打开 ${r.path}`}
            >
              {body}
            </button>
          );
        }
        return (
          <span
            key={`${r.path}-${idx}`}
            className="inline-flex items-center gap-1 rounded-md border border-hairline/70 bg-canvas/50 px-1.5 py-0.5 text-micro text-l3"
          >
            {body}
          </span>
        );
      })}
    </div>
  );
}

function MemberBubble({
  reply,
  cwd,
  onOpenFile,
}: {
  reply: MultipartyMessageDto;
  cwd?: string | null;
  onOpenFile?: (file: { path: string; root: string; line: number | null }) => void;
}) {
  const name = reply.memberName?.trim() || "只读成员";
  const dur = formatDurationSec(reply.durationMs);
  const isError = reply.status === "error";
  const isCancelled = reply.status === "cancelled";

  return (
    <section
      data-multiparty-reply={reply.id}
      aria-label={`${name} 的只读回复`}
      className="rounded-xl border border-hairline bg-inset/35 px-3.5 py-2.5"
    >
      <div className="mb-1.5 flex flex-wrap items-center gap-2">
        <span
          className="flex size-5 shrink-0 items-center justify-center rounded-full border border-field bg-canvas text-micro font-medium text-l1"
          aria-hidden="true"
        >
          {name.slice(0, 1)}
        </span>
        <span className="text-xs font-medium text-l1">{name}</span>
        <span className="rounded bg-canvas/80 px-1.5 py-0.5 text-micro text-l3">
          {howLabel(reply.how)}
          {reply.memberModel ? ` · ${reply.memberModel}` : ""}
        </span>
        {dur && <span className="text-micro tabular-nums text-l4">{dur}</span>}
        {reply.injectedToHost && reply.status === "ok" && (
          <span className="ml-auto inline-flex items-center gap-1 text-micro text-l4">
            <CheckCircle2 size={11} strokeWidth={1.8} aria-hidden="true" />
            <span>已带入主对话</span>
          </span>
        )}
      </div>
      {isError ? (
        <p className="flex items-start gap-1.5 text-xs text-warn-text">
          <TriangleAlert size={13} strokeWidth={1.8} aria-hidden="true" className="mt-0.5 shrink-0" />
          <span>{reply.error || "只读调用失败"}</span>
        </p>
      ) : isCancelled ? (
        <p className="text-xs text-l4">{reply.error || "已停止本轮提问"}</p>
      ) : (
        <>
          <div className="text-xs leading-5 text-l1">
            <ChatMarkdown text={reply.text} cwd={cwd ?? undefined} />
          </div>
          <RefChips refs={reply.refs} cwd={cwd} onOpenFile={onOpenFile} />
        </>
      )}
    </section>
  );
}

/**
 * 聊天层多人对话时间线块：每轮先显示 `@` 用户气泡与「轮次计划条」（守则 4：问谁先显示，每人 ≤1 轮），
 * 下方紧接各位成员的只读流式 / 落库实名气泡。
 */
export default function MultipartyTurnPlanBar({
  turns,
  cwd,
  onCancelTurn,
  onOpenFile,
}: {
  turns: readonly MultipartyTurnGroup[];
  cwd?: string | null;
  onCancelTurn: (turnId: string) => void;
  onOpenFile?: (file: { path: string; root: string; line: number | null }) => void;
}) {
  if (turns.length === 0) return null;

  return (
    <div data-multiparty-timeline="1" className="mt-3 space-y-4">
      {turns.map((turn) => {
        const hasPendingInject =
          !turn.running &&
          turn.replies.some((r) => r.status === "ok" && !r.injectedToHost && r.text.trim().length > 0);
        const namesLabel = turn.targetNames.join(" · ");

        return (
          <div key={turn.turnId} data-multiparty-turn={turn.turnId} className="space-y-2.5">
            {turn.question && (
              <div className="flex justify-end">
                <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-sm border border-hairline bg-inset/80 px-3.5 py-2 text-sm leading-6 text-l1">
                  {turn.question}
                </div>
              </div>
            )}

            {/* 守则 4：轮次计划条——动手问之前先显问谁、共几位（每人 ≤1 轮），支持随时停止 */}
            <div
              data-multiparty-plan="1"
              role="status"
              className="flex flex-wrap items-center gap-2 rounded-lg border border-hairline/80 bg-inset/45 px-3 py-1.5 text-xs text-l2"
            >
              {turn.running ? (
                <Loader2 size={12.5} className="shrink-0 animate-spin text-cta" aria-hidden="true" />
              ) : (
                <span className="size-1.5 shrink-0 rounded-full bg-done" aria-hidden="true" />
              )}
              <span className="min-w-0 flex-1">
                {turn.running
                  ? `本轮将问 ${namesLabel}（共 ${turn.targetNames.length} 位，每人 ≤1 轮 · 只读）`
                  : `已问 ${namesLabel}（共 ${turn.targetNames.length} 位只读作答）`}
              </span>
              {turn.running ? (
                <button
                  type="button"
                  disabled={Boolean(turn.cancelling)}
                  onClick={() => onCancelTurn(turn.turnId)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-field bg-canvas px-2 py-0.5 text-micro text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-45"
                >
                  <Square size={9.5} strokeWidth={2.2} aria-hidden="true" />
                  <span>{turn.cancelling ? "正在停止…" : "停止本轮"}</span>
                </button>
              ) : hasPendingInject ? (
                <span className="shrink-0 rounded bg-canvas/80 px-1.5 py-0.5 text-micro text-l3">
                  下句发主对话时自动带入
                </span>
              ) : null}
            </div>

            {/* 活跃流式卡片 */}
            {turn.running && turn.targets && turn.targets.length > 0 && (
              <div className="space-y-2">
                {turn.targets.map((target) => {
                  const stream = turn.liveStreams?.[target.id];
                  return (
                    <section
                      key={target.id}
                      data-multiparty-live={target.id}
                      aria-label={`${target.name} 正在只读作答`}
                      className="rounded-xl border border-hairline bg-inset/30 px-3.5 py-2.5"
                    >
                      <div className="mb-1.5 flex flex-wrap items-center gap-2">
                        <span
                          className="flex size-5 shrink-0 items-center justify-center rounded-full border border-field bg-canvas text-micro font-medium text-l1"
                          aria-hidden="true"
                        >
                          {target.name.slice(0, 1)}
                        </span>
                        <span className="text-xs font-medium text-l1">{target.name}</span>
                        {target.model && (
                          <span className="rounded bg-canvas/80 px-1.5 py-0.5 font-mono text-micro text-l4">
                            {target.model}
                          </span>
                        )}
                        <span className="inline-flex items-center gap-1 text-micro text-l3">
                          <Loader2 size={10.5} className="animate-spin text-cta" aria-hidden="true" />
                          <span>{stream?.step || (stream?.text ? "正在作答…" : "正在思考…")}</span>
                        </span>
                      </div>
                      {stream?.text ? (
                        <div className="text-xs leading-5 text-l1">
                          <ChatMarkdown text={stream.text} cwd={cwd ?? undefined} />
                        </div>
                      ) : null}
                    </section>
                  );
                })}
              </div>
            )}

            {/* 已落库回复卡片 */}
            {!turn.running && turn.replies.length > 0 && (
              <div className="space-y-2">
                {turn.replies.map((reply) => (
                  <MemberBubble key={reply.id} reply={reply} cwd={cwd} onOpenFile={onOpenFile} />
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
