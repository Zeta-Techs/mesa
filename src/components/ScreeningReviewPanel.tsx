import { useEffect, useMemo, useState, type ReactNode, useRef } from "react";
import { missingToFetchWithFiles, readResearchLedger } from "../research-report-load";
import { missingToFetchCount } from "../step-flow";
import {
  parseIncludedRecords,
  screeningCountLine,
  screeningCounts,
  screeningSearchLog,
  type IncludedRecord,
} from "../screening-review";
import PendingConfirmList from "./PendingConfirmList";
import { InlineNotice } from "./PageFrame";
import { calibrateScreening } from "../screening-calibration";

export default function ScreeningReviewPanel({
  root,
  projectRoot,
  onOpenPdf,
  onChanged,
  onPendingCleared,
  pane = "list",
  children,
}: {
  root: string;
  stepName?: string;
  projectRoot?: string;
  onOpenPdf?: (path: string) => void;
  onChanged?: () => void;
  /** 待确认已经全部纳入或排除。步骤卡用来自动勾上「核对待确认篇目」。 */
  onPendingCleared?: () => void;
  onOpenFile?: (path: string) => void;
  pane?: "list" | "process";
  children?: ReactNode;
}) {
  const [reload, setReload] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [records, setRecords] = useState<IncludedRecord[] | null>(null);
  const [toFetch, setToFetch] = useState(0);
  const [searchLog, setSearchLog] = useState("");
  const [truncated, setTruncated] = useState(false);
  const shownRoot = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    // 只有换了一份清单才清空重读；同一份改一处（移出、恢复、纳入）后重读计数时不卸下面的清单——
    // 一卸，排序、展开的「已排除」、原地留着的行、滚动位置全没了（2026-11-10 HER 审阅实测）
    if (shownRoot.current !== root) setRecords(null);
    shownRoot.current = root;
    void (async () => {
      try {
        const [json, fetchMd, screening] = await Promise.all([
          readResearchLedger(root, "papers/included.json").catch(() => null),
          readResearchLedger(root, "papers/to-fetch.md").catch(() => null),
          readResearchLedger(root, "papers/screening.md").catch(() => null),
        ]);
        if (cancelled) return;
        if (!json) {
          setRecords([]);
          setError("未找到 papers/included.json。");
        } else {
          setRecords(parseIncludedRecords(json.text));
          if (json.truncated) setTruncated(true);
        }
        // 待获取 = 还缺全文的：清单总条数里多数已勾 ✓（2026-11-10 HER 评审写「待获取 28」，实际只缺 3 篇）。
        // 先按 ✓ 数，再对照项目根 papers/（PDF 下在那里）补去已下好的；对照不挡清单出来
        setToFetch(fetchMd ? missingToFetchCount(fetchMd.text, {}) : 0);
        if (fetchMd) {
          void missingToFetchWithFiles(projectRoot ?? root, fetchMd.text).then((n) => {
            if (!cancelled) setToFetch(n);
          });
        }
        setSearchLog(screening ? screeningSearchLog(screening.text) : "");
        if (screening?.truncated) setTruncated(true);
      } catch (reason) {
        if (!cancelled) {
          setRecords([]);
          setError(String(reason));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [root, projectRoot, reload]);

  const counts = useMemo(
    () => screeningCounts(records ?? [], toFetch),
    [records, toFetch],
  );
  const calibration = useMemo(
    () => calibrateScreening((records ?? []).map((record) => ({
      id: record.id,
      title: record.title,
      relevance: record.borderline ? "borderline" : "unknown",
      decision: record.decision === "included" || record.decision === "excluded" ? record.decision : "pending",
      fullText: record.pdf ? "fulltext" : record.abstract ? "abstract" : "missing",
      reason: record.reason,
    }))),
    [records],
  );

  return (
    <section aria-label="筛选结果" className="px-4 py-3 text-sm">
      {records == null ? (
        <p className="text-l3">正在读取纳入清单…</p>
      ) : pane === "process" ? (
        <>
          <h4 className="font-medium text-l1">检索过程</h4>
          <p className="mt-1 text-xs text-l4">查了哪些库、命中多少、留下多少。</p>
          {searchLog ? (
            <pre className="mt-2 whitespace-pre-wrap break-words font-sans text-xs leading-5 text-l3">
              {searchLog}
            </pre>
          ) : (
            <p className="mt-2 text-xs text-l4">筛选记录里没有检索日志。完整经过在「文件」里的 screening.md。</p>
          )}
        </>
      ) : (
        <>
          <div className="flex items-center gap-3">
            <p className="min-w-0 flex-1 text-l2">{screeningCountLine(counts)}</p>
            <button type="button" className="shrink-0 text-xs text-l3 hover:text-l1" onClick={() => setReload((n) => n + 1)}>
              刷新
            </button>
          </div>
          {truncated && <InlineNotice tone="warn" className="mt-1">清单截断，摘要可能不完整。</InlineNotice>}
          {error && <InlineNotice tone="warn" className="mt-1">{error}</InlineNotice>}
          {calibration.notes.length > 0 && <p className="mt-2 text-xs text-l4">校准提示：{calibration.notes.join("；")}</p>}
          <p className="mt-3 text-xs text-l4">待确认可以纳入或排除。已纳入不想要就点移出。</p>
          {records.length > 0 && (
            <div className="mt-2">
              <PendingConfirmList
                fill
                worktreePath={root}
                projectRoot={projectRoot || root}
                onOpenPdf={onOpenPdf}
                onChanged={() => {
                  setReload((n) => n + 1);
                  onChanged?.();
                }}
                onCleared={onPendingCleared}
              />
            </div>
          )}
          {children}
        </>
      )}
    </section>
  );
}
