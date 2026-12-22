/** 运行页右栏：从稿件的引用跳到 PDF 对应页，再回到稿件原处（citation-evidence.ts 的宿主侧）。 */
import { useCallback, useMemo, useRef, useState } from "react";
import type { EvidenceJump } from "./citation-evidence";
import { IS_WINDOWS } from "./hotkeys";
import { samePath } from "./path-utils";
import type { QuoteCheck } from "./pdf-search";
import type { PdfJumpReq } from "./reader-note";

type OpenPreview = (path: string, name: string, root?: string, files?: undefined, line?: number | null) => void;
type Checker = ((page: number, quote: string) => Promise<QuoteCheck>) | null;

const baseName = (path: string) => path.split(/[\\/]/).pop() ?? path;

export function useEvidenceJump(
  openPreview: OpenPreview,
  /** 右栏的定位请求；PDF 里 line 就是页码 */
  reveal: { path: string; line: number; nonce: number } | null,
  currentPath: string | null,
) {
  const [jump, setJump] = useState<EvidenceJump | null>(null);
  const [check, setCheck] = useState<QuoteCheck | null>(null);
  const open = useCallback(
    (next: EvidenceJump) => {
      setCheck(null);
      setJump(next);
      openPreview(next.pdfPath, baseName(next.pdfPath), next.root, undefined, next.page);
    },
    [openPreview],
  );
  const here = Boolean(jump && currentPath && samePath(jump.pdfPath, currentPath, IS_WINDOWS));
  const jumpReq = useMemo<PdfJumpReq | null>(() => {
    if (!reveal || !currentPath || !samePath(reveal.path, currentPath, IS_WINDOWS)) return null;
    const quote = here && jump!.page === reveal.line ? (jump!.quote ?? undefined) : undefined;
    return { page: reveal.line, quote, label: `第 ${reveal.line} 页`, nonce: reveal.nonce };
  }, [reveal, currentPath, here, jump]);

  // PDF 载入后核一次登记的原句在不在这一页，不在就说出来
  const jumpRef = useRef<EvidenceJump | null>(null);
  jumpRef.current = here ? jump : null;
  const onQuoteChecker = useCallback((run: Checker) => {
    const target = jumpRef.current;
    if (!run || !target?.quote || !target.page) return;
    void run(target.page, target.quote)
      .then((result) => {
        if (jumpRef.current === target) setCheck(result);
      })
      .catch(() => {});
  }, []);

  const back = useCallback(() => {
    const from = jumpRef.current?.from;
    if (!from) return;
    setJump(null);
    openPreview(from.path, baseName(from.path), from.root, undefined, from.line);
  }, [openPreview]);

  return { open, jumpReq, onQuoteChecker, back, from: here ? jump!.from : null, check };
}
