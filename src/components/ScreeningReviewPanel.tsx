import { useEffect, useMemo, useState, type ReactNode, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { missingToFetchWithFiles, readResearchLedger } from "../research-report-load";
import { isToFetchSkipped, missingToFetchCount, parseToFetchItems, readToFetchSkipped, toFetchItemKey } from "../step-flow";
import {
  parseIncludedRecords,
  screeningCountLine,
  screeningCounts,
  screeningSearchLog,
  type IncludedRecord,
} from "../screening-review";
import PendingConfirmList from "./PendingConfirmList";
import { InlineNotice, quietActionClass } from "./PageFrame";
import { toCalibrationRecord } from "../screening-calibration";
import { ScreeningCalibrationSection } from "./ScreeningCalibrationSection";

async function checkScreeningFullText(root: string, projectRoot: string, records: IncludedRecord[]) {
  const paths = [...new Set(records.flatMap((row) => row.pdf && /\.pdf$/i.test(row.pdf) ? [row.pdf] : []))];
  const batches = Array.from({ length: Math.ceil(paths.length / 200) }, (_, index) => paths.slice(index * 200, (index + 1) * 200));
  const [matches, extLinks, ...verifiedBatches] = await Promise.all([
    invoke<(string | null)[]>("to_fetch_progress_readonly", {
      projectRoot,
      items: records.map((row) => ({ title: row.title, url: row.doi || row.url })),
    }).catch(() => null),
    invoke<{ path: string; exists: boolean }[]>("inspect_external_links", { projectRoot }).catch(() => []),
    ...[...new Set([projectRoot, root])].flatMap((cwd) => batches.map((paths) =>
      invoke<{ path: string }[]>("existing_files", { cwd, paths }).catch(() => []),
    )),
  ]);
  const existing = new Set(verifiedBatches.flatMap((batch) => Array.isArray(batch) ? batch.map((file) => file.path) : []));
  const existingExt = new Set(
    (Array.isArray(extLinks) ? extLinks : [])
      .filter((item) => item.exists && item.path)
      .map((item) => item.path.replace(/\\/g, "/").toLowerCase()),
  );
  return records.map((row, index) => {
    const normPdf = row.pdf ? row.pdf.replace(/\\/g, "/").toLowerCase() : "";
    if ((row.pdf && (existing.has(row.pdf) || existingExt.has(normPdf))) || matches?.[index]) return true;
    return Array.isArray(matches) && matches.length === records.length ? false : null;
  });
}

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
  projectRoot?: string;
  onOpenPdf?: (path: string) => void;
  onChanged?: () => void;
  /** 待确认已经全部纳入或排除。步骤卡用来自动勾上「核对待确认篇目」。 */
  onPendingCleared?: () => void;
  pane?: "list" | "process";
  children?: ReactNode;
}) {
  const [reload, setReload] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [records, setRecords] = useState<IncludedRecord[] | null>(null);
  const [toFetch, setToFetch] = useState(0);
  const [searchLog, setSearchLog] = useState("");
  const [truncated, setTruncated] = useState(false);
  const [fetchItems, setFetchItems] = useState("");
  const [fullText, setFullText] = useState<{ root: string; values: (boolean | null)[] } | null>(null);
  const shownRoot = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    // 只有换了一份清单才清空重读；同一份改一处（移出、恢复、纳入）后重读计数时不卸下面的清单——
    // 一卸，排序、展开的「已排除」、原地留着的行、滚动位置全没了（2026-11-10 HER 审阅实测）
    if (shownRoot.current !== root) {
      setRecords(null);
      setFetchItems("");
      setFullText(null);
    }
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
          setFullText(null);
          setError("未找到 papers/included.json。");
        } else {
          const next = parseIncludedRecords(json.text);
          setRecords(next);
          setFullText(null);
          if (!json.truncated && next.length > 0) {
            void checkScreeningFullText(root, projectRoot ?? root, next).then((values) => {
              if (!cancelled) setFullText({ root, values });
            });
          }
        }
        // 待获取 = 还缺全文的：清单总条数里多数已勾 ✓（2026-11-10 HER 评审写「待获取 28」，实际只缺 3 篇）。
        // 先按 ✓ 数，再对照项目根 papers/（PDF 下在那里）补去已下好的；对照不挡清单出来
        setToFetch(fetchMd ? missingToFetchCount(fetchMd.text, {}) : 0);
        setFetchItems(fetchMd?.text ?? "");
        if (fetchMd) {
          void missingToFetchWithFiles(projectRoot ?? root, fetchMd.text).then((n) => {
            if (!cancelled) setToFetch(n);
          });
        }
        setSearchLog(screening ? screeningSearchLog(screening.text) : "");
        setTruncated(Boolean(json?.truncated || screening?.truncated || fetchMd?.truncated));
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
  const calibration = useMemo(() => {
    const skipped = readToFetchSkipped(projectRoot ?? root);
    const fetchList = parseToFetchItems(fetchItems);
    const pendingAccess = new Set(fetchList
      .filter((item) => !item.done && !isToFetchSkipped(item, skipped)).map(toFetchItemKey).filter(Boolean));
    return (records ?? []).map((record, index) => toCalibrationRecord(
      record,
      fullText?.root === root ? fullText.values[index] ?? null : null,
      pendingAccess.has(toFetchItemKey({ title: record.title, url: record.doi || record.url }))
        || pendingAccess.has(toFetchItemKey({ title: record.title, url: "" })),
    ));
  }, [fetchItems, fullText, projectRoot, records, root]);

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
            <button type="button" aria-label="刷新筛选清单" className={quietActionClass} onClick={() => setReload((n) => n + 1)}>
              刷新
            </button>
          </div>
          {truncated && <InlineNotice tone="warn" className="mt-1">读取的检索产物有截断，计数与规则预览可能不完整。</InlineNotice>}
          {error && <InlineNotice tone="warn" className="mt-1">{error}</InlineNotice>}
          {!error && !truncated && records.length > 0 && <ScreeningCalibrationSection key={root} records={calibration} />}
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
