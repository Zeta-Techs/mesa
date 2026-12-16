import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  formatRecordIntegrityWarning,
  mergePaginatedRuns,
  normalizeResearchRecordDto,
  RESEARCH_EXPORTS,
  runRecordLine,
  type ResearchExportKind,
  type ResearchRecordReadDto,
} from "../research-record";
import { absTime, relTime } from "../rel-time";
import { Checkbox, FoldMark } from "./PageFrame";

const PAGE_SIZE = 30;

const EMPTY_RECORD_STATE: ResearchRecordReadDto = {
  runs: [],
  totalRuns: 0,
  hasMore: false,
  isComplete: true,
  corruptLines: [],
  ioError: null,
};

/** 项目设置「记录与管理」里的研究记录：每次 AI 运行一行，下面三颗导出按钮。没有记录且文件完整时整块不出现 */
export default function ResearchRecordPanel({
  projectPath,
  className = "mt-3",
}: {
  projectPath: string;
  className?: string;
}) {
  const [recordState, setRecordState] = useState<ResearchRecordReadDto>(EMPTY_RECORD_STATE);
  const [loadingMore, setLoadingMore] = useState(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<ResearchExportKind | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 过程报告附任务书与对话原文（已脱敏）：默认不附，勾了才附
  const [details, setDetails] = useState(false);
  useEffect(() => {
    let stale = false;
    setRecordState(EMPTY_RECORD_STATE);
    invoke<Partial<ResearchRecordReadDto>>("research_record_read", {
      path: projectPath,
      limit: PAGE_SIZE,
      offset: 0,
    })
      .then((dto) => {
        if (!stale) setRecordState(normalizeResearchRecordDto(dto));
      })
      .catch(() => {
        if (!stale) setRecordState(EMPTY_RECORD_STATE);
      });
    return () => {
      stale = true;
    };
  }, [projectPath]);

  const { runs, totalRuns, hasMore, isComplete } = recordState;
  const integrityWarning = formatRecordIntegrityWarning(recordState);
  if (totalRuns === 0 && isComplete) return null;

  const loadMore = async () => {
    if (loadingMore) return;
    setLoadingMore(true);
    try {
      const next = normalizeResearchRecordDto(
        await invoke<Partial<ResearchRecordReadDto>>("research_record_read", {
          path: projectPath,
          limit: PAGE_SIZE,
          offset: runs.length,
        }),
      );
      setRecordState((prev) => {
        const merged = mergePaginatedRuns(prev.runs, next.runs);
        const total = Math.max(prev.totalRuns, next.totalRuns, merged.length);
        return {
          ...next,
          runs: merged,
          totalRuns: total,
          hasMore: next.hasMore && merged.length < total,
        };
      });
    } catch (reason) {
      setError(`加载更多记录失败：${String(reason)}`);
    } finally {
      setLoadingMore(false);
    }
  };

  const exportOne = async (kind: ResearchExportKind) => {
    setBusy(kind);
    setError(null);
    setDone(null);
    try {
      setDone(await invoke<string>("research_export", { path: projectPath, kind, details: kind === "process_report" && details }));
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(null);
    }
  };
  const canLoadMore = hasMore || runs.length < totalRuns;
  return (
    <div className={`${className} text-xs`.trim()}>
      <button
        type="button"
        className="flex items-center gap-1.5 font-medium text-l3 hover:text-l1"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <FoldMark open={open} />
        研究记录
        <span className="font-normal text-l4">{totalRuns}</span>
        {!isComplete && (
          <span className="rounded bg-warn-bg/50 px-1 py-0.5 text-micro font-normal text-warn-text">
            记录不完整
          </span>
        )}
      </button>
      {integrityWarning && (
        <p
          role="alert"
          className="mt-1 rounded-md border border-hairline bg-warn-bg/20 px-2 py-1 text-micro text-warn-text"
        >
          {integrityWarning}
        </p>
      )}
      {open && runs.length > 0 && (
        <ul className="mt-1.5 space-y-1">
          {runs.map((run) => {
            const line = runRecordLine(run);
            return (
              <li key={run.runId} className="rounded-md px-1.5 py-1 hover:bg-hover">
                <div className="flex min-w-0 items-baseline gap-2">
                  <span className="min-w-0 flex-1 truncate text-l2" title={line.meta}>
                    {line.title}
                    <span className="text-l4"> · {line.meta}</span>
                  </span>
                  {line.flag && <span className="shrink-0 text-micro text-warn-text">{line.flag}</span>}
                  <span className="shrink-0 text-micro text-l4" title={absTime(run.createdAt)}>
                    {relTime(run.createdAt)}
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {open && canLoadMore && (
        <button
          type="button"
          disabled={loadingMore}
          onClick={() => void loadMore()}
          className="mt-1 rounded-md border border-hairline px-2 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1 disabled:opacity-50"
        >
          {loadingMore
            ? "加载中…"
            : `加载更多（已显示 ${runs.length} / ${totalRuns}）`}
        </button>
      )}
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        <span className="text-micro text-l4">导出</span>
        {RESEARCH_EXPORTS.map((item) => (
          <button
            key={item.kind}
            type="button"
            disabled={busy !== null}
            title={item.hint}
            onClick={() => void exportOne(item.kind)}
            className="rounded-md border border-hairline px-1.5 py-0.5 text-micro text-l2 hover:bg-hover disabled:opacity-50"
          >
            {busy === item.kind ? "导出中…" : item.label}
          </button>
        ))}
      </div>
      <div className="mt-1">
        <Checkbox
          checked={details}
          onChange={setDetails}
          label={<span className="text-micro text-l3">研究过程报告附上任务书与对话原文（已去掉密钥；交出去前请自己再看一遍）</span>}
        />
      </div>
      {done && (
        <p className="mt-1 text-micro text-l3">
          已导出到下载文件夹：
          <button type="button" className="underline hover:text-l1" onClick={() => void revealItemInDir(done)}>
            {done.split(/[\\/]/).pop()}
          </button>
        </p>
      )}
      {error && <p className="mt-1 text-micro text-err-text">{error}</p>}
    </div>
  );
}
