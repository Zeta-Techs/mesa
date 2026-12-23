import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { Copy, Search, X } from "lucide-react";
import { canHandleDragDrop, claimExclusiveDragDrop } from "../drag-drop-arbitration";
import { IS_WINDOWS } from "../hotkeys";
import { instOpenTarget } from "../inst-access";
import { journalMetricTone, type JournalMetricsDto } from "../lit-watch";
import { FETCH_TIER_META, formatIllRequestList } from "../owner-inbox";
import { samePath } from "../path-utils";
import { showProjectFile } from "../project-file-open";
import { displayCitationTitle, doiToken } from "../screening-review";
import {
  isToFetchSkipped,
  missingToFetchCount,
  toFetchPaperRel,
  type PaywallStepTarget,
} from "../step-flow";
import { useAppStore } from "../store";
import { toast } from "../toast";
import {
  loadPaywallTarget,
  readToFetchPageScroll,
  readToFetchScroll,
  rememberToFetchPlace,
  usePaywallList,
  writeToFetchScroll,
  type PaywallListController,
} from "../use-paywall-list";
import { absoluteResourcePath } from "./ArtifactChecklist";
import { Modal } from "./Modal";
import { ghostActionClass, inlineActionClass, primaryActionClass } from "./PageFrame";
import Select from "./Select";

export { loadPaywallTarget };

function PublisherOpenButton({
  url,
  title,
  projectPath,
  onOpened,
  onError,
}: {
  url: string;
  title: string;
  projectPath: string;
  onOpened: () => void;
  onError: (message: string) => void;
}) {
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setTimeout(() => setWaiting(false), 95000);
    return () => window.clearTimeout(timer);
  }, [waiting]);
  return (
    <>
      <button
        type="button"
        className={`${inlineActionClass} shrink-0`}
        title="你自己下：在浏览器里打开这篇的出版商官网。点站方下载，或 PDF 在浏览器里打开后点保存、存进「下载」文件夹。PDF 里带本篇 DOI 的，30 分钟内存下都能收进 papers/。没收到就把文件拖进清单，或用「关联」"
        onClick={() => {
          onError("");
          void invoke("inst_browser_open", {
            url: instOpenTarget(url),
            projectRoot: projectPath,
            title,
            doi: url,
          })
            .then(() => {
              onOpened();
              setWaiting(true);
            })
            .catch((e) => {
              onError(`打开浏览器失败：${String(e)}`);
            });
        }}
      >
        {waiting ? "等待下载…" : "官网"}
      </button>
      {waiting && (
        <button
          type="button"
          className={`${ghostActionClass} shrink-0`}
          title="这篇不下载了。不再等它，之后下载的 PDF 不会挂到这一行。"
          onClick={() => {
            setWaiting(false);
            void invoke("inst_browser_cancel", {
              projectRoot: projectPath,
              title,
              doi: url,
            }).catch(() => {});
          }}
        >
          取消
        </button>
      )}
    </>
  );
}

function JournalPills({ metric }: { metric: JournalMetricsDto | null | undefined }) {
  if (!metric) return null;
  return (
    <span className="flex shrink-0 items-center gap-1">
      {metric.impactFactor && (
        <span className={`rounded-full px-1.5 py-px text-micro ${journalMetricTone("if")}`}>
          IF {metric.impactFactor}
        </span>
      )}
      {metric.casQuartile != null && (
        <span
          className={`rounded-full px-1.5 py-px text-micro ${journalMetricTone("quartile", metric.casQuartile)}`}
        >
          {metric.casQuartile}区
        </span>
      )}
      {metric.top && (
        <span className={`rounded-full px-1.5 py-px text-micro ${journalMetricTone("top")}`}>
          TOP
        </span>
      )}
    </span>
  );
}

/**
 * 学校图书馆访问方式按钮组（按设置里的访问方式展示校外访问登录 / CARSI 登录 / 访问方式设置跳转）。
 * `onLeave`：从大窗跳转设置页前先关闭大窗，避免遮盖设置页。
 */
export function PaywallInstAccessButtons({
  controller,
  onLeave,
}: {
  controller: Pick<PaywallListController, "openInstLogin" | "openCarsiLogin">;
  onLeave?: () => void;
}) {
  const appSettings = useAppStore((s) => s.settings);
  const setSettingsSectionReq = useAppStore((s) => s.setSettingsSectionReq);
  const setPage = useAppStore((s) => s.setPage);
  const instAccess =
    appSettings?.institutionalAccess ??
    ((appSettings?.institutionalPrefix ?? "").trim() ? "proxy" : "campus");

  return (
    <>
      {instAccess === "proxy" ? (
        <button
          type="button"
          onClick={() => void controller.openInstLogin()}
          className="rounded-sm border border-field px-1.5 py-0.5 text-l2 hover:bg-hover hover:text-l1"
          title="在浏览器里打开学校的校外访问链接，用学校账号登录一次"
        >
          <span className="text-xs">在浏览器里登录</span>
        </button>
      ) : instAccess === "carsi" ? (
        <button
          type="button"
          onClick={controller.openCarsiLogin}
          className="rounded-sm border border-field px-1.5 py-0.5 text-l2 hover:bg-hover hover:text-l1"
          title="在浏览器里打开 CARSI：选你的学校登录，再点进要用的出版商；也可以在文献官网选「机构登录 → CARSI」"
        >
          <span className="text-xs">登录学校账号</span>
        </button>
      ) : null}
      <button
        type="button"
        onClick={() => {
          onLeave?.();
          setSettingsSectionReq("network");
          setPage("settings");
        }}
        className="rounded-md px-1.5 py-0.5 text-micro text-l4 transition-colors hover:bg-hover hover:text-l2"
        title="设置 → 网络：校园网或学校 VPN / 学校的校外访问链接 / 出版商网站上用学校账号登录"
      >
        访问方式
      </button>
    </>
  );
}

/**
 * 项目页行内清单与待获取全文大窗共用的正文组件（T04b，验收 A07）：
 * - 完整承载关键词搜索、仅看未下、三档优先级筛选、文献传递清单复制、按影响因子/新加排序、
 *   出版社官网按钮、复制 DOI、手动关联 PDF、跳过（仅摘要）、滚动与焦点行记忆；
 * - 独立挂载整窗 `onDragDropEvent` 监听；`claimExclusiveDrop` 开启时（大窗打开期间）声明上层独占拖放仲裁，
 *   命中本弹窗区域时仅由本组件匹配进 `papers/`，底层聊天附件栏与其他监听一律忽略。
 */
export function PaywallListBody({
  controller,
  inModal = false,
  claimExclusiveDrop = false,
  onOpenPdf,
}: {
  controller: PaywallListController;
  inModal?: boolean;
  claimExclusiveDrop?: boolean;
  onOpenPdf?: (path: string) => void;
}) {
  const dropBoxRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const reactId = useId();
  const ownerId = `paywall-drop:${reactId}`;

  const {
    projectPath,
    paywallQuery,
    setPaywallQuery,
    paywallOnlyMissing,
    setPaywallOnlyMissing,
    paywallTierFilter,
    setPaywallTierFilter,
    paywallPriority,
    setPaywallPriority,
    paywallOnlyPriority,
    setPaywallOnlyPriority,
    paywallSort,
    setPaywallSort,
    paywallMetrics,
    paywallMetricsLoading,
    paywallList,
    toFetchBusy,
    toFetchItems,
    toFetchDone,
    toFetchSkipped,
    paywallSavedCount,
    paywallSkippedCount,
    paywallPriorityMatchSet,
    classifiedToFetchMap,
    visibleToFetchItems,
    browserOpenErr,
    setBrowserOpenErr,
    instLoginErr,
    dropNote,
    setDropNote,
    browserSpotlight,
    focusToFetchLine,
    toggleSkipToFetchItem,
    matchDroppedPdf,
    attachToFetchItem,
    openPapersDir,
  } = controller;

  const scrollRoot = inModal ? `${projectPath}#modal` : projectPath;
  const pageScrollRoot = inModal ? undefined : projectPath;

  // 卸载前记住清单滚动偏移与外层页滚动位置
  useLayoutEffect(() => {
    const currentScrollRoot = scrollRoot;
    const currentPageScrollRoot = pageScrollRoot;
    return () => {
      rememberToFetchPlace(currentScrollRoot, listRef.current, currentPageScrollRoot);
    };
  }, [scrollRoot, pageScrollRoot]);

  // 挂载或清单文本到达后还原上次记住的滚动位置
  useLayoutEffect(() => {
    if (toFetchItems.length === 0) return;
    const ul = listRef.current;
    if (!ul) return;
    const top = readToFetchScroll(scrollRoot);
    if (top != null) ul.scrollTop = top;
    if (pageScrollRoot) {
      const pane = ul.closest("[data-project-main-scroll]");
      const page = readToFetchPageScroll(pageScrollRoot);
      if (pane instanceof HTMLElement && page != null) pane.scrollTop = page;
    }
  }, [paywallList.text, toFetchItems.length, scrollRoot, pageScrollRoot]);

  const overList = useCallback(
    (x: number, y: number): boolean => {
      const box = inModal
        ? (dropBoxRef.current?.closest<HTMLElement>("[role='dialog']") ?? dropBoxRef.current)
        : dropBoxRef.current;
      if (!box) return false;
      const scale = window.devicePixelRatio || 1;
      const rect = box.getBoundingClientRect();
      for (const [cx, cy] of [
        [x, y],
        [x / scale, y / scale],
      ]) {
        if (cx >= rect.left && cx <= rect.right && cy >= rect.top && cy <= rect.bottom) {
          return true;
        }
      }
      return false;
    },
    [inModal],
  );

  // 大窗打开期间声明上层独占拖放，关闭或卸载时立即释放
  useEffect(() => {
    if (!claimExclusiveDrop) return;
    return claimExclusiveDragDrop(ownerId, (pos) => overList(pos.x, pos.y));
  }, [claimExclusiveDrop, ownerId, overList]);

  // 整窗文件拖放监听（接入独占仲裁）
  useEffect(() => {
    if (!projectPath) return;
    let unlisten: Promise<() => void>;
    try {
      unlisten = getCurrentWebviewWindow().onDragDropEvent((event) => {
        const p = event.payload;
        if (p.type === "over") {
          if (!canHandleDragDrop(p.position, ownerId)) {
            setDropNote(null);
            return;
          }
          if (overList(p.position.x, p.position.y)) {
            setDropNote("松开后按 DOI / 标题匹配进 papers/");
          } else {
            setDropNote(null);
          }
        } else if (p.type === "drop") {
          if (!canHandleDragDrop(p.position, ownerId)) {
            setDropNote(null);
            return;
          }
          const here = overList(p.position.x, p.position.y);
          setDropNote(null);
          const path = p.paths.find((item) => item.toLowerCase().endsWith(".pdf"));
          if (here && path) void matchDroppedPdf(path);
        } else {
          setDropNote(null);
        }
      });
    } catch {
      return;
    }
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [projectPath, ownerId, overList, setDropNote, matchDroppedPdf]);

  const total = toFetchItems.length;
  const saved = paywallSavedCount;
  const skippedCount = paywallSkippedCount;
  const activeTotal = Math.max(0, total - skippedCount);
  const missing = Math.max(0, activeTotal - saved);
  const pct =
    activeTotal > 0
      ? Math.min(100, Math.round((saved / activeTotal) * 100))
      : total > 0
        ? 100
        : 0;
  const hasAddedNotes = toFetchItems.some((item) => Boolean(item.addedOn));
  const filtering = paywallQuery.trim().length > 0 || paywallOnlyMissing;

  const rememberAndFocus = (line: number) => {
    focusToFetchLine(line);
    rememberToFetchPlace(scrollRoot, listRef.current, pageScrollRoot);
  };

  return (
    <div
      ref={dropBoxRef}
      className={
        inModal ? "flex min-h-0 flex-1 flex-col" : "mt-1.5 rounded-lg bg-canvas/45 px-2.5 py-2"
      }
    >
      {instLoginErr && (
        <p className="mb-1 shrink-0 break-words text-micro text-err-text" role="alert">
          {instLoginErr}
        </p>
      )}
      {dropNote && (
        <p className="mb-1 shrink-0 text-micro font-medium text-cta-pill-text">{dropNote}</p>
      )}
      {paywallList.error ? (
        // root 为空 = 清单还没生成，不是读取失败，不用报错色
        <div
          className={`flex flex-wrap items-center justify-between gap-2 rounded border px-2.5 py-1.5 text-micro ${
            paywallList.root ? "border-err-text/30 bg-err/35 text-err-text" : "border-hairline bg-strip text-l3"
          }`}
        >
          <span className="min-w-0 flex-1 break-words">{paywallList.error}</span>
          <button
            type="button"
            onClick={() => void controller.loadPaywallList()}
            className={`shrink-0 rounded border px-1.5 py-0.5 text-micro ${
              paywallList.root ? "border-err-text/30 hover:bg-err/50" : "border-field hover:bg-hover"
            }`}
          >
            {paywallList.root ? "重试" : "刷新"}
          </button>
        </div>
      ) : paywallList.text == null ? (
        <p className="text-micro text-l4">加载中…</p>
      ) : (
        <>
          {browserOpenErr && (
            <p className="mb-1 shrink-0 break-words text-micro text-err-text" role="alert">
              {browserOpenErr}
            </p>
          )}
          {paywallMetricsLoading && (
            <p className="mb-1 shrink-0 text-micro text-l4">
              正在按 DOI 补期刊名，影响因子稍后出现。
            </p>
          )}
          {total > 0 ? (
            <>
              <div className="mb-2 shrink-0 border-b border-hairline pb-2">
                <div className="flex flex-wrap items-center gap-2 text-micro text-l3">
                  <span className="tabular-nums">
                    已存 {saved} / {activeTotal}
                    <span className="ml-1 text-l4">
                      （还缺 {missing}
                      {skippedCount > 0 ? ` · 仅摘要 ${skippedCount}` : ""}）
                    </span>
                  </span>
                  <div
                    className="h-1.5 w-20 overflow-hidden rounded-full bg-inset"
                    aria-hidden="true"
                  >
                    <div
                      className="h-full rounded-full bg-done transition-[width]"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  {(saved > 0 || skippedCount > 0) && (
                    <button
                      type="button"
                      onClick={() => setPaywallOnlyMissing((v) => !v)}
                      className={`rounded-full border px-2 py-0.5 text-micro transition-colors ${
                        paywallOnlyMissing
                          ? "border-field bg-seg-sel font-medium text-l1"
                          : "border-hairline bg-inset/60 text-l3 hover:border-field hover:text-l1"
                      }`}
                    >
                      仅看未下 {missing}
                    </button>
                  )}
                  {(["must", "recommended", "optional"] as const).map((tier) => {
                    const cnt = classifiedToFetchMap.counts[tier];
                    if (cnt === 0) return null;
                    const active = paywallTierFilter === tier;
                    return (
                      <button
                        key={tier}
                        type="button"
                        title={FETCH_TIER_META[tier].hint}
                        onClick={() =>
                          setPaywallTierFilter((cur) => (cur === tier ? "all" : tier))
                        }
                        className={`rounded-full border px-2 py-0.5 text-micro transition-colors ${
                          active
                            ? "border-field bg-seg-sel font-medium text-l1"
                            : "border-hairline bg-inset/60 text-l3 hover:border-field hover:text-l1"
                        }`}
                      >
                        {FETCH_TIER_META[tier].label} {cnt}
                      </button>
                    );
                  })}
                  {missing > 0 && (
                    <button
                      type="button"
                      title="把未下载篇目按优先级整理成纯文本清单，方便直接提交学校图书馆文献传递（不自动联网下载）"
                      onClick={() => {
                        const doneSet = new Set(
                          Object.entries(toFetchDone)
                            .filter(([, v]) => Boolean(v))
                            .map(([k]) => Number(k)),
                        );
                        const skippedSet = new Set(
                          toFetchItems
                            .filter((it) => isToFetchSkipped(it, toFetchSkipped))
                            .map((it) => it.line),
                        );
                        const text = formatIllRequestList(classifiedToFetchMap.list, {
                          onlyMissing: true,
                          doneLines: doneSet,
                          skippedLines: skippedSet,
                        });
                        if (!text) {
                          toast("当前没有缺全文的篇目需要导出", "info");
                          return;
                        }
                        void navigator.clipboard
                          .writeText(text)
                          .then(() =>
                            toast("已复制文献传递申请清单（可直接提交图书馆）", "success"),
                          )
                          .catch(() => toast("复制失败，请检查剪贴板权限", "error"));
                      }}
                      className="inline-flex items-center gap-1 rounded-full border border-hairline bg-inset/60 px-2 py-0.5 text-micro text-l3 transition-colors hover:border-field hover:text-l1"
                    >
                      <Copy size={10} strokeWidth={1.8} aria-hidden="true" />
                      文献传递清单
                    </button>
                  )}
                  {paywallPriority && paywallPriorityMatchSet.size > 0 && (
                    <span className="inline-flex items-center gap-0.5">
                      <button
                        type="button"
                        onClick={() => setPaywallOnlyPriority((v) => !v)}
                        title={paywallPriority.label}
                        className={`rounded-full border px-2 py-0.5 text-micro transition-colors ${
                          paywallOnlyPriority
                            ? "border-field bg-seg-sel font-medium text-l1"
                            : "border-hairline bg-inset/60 text-l3 hover:border-field hover:text-l1"
                        }`}
                      >
                        本步优先 {paywallPriorityMatchSet.size}
                      </button>
                      <button
                        type="button"
                        aria-label="清除本步优先筛选"
                        onClick={() => {
                          setPaywallPriority(null);
                          setPaywallOnlyPriority(false);
                        }}
                        className="rounded-full p-0.5 text-l4 hover:bg-hover hover:text-l1"
                      >
                        <X size={10} strokeWidth={2} aria-hidden="true" />
                      </button>
                    </span>
                  )}
                  <div className="ccode-search-shell ml-auto flex h-7 min-w-[10rem] max-w-[16rem] flex-1 items-center gap-1.5 rounded-md border border-field bg-inset/60 px-2 transition-colors focus-within:border-l3">
                    <Search
                      size={12}
                      strokeWidth={1.8}
                      className="shrink-0 text-l4"
                      aria-hidden="true"
                    />
                    <input
                      type="text"
                      value={paywallQuery}
                      onChange={(e) => setPaywallQuery(e.target.value)}
                      placeholder="搜标题 / 期刊 / DOI…"
                      className="min-w-0 flex-1 bg-transparent text-micro text-l1 outline-none placeholder:text-l4 focus:outline-none focus-visible:outline-none"
                    />
                    {paywallQuery && (
                      <button
                        type="button"
                        aria-label="清空待获取搜索"
                        onClick={() => setPaywallQuery("")}
                        className="shrink-0 text-l4 hover:text-l1"
                      >
                        <X size={11} strokeWidth={2} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                  <label className="flex items-center gap-1 text-micro text-l3">
                    排序
                    <Select
                      value={paywallSort}
                      onChange={(e) =>
                        setPaywallSort(e.target.value as "listed" | "if-desc" | "added-desc")
                      }
                      className="rounded-sm border border-field bg-canvas px-1 py-0.5 text-l2"
                    >
                      <option value="listed">清单原序</option>
                      <option value="if-desc">影响因子从高到低</option>
                      {hasAddedNotes && <option value="added-desc">新加优先</option>}
                    </Select>
                  </label>
                </div>
              </div>
              {visibleToFetchItems.length === 0 ? (
                <p className="py-3 text-center text-micro text-l4">
                  {paywallOnlyMissing && missing === 0
                    ? "全部待获取全文已补齐。"
                    : "没有匹配当前筛选条件的待获取文献。"}
                  {filtering && (
                    <button
                      type="button"
                      onClick={() => {
                        setPaywallQuery("");
                        setPaywallOnlyMissing(false);
                      }}
                      className="ml-1.5 underline decoration-dotted underline-offset-2 hover:text-l1"
                    >
                      显示全部
                    </button>
                  )}
                </p>
              ) : (
                <ul
                  ref={listRef}
                  className={`${inModal ? "min-h-0 flex-1" : "max-h-72"} space-y-0.5 overflow-y-auto overflow-x-hidden px-0.5 py-px pr-1.5`}
                  onScroll={(e) => writeToFetchScroll(scrollRoot, e.currentTarget.scrollTop)}
                >
                  {visibleToFetchItems.map((item) => {
                    const st = toFetchBusy[item.line];
                    const doneName = toFetchDone[item.line];
                    const done = item.done || !!doneName;
                    const skipped = !done && isToFetchSkipped(item, toFetchSkipped);
                    const spotlight = browserSpotlight === item.line;
                    const doi = item.url ? doiToken("", item.url) : "";
                    return (
                      <li
                        key={item.line}
                        data-to-fetch-line={item.line}
                        className={`group/fetch flex min-w-0 flex-wrap items-center gap-1 rounded-md px-1 py-0.5 ${
                          spotlight ? "bg-cta/10 ring-1 ring-inset ring-cta-bd" : "hover:bg-hover"
                        }`}
                      >
                        <button
                          type="button"
                          className={`min-w-0 flex-1 truncate text-left text-xs ${
                            doneName
                              ? "text-l4 line-through hover:text-l2"
                              : skipped
                                ? "text-l4 hover:text-l2"
                                : "text-l2 hover:text-l1"
                          }`}
                          title={
                            doneName
                              ? `在右侧打开 papers/${doneName}`
                              : skipped
                                ? `${item.title}\n已标记跳过（保留仅摘要，不计入缺全文）`
                                : item.url
                                  ? `${item.title}\n用右侧「官网」打开这篇的出版商页面`
                                  : item.title
                          }
                          onClick={() => {
                            rememberAndFocus(item.line);
                            if (doneName) {
                              const rel = toFetchPaperRel(doneName);
                              if (!rel) return;
                              const absPath = absoluteResourcePath(projectPath, rel);
                              if (onOpenPdf) {
                                onOpenPdf(absPath);
                              } else {
                                void showProjectFile({
                                  projectRoot: projectPath,
                                  path: absPath,
                                  from: "待获取清单",
                                });
                              }
                            }
                          }}
                        >
                          {displayCitationTitle(item.title)}
                        </button>
                        {(() => {
                          const info = classifiedToFetchMap.byLine.get(item.line);
                          if (!info || done || skipped) return null;
                          const tone =
                            info.tier === "must"
                              ? "bg-warn text-warn-text"
                              : info.tier === "recommended"
                                ? "bg-inset text-l2"
                                : "bg-inset/60 text-l4";
                          return (
                            <span
                              title={info.reason}
                              className={`shrink-0 rounded-sm px-1 text-micro ${tone}`}
                            >
                              {FETCH_TIER_META[info.tier].label}
                            </span>
                          );
                        })()}
                        {paywallPriorityMatchSet.has(item.line) && (
                          <span
                            className="shrink-0 rounded-sm bg-cta-pill px-1 text-micro font-medium text-cta-pill-text"
                            title={paywallPriority?.label || "本步骤点名优先补齐全文"}
                          >
                            本步优先
                          </span>
                        )}
                        {item.addedOn && (
                          <span
                            className="shrink-0 rounded-sm bg-raised px-1 text-micro text-l3"
                            title={`${item.addedOn} 这一轮新加进待获取的（编号接在上一版后面）`}
                          >
                            新加 {item.addedOn.slice(5)}
                          </span>
                        )}
                        <JournalPills metric={paywallMetrics.get(item.line)} />
                        {done ? (
                          <span
                            className={`shrink-0 text-micro ${doneName ? "text-done" : "text-l4"}`}
                            title={doneName ? `点标题打开 papers/${doneName}` : undefined}
                          >
                            {doneName ? "✓ 已存" : "✓ 已勾"}
                          </span>
                        ) : skipped ? (
                          <span className="flex shrink-0 items-center gap-1">
                            <span
                              className="rounded-sm bg-inset px-1.5 py-0.5 text-micro text-l4"
                              title="已跳过下载，保留仅摘要，不计入缺全文"
                            >
                              仅摘要
                            </span>
                            <button
                              type="button"
                              disabled={st?.status === "busy"}
                              className="inline-flex h-5 items-center rounded px-1 text-micro text-l4 hover:bg-hover hover:text-l1 disabled:opacity-50"
                              title="恢复到待获取清单"
                              onClick={() => toggleSkipToFetchItem(item)}
                            >
                              {st?.status === "busy" ? "恢复中…" : "恢复"}
                            </button>
                          </span>
                        ) : (
                          <span className="flex shrink-0 items-center gap-0.5">
                            {doi && (
                              <button
                                type="button"
                                className="inline-flex h-5 items-center gap-0.5 rounded px-1 text-micro text-l4 opacity-0 transition-opacity hover:bg-hover hover:text-l1 group-hover/fetch:opacity-100 focus-visible:opacity-100"
                                title={`复制 DOI：${doi}`}
                                onClick={() =>
                                  void navigator.clipboard
                                    .writeText(doi)
                                    .then(() => toast(`已复制 DOI：${doi}`, "info"))
                                }
                              >
                                <Copy size={10} strokeWidth={1.8} aria-hidden="true" />
                                <span>DOI</span>
                              </button>
                            )}
                            {item.url && (
                              <PublisherOpenButton
                                url={item.url}
                                title={item.title}
                                projectPath={projectPath}
                                onOpened={() => rememberAndFocus(item.line)}
                                onError={(message) => setBrowserOpenErr(message || null)}
                              />
                            )}
                            <button
                              type="button"
                              className={`${ghostActionClass} shrink-0`}
                              disabled={st?.status === "busy"}
                              title="选一个已下载的 PDF，按本行标题复制进 papers/（文件名随意）"
                              onClick={() => void attachToFetchItem(item)}
                            >
                              {st?.status === "busy" ? "关联中…" : "关联"}
                            </button>
                            <button
                              type="button"
                              disabled={st?.status === "busy"}
                              className="inline-flex h-5 items-center rounded px-1 text-micro text-l4 opacity-0 transition-opacity hover:bg-hover hover:text-l1 group-hover/fetch:opacity-100 focus-visible:opacity-100 disabled:opacity-50"
                              title="下不动或不需要全文时跳过，写入 [仅摘要] 前缀，不计入缺全文（随时可恢复）"
                              onClick={() => toggleSkipToFetchItem(item)}
                            >
                              {st?.status === "busy" ? "保存中…" : "跳过"}
                            </button>
                          </span>
                        )}
                        {!done && st?.status === "ok" && (
                          <span className="shrink-0 text-micro text-done" title={st.note}>
                            ✓ 已存
                          </span>
                        )}
                        {!done && st?.status === "error" && (
                          <span
                            className="max-w-[12rem] shrink-0 truncate text-micro text-err-text"
                            title={st.note ?? ""}
                          >
                            {st.note}
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          ) : (
            <pre className="max-h-72 overflow-auto whitespace-pre-wrap font-mono text-micro leading-5 text-l3">
              {paywallList.text}
            </pre>
          )}
        </>
      )}
      <div className="mt-1.5 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void openPapersDir()}
          title="打开课题的 papers/。PDF 在这里；要挂附件，拖到 Zotero 或 EndNote 里对应的那条文献上"
          className={`${ghostActionClass} shrink-0`}
        >
          打开 papers/
        </button>
        <span className="text-micro text-l4">
          提示：下载好的 PDF 可直接拖进这里，自动按 DOI / 标题匹配进 papers/
        </span>
      </div>
    </div>
  );
}

export interface PaywallModalProps {
  open: boolean;
  projectRoot: string;
  /** 独立打开（如聊天右栏原地打开）时传入的检索步定位目标；StepFlow 传入现成 controller 时可省略 */
  target?: PaywallStepTarget | null;
  /** StepFlow 传入同一份 controller 以与行内清单共享筛选、进度与缓存 */
  controller?: PaywallListController;
  refreshKey?: string;
  /** 每次写入/变更前向后端重读配置与工作区核验检索步仍属当前项目（聊天原地大窗默认开启） */
  reverifyBeforeWrite?: boolean;
  /** 页脚左侧是否展示学校访问方式按钮（默认 true） */
  showInstAccessInFooter?: boolean;
  onOpenPdf?: (path: string) => void;
  onChanged?: () => void;
  onClose: () => void;
}

/**
 * 项目页（StepFlow）与聊天页（RightPaneResearchSignoff）共用的「待获取全文清单」大窗组件（T04b，验收 A07、A08）：
 * - 打开期间独占窗口级拖放仲裁，拖入 PDF 仅匹配进 `papers/`，不会泄漏进底层聊天附件栏；
 * - 切项目时立即关闭旧可写大窗并丢弃迟到响应，写入/变更前可重验检索步归属未发生漂移；
 * - 同一项目内关闭再重开保留用户的排序、筛选、焦点行与滚动偏移。
 */
export default function PaywallModal({
  open,
  projectRoot,
  target = null,
  controller: externalController,
  refreshKey = "",
  reverifyBeforeWrite = false,
  showInstAccessInFooter = true,
  onOpenPdf,
  onChanged,
  onClose,
}: PaywallModalProps) {
  const openRef = useRef(open);
  openRef.current = open;
  const projectRootRef = useRef(projectRoot);
  projectRootRef.current = projectRoot;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const ownerProject = externalController?.projectPath ?? target?.projectRoot ?? projectRoot;
  const modalReady = externalController ? open : open && target !== null;

  // 切换项目或目标项目不匹配时立即关闭旧可写大窗，阻断跨项目误写（A08）
  useEffect(() => {
    if (!modalReady) return;
    if (!samePath(projectRoot, ownerProject, IS_WINDOWS)) {
      onCloseRef.current();
    }
  }, [modalReady, projectRoot, ownerProject]);

  const verifyBeforeWrite = useCallback(
    async (_ctx: { projectRoot: string; worktreePath: string | null }) => {
      if (!openRef.current) return false;
      const expectedRoot = target?.projectRoot ?? ownerProject;
      if (!samePath(projectRootRef.current, expectedRoot, IS_WINDOWS)) {
        onCloseRef.current();
        return false;
      }
      if (!reverifyBeforeWrite || !target) return true;
      const expectedDataRoot = target.commitToProject
        ? target.projectRoot
        : (target.dataWs?.worktreePath ?? target.projectRoot);
      try {
        const live = await loadPaywallTarget(target.projectRoot, target.stepName);
        if (!openRef.current || !samePath(projectRootRef.current, target.projectRoot, IS_WINDOWS)) {
          return false;
        }
        if (!live) {
          toast("当前项目的检索步骤已变更，已停止写入旧清单", "error");
          onCloseRef.current();
          return false;
        }
        const liveDataRoot = live.commitToProject
          ? live.projectRoot
          : (live.dataWs?.worktreePath ?? live.projectRoot);
        if (
          live.commitToProject !== target.commitToProject ||
          !samePath(liveDataRoot, expectedDataRoot, IS_WINDOWS)
        ) {
          toast(
            "检索工作区状态已变化（可能刚合并或归档），请重新打开待获取全文清单后再操作",
            "info",
          );
          onCloseRef.current();
          return false;
        }
        return true;
      } catch (reason) {
        toast(`写入前核验检索步目标失败：${String(reason)}`, "error");
        return false;
      }
    },
    [target, ownerProject, reverifyBeforeWrite],
  );

  const internalController = usePaywallList({
    projectPath: target?.projectRoot ?? projectRoot,
    dataWs: target?.dataWs,
    enabled: !externalController,
    modalOpen: modalReady && !externalController,
    refreshKey,
    beforeWrite: verifyBeforeWrite,
    onChanged,
  });

  const controller = externalController ?? internalController;
  const { paywallList, toFetchDone, toFetchSkipped } = controller;

  if (typeof document === "undefined") return null;

  return createPortal(
    <Modal
      open={modalReady}
      size="xl"
      overflow="hidden"
      panelClassName="!max-w-[min(90vw,1080px)] h-[min(86vh,860px)]"
      contentClassName="flex flex-1 flex-col overflow-hidden"
      title={
        paywallList.text
          ? `待获取全文清单（还缺 ${missingToFetchCount(paywallList.text, toFetchDone, toFetchSkipped)} 篇）`
          : "待获取全文清单"
      }
      description="可按影响因子排序、只看未下、跳过不需要全文的篇目、复制 DOI 或直接拖入已下载的 PDF 自动匹配进 papers/。"
      onClose={onClose}
      footer={
        <>
          {showInstAccessInFooter && (
            <span className="mr-auto inline-flex flex-wrap items-center gap-2">
              <PaywallInstAccessButtons controller={controller} onLeave={onClose} />
            </span>
          )}
          <button type="button" onClick={onClose} className={primaryActionClass}>
            关闭
          </button>
        </>
      }
    >
      {modalReady && (
        <PaywallListBody
          controller={controller}
          inModal
          claimExclusiveDrop={modalReady}
          onOpenPdf={onOpenPdf}
        />
      )}
    </Modal>,
    document.body,
  );
}
