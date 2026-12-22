/** 在稿件阅读视图里点一处文献引用：就地看登记的原文摘录，需要时跳到 PDF 对应页或打开笔记。
 *  只读；对不上的摘录照样列出，但写明对不上（规则见 citation-evidence.ts）。 */
import { useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import {
  EvidenceJumpContext,
  citationLineAt,
  evidenceHeadline,
  quoteWhere,
  type CiteEvidence,
  type CiteQuote,
} from "../citation-evidence";
import { openFileInWindow } from "../file-window-open";
import { quietActionClass } from "./PageFrame";

interface Picked {
  key: string;
  line: number | null;
  x: number;
  top: number;
  bottom: number;
}

/** 点中的胶囊在源文件的第几行；lines = 各顶层块的起始行 */
function pickCitation(target: EventTarget | null, host: HTMLElement, lines: (number | null)[], source: string): Picked | null {
  const chip = (target as HTMLElement | null)?.closest<HTMLElement>(".md-cite-item[data-cite-key]");
  if (!chip || !host.contains(chip)) return null;
  const key = chip.dataset.citeKey!;
  const index = Array.from(host.children).findIndex((el) => el.contains(chip));
  const start = lines[index] ?? null;
  const same = Array.from(host.children[index]?.querySelectorAll<HTMLElement>(".md-cite-item") ?? []).filter(
    (el) => el.dataset.citeKey === key,
  );
  const end = lines.slice(index + 1).find((n): n is number => n !== null) ?? null;
  const r = chip.getBoundingClientRect();
  return {
    key,
    line: start === null ? null : citationLineAt(source, key, { start, end }, same.indexOf(chip), same.length),
    x: r.left,
    top: r.top,
    bottom: r.bottom,
  };
}

/** 接进阅读视图：onClick 返回 true = 这次点击是引用；card 放进视图任意处 */
export function useCitationEvidence(filePath: string, root: string, hostRef: RefObject<HTMLElement | null>): {
  onClick: (target: EventTarget | null, lines: () => (number | null)[], source: string) => boolean;
  card: ReactNode;
} {
  const [picked, setPicked] = useState<Picked | null>(null);
  useEffect(() => setPicked(null), [filePath]);
  return {
    onClick(target, lines, source) {
      const host = hostRef.current;
      if (!host || !(target as HTMLElement | null)?.closest?.(".md-cite-item[data-cite-key]")) return false;
      const next = pickCitation(target, host, lines(), source);
      setPicked(next);
      return next !== null;
    },
    card: picked ? <CitationEvidenceCard filePath={filePath} root={root} picked={picked} onClose={() => setPicked(null)} /> : null,
  };
}

function CitationEvidenceCard({ filePath, root, picked, onClose }: {
  filePath: string;
  root: string;
  picked: Picked;
  onClose: () => void;
}) {
  const jump = useContext(EvidenceJumpContext);
  const cardRef = useRef<HTMLDivElement>(null);
  const [evidence, setEvidence] = useState<CiteEvidence | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setEvidence(null);
    setError(null);
    invoke<CiteEvidence>("cite_evidence", { file: filePath, line: picked.line, key: picked.key })
      .then((ev) => alive && setEvidence(ev))
      .catch((reason) => alive && setError(String(reason)));
    return () => {
      alive = false;
    };
  }, [filePath, picked]);

  useEffect(() => {
    const outside = (e: MouseEvent) => {
      if (!cardRef.current?.contains(e.target as Node)) onClose();
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("mousedown", outside, true);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("mousedown", outside, true);
      window.removeEventListener("keydown", esc);
    };
  }, [onClose]);

  function openPdf(pdfPath: string, quote: CiteQuote | null) {
    const page = quote?.page ?? null;
    if (jump) {
      jump({ pdfPath, root: evidence!.root, page, quote: quote?.quote ?? null, from: { path: filePath, root, line: picked.line } });
      onClose();
      return;
    }
    // 审阅与独立窗口里不换掉正在看的稿件：另开一个窗口对照
    void openFileInWindow({ path: pdfPath, projectRoot: evidence!.root, line: page ?? undefined })
      .then(onClose)
      .catch((reason) => setError(String(reason)));
  }

  const width = 360;
  const left = Math.max(8, Math.min(picked.x, window.innerWidth - width - 8));
  const above = picked.bottom > window.innerHeight * 0.6;
  const place = above ? { bottom: window.innerHeight - picked.top + 6 } : { top: picked.bottom + 6 };
  return createPortal(
    <div
      ref={cardRef}
      role="dialog"
      aria-label={`引用依据：${picked.key}`}
      data-cite-evidence={picked.key}
      style={{ left, width, ...place }}
      className="ccode-float-surface fixed z-60 max-h-[50vh] overflow-y-auto rounded-lg border border-hairline p-3 text-left text-xs leading-5 text-l2"
    >
      {error && <p role="alert" className="text-warn-text">{error}</p>}
      {!evidence && !error && <p className="text-l3">正在读取…</p>}
      {evidence && (
        <>
          <p className="font-medium text-l1">{evidenceHeadline(evidence, picked.line)}</p>
          {evidence.pdfChanged && <p className="text-warn-text">精读之后 PDF 换过，页码和原句可能对不上。</p>}
          <ul className="mt-1 space-y-2">
            {evidence.quotes.map((q, i) => (
              <li key={i} className={q.here ? "" : "text-l3"}>
                <p className="break-words">「{q.quote}」</p>
                <p className="flex flex-wrap items-center gap-x-2 text-micro text-l4">
                  {q.pdfPath ? (
                    <button type="button" className={quietActionClass} onClick={() => openPdf(q.pdfPath!, q)}>
                      {q.page ? `看原文第 ${q.page} 页` : "看原文（没有登记页码）"}
                    </button>
                  ) : (
                    <span>没有找到原文 PDF</span>
                  )}
                  <span>{quoteWhere(q)}</span>
                </p>
              </li>
            ))}
          </ul>
          {evidence.more > 0 && <p className="mt-1 text-micro text-l4">另有 {evidence.more} 条，见 manuscript/evidence.json。</p>}
          <p className="mt-2 flex flex-wrap items-center gap-2">
            {evidence.quotes.length === 0 &&
              (evidence.pdfPath ? (
                <button type="button" className={quietActionClass} onClick={() => openPdf(evidence.pdfPath!, null)}>
                  打开原文 PDF
                </button>
              ) : (
                <span className="text-micro text-l4">没有找到原文 PDF</span>
              ))}
            {evidence.notePath && (
              <button
                type="button"
                className={quietActionClass}
                onClick={() =>
                  void openFileInWindow({ path: evidence.notePath!, projectRoot: evidence.root })
                    .then(onClose)
                    .catch((reason) => setError(String(reason)))
                }
              >
                看笔记
              </button>
            )}
          </p>
        </>
      )}
    </div>,
    document.body,
  );
}
