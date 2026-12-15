import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, FolderOpen, RefreshCw } from "lucide-react";
import {
  useZoteroImport,
  type ZoteroCompletedSummary,
  type ZoteroImportController,
} from "../use-zotero-import";
import { Modal } from "./Modal";
import {
  NoticeBar,
  inlineActionClass,
  primaryActionClass,
  quietActionClass,
  secondaryActionClass,
} from "./PageFrame";

/**
 * 同步失败（CAS 版本冲突耗尽或单步 TASK.md 同步失败）时的独立重试提示条：
 * 点击「重试同步」只重跑配置合并或失败的那几步任务书写入，绝不再次调用 `zotero_import`（A15）。
 */
export function ZoteroSyncRetryNotice({
  controller,
}: {
  controller: Pick<
    ZoteroImportController,
    "configSyncError" | "failedTaskSteps" | "syncBusy" | "retrySync"
  >;
}) {
  const { configSyncError, failedTaskSteps, syncBusy, retrySync } = controller;
  if (!configSyncError && failedTaskSteps.length === 0) return null;

  return (
    <div
      data-zotero-sync-failure="1"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warn-border bg-warn-bg/30 px-3 py-2 text-xs text-warn-text"
    >
      <span className="min-w-0 flex-1 leading-5">
        {configSyncError
          ? configSyncError
          : `${failedTaskSteps.length} 个步骤的任务书未同步（${failedTaskSteps.map((f) => f.stepName).join("、")}）`}
      </span>
      <button
        type="button"
        disabled={syncBusy}
        onClick={() => void retrySync()}
        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-warn-border bg-canvas px-2.5 py-1 text-xs font-medium text-l1 hover:bg-hover disabled:opacity-50"
      >
        <RefreshCw size={12} className={syncBusy ? "animate-spin" : ""} aria-hidden="true" />
        {syncBusy ? "同步中…" : "重试同步"}
      </button>
    </div>
  );
}

/**
 * 可展开的缺全文 / 链接附件未找到条目标题列表（A14）。
 */
function MissingPdfExpandableList({ titles }: { titles: readonly string[] }) {
  const [expanded, setExpanded] = useState(false);
  if (titles.length === 0) return null;

  return (
    <div className="mt-1.5">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-l2 hover:bg-hover hover:text-l1"
      >
        {expanded ? (
          <ChevronDown size={13} strokeWidth={1.8} aria-hidden="true" />
        ) : (
          <ChevronRight size={13} strokeWidth={1.8} aria-hidden="true" />
        )}
        <span>缺全文 / 链接附件未找到（{titles.length} 条）</span>
      </button>
      {expanded && (
        <ul
          data-zotero-missing-titles="1"
          className="mt-1 max-h-36 list-disc space-y-0.5 overflow-y-auto pl-6 text-xs text-l3"
        >
          {titles.map((t, idx) => (
            <li key={`${idx}-${t}`}>{t}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * 项目页「文献与数据」面板内的导入反馈与同步重试提示块（与 ProjectGroup 抽取前文案逐项对齐）。
 */
export function ZoteroImportStatusNotice({
  controller,
}: {
  controller: ZoteroImportController;
}) {
  const {
    importMsg,
    zoteroMsg,
    completedSummary,
    dismissImportMsg,
    dismissZoteroMsg,
    pickZoteroDir,
  } = controller;

  return (
    <>
      {importMsg && <NoticeBar onDismiss={dismissImportMsg}>{importMsg}</NoticeBar>}
      {zoteroMsg && (
        <div className="rounded-md ccode-well px-3 py-2.5 text-xs leading-5 text-l2">
          <div className="flex items-start gap-2">
            <span className="min-w-0 flex-1">
              {zoteroMsg}
              {zoteroMsg.includes("没找到") &&
                " 选含 zotero.sqlite 的那一层，通常是「Zotero」。storage 里 5GJUJ4V2 这种短码是它存 PDF 的内部目录，不是库。"}
            </span>
            {zoteroMsg.includes("没找到") && (
              <button
                type="button"
                onClick={() => void pickZoteroDir()}
                className="shrink-0 rounded-sm border border-field px-1.5 py-0.5 text-l2 hover:bg-hover hover:text-l1"
              >
                选择目录
              </button>
            )}
            <button
              type="button"
              onClick={dismissZoteroMsg}
              className="shrink-0 rounded-sm px-1 py-0.5 text-l4 hover:bg-hover hover:text-l1"
            >
              知道了
            </button>
          </div>
          {completedSummary?.kind === "zotero" &&
            completedSummary.missingTitles.length > 0 && (
              <MissingPdfExpandableList titles={completedSummary.missingTitles} />
            )}
        </div>
      )}
      <ZoteroSyncRetryNotice controller={controller} />
    </>
  );
}

/**
 * Zotero 分类列表与整库二次确认体（弹窗与主对话 S03 行内面板共用）。
 */
function ZoteroLibraryPickerBody({
  controller,
}: {
  controller: ZoteroImportController;
}) {
  const lib = controller.library;
  if (!lib) return null;

  return (
    <div>
      <button
        type="button"
        className="mt-1 inline-flex items-center gap-1.5 text-left text-xs text-l3 hover:text-l1"
        onClick={() => void controller.pickAttachmentBase()}
      >
        <FolderOpen size={12} aria-hidden="true" />
        <span>
          链接附件基目录：
          {controller.attachmentBase ?? "未指定（使用相对链接附件时选择）"}
        </span>
      </button>

      {controller.confirmingAll ? (
        <div
          data-zotero-confirm-all="1"
          className="mt-3 space-y-2.5 rounded-xl border border-cta-bd/60 bg-cta/10 p-3"
        >
          <p className="text-xs leading-5 text-l1">
            将导入整个 Zotero 库（含未分类，共{" "}
            <strong className="font-semibold">{lib.total}</strong>{" "}
            条题录）。已有 PDF 按原路径只读引用，不复制、不修改你的 Zotero 库。确认导入整库？
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={controller.busy || lib.total === 0}
              onClick={() => void controller.importZotero(null)}
              className={`${primaryActionClass} disabled:opacity-50`}
            >
              {controller.busy ? "导入中…" : `确认导入整库（${lib.total} 条）`}
            </button>
            <button
              type="button"
              disabled={controller.busy}
              onClick={controller.cancelWholeLibraryConfirm}
              className={secondaryActionClass}
            >
              返回
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-3 max-h-64 space-y-1 overflow-y-auto">
          {lib.collections.map((c) => (
            <button
              key={c.id}
              type="button"
              disabled={controller.busy || c.count === 0}
              onClick={() => void controller.importZotero(c.id)}
              className="flex w-full items-center gap-2 rounded-md ccode-well px-2.5 py-2 text-left hover:bg-hover disabled:opacity-40"
            >
              <span className="min-w-0 flex-1 truncate text-sm text-l1">{c.name}</span>
              <span className="shrink-0 text-micro text-l4">{c.count} 条</span>
            </button>
          ))}
          <button
            type="button"
            disabled={controller.busy}
            onClick={() => void controller.requestWholeLibrary()}
            className="flex w-full items-center gap-2 rounded-md border border-dashed border-field px-2.5 py-2 text-left hover:bg-hover disabled:opacity-40"
          >
            <span className="min-w-0 flex-1 truncate text-sm text-l2">
              整个库（含未分类）
            </span>
            <span className="shrink-0 text-micro text-l4">{lib.total} 条</span>
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * 项目页（ProjectGroup）使用的 Zotero 分类选择弹窗（抽取自 ProjectGroup，保留全部原有文案与路径展示，补齐整库范围确认与切换数据目录）。
 */
export function ZoteroLibraryModal({
  controller,
}: {
  controller: ZoteroImportController;
}) {
  const lib = controller.library;
  if (!lib) return null;

  return (
    <Modal
      open
      size="md"
      title="从 Zotero 导入"
      onClose={controller.closeLibraryModal}
      footer={
        <>
          <span
            className="mr-auto min-w-0 flex-1 truncate font-mono text-micro text-l4"
            title={lib.dbPath}
          >
            {lib.dbPath}
          </span>
          <button
            type="button"
            disabled={controller.busy}
            onClick={() => void controller.pickZoteroDir()}
            className={inlineActionClass}
          >
            指定数据目录
          </button>
          <button
            type="button"
            onClick={controller.closeLibraryModal}
            className={secondaryActionClass}
          >
            取消
          </button>
        </>
      }
    >
      <p className="text-xs text-l3">
        生成 references.bib；PDF 只登记位置，不复制。
        <span className="text-l4">你的 Zotero 库只读不改。</span>
      </p>
      <ZoteroLibraryPickerBody controller={controller} />
    </Modal>
  );
}

/**
 * 主对话原地 S03 资料导入面板（支持 Zotero 分类/整库只读导入与本地目录/题录文件导入，对应规格 §04 S03、§06.A，验收 A14–A16）。
 */
export default function ZoteroImportPanel({
  projectPath,
  initialMode = "zotero",
  allowModeSwitch = false,
  skipLabel,
  onSkip,
  onImported,
}: {
  projectPath: string;
  initialMode?: "zotero" | "local";
  /** 从「清单 → 导入文献资料」再次进入时允许在 Zotero 与本地资料之间随时切换 */
  allowModeSwitch?: boolean;
  skipLabel?: string;
  onSkip: () => void;
  onImported?: (summary: ZoteroCompletedSummary) => void;
}) {
  const [mode, setMode] = useState<"zotero" | "local">(initialMode);
  const [showCollections, setShowCollections] = useState(true);
  const [repickingAfterImport, setRepickingAfterImport] = useState(false);

  const controller = useZoteroImport({
    projectPath,
    onImported: (summary) => {
      setRepickingAfterImport(false);
      onImported?.(summary);
    },
  });

  const probedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    setMode(initialMode);
    setShowCollections(true);
    setRepickingAfterImport(false);
    probedKeyRef.current = null;
  }, [projectPath, initialMode]);

  useEffect(() => {
    if (mode !== "zotero") return;
    const probeKey = `${projectPath}::zotero`;
    if (probedKeyRef.current === probeKey) return;
    probedKeyRef.current = probeKey;
    void controller.openZotero(undefined, { autoPickOnMissing: false });
  }, [mode, projectPath, controller]);

  const summary = !repickingAfterImport ? controller.completedSummary : null;

  return (
    <section
      data-research-main-import={mode}
      aria-label="导入文献与本地资料"
      className="mx-auto w-full max-w-[40rem] rounded-2xl ccode-well p-4"
    >
      {allowModeSwitch && (
        <div className="mb-3 flex items-center gap-1 rounded-lg bg-inset p-0.5 text-xs">
          <button
            type="button"
            aria-pressed={mode === "zotero"}
            onClick={() => {
              setMode("zotero");
              setRepickingAfterImport(false);
              controller.clearLocalError();
            }}
            className={`flex-1 rounded-md px-2.5 py-1 transition-colors ${
              mode === "zotero"
                ? "bg-canvas font-medium text-l1 shadow-xs"
                : "text-l3 hover:text-l1"
            }`}
          >
            从 Zotero 导入
          </button>
          <button
            type="button"
            aria-pressed={mode === "local"}
            onClick={() => {
              setMode("local");
              setRepickingAfterImport(false);
            }}
            className={`flex-1 rounded-md px-2.5 py-1 transition-colors ${
              mode === "local"
                ? "bg-canvas font-medium text-l1 shadow-xs"
                : "text-l3 hover:text-l1"
            }`}
          >
            本地 PDF / 题录
          </button>
        </div>
      )}

      {summary ? (
        <div data-research-import-done={summary.kind} className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-medium text-l1">
              {summary.alreadyImported ? "这批已导入过，没有重复添加" : "资料已就绪"}
            </p>
            <button
              type="button"
              onClick={() => {
                setRepickingAfterImport(true);
                if (mode === "zotero") {
                  void controller.openZotero(undefined, { autoPickOnMissing: false });
                }
              }}
              className={quietActionClass}
            >
              {mode === "zotero" ? "导入其他分类" : "继续添加资料"}
            </button>
          </div>

          {summary.kind === "zotero" ? (
            <div className="rounded-xl bg-inset/60 px-3 py-2.5 text-xs leading-5 text-l2">
              <p>
                读到 <strong className="font-semibold text-l1">{summary.itemCount}</strong> 条题录、
                <strong className="font-semibold text-l1">{summary.pdfCount}</strong>{" "}
                篇已有全文（只读引用原 PDF）、
                <strong className="font-semibold text-l1">{summary.missingPdf}</strong> 条缺全文
                {summary.bibRel ? `（写入 ${summary.bibRel}，原库只读）` : "（原库只读）"}。
              </p>
              {summary.alreadyImported && (
                <p className="mt-1 text-l3">
                  同一库与分类下的这批条目此前已导入，未新建重复批次文件，也未重复登记项目资源。
                </p>
              )}
              <MissingPdfExpandableList titles={summary.missingTitles} />
            </div>
          ) : (
            <div className="rounded-xl bg-inset/60 px-3 py-2.5 text-xs leading-5 text-l2">
              {summary.detailLine}
            </div>
          )}

          <ZoteroSyncRetryNotice controller={controller} />
        </div>
      ) : mode === "zotero" ? (
        controller.missingLibrary ? (
          <div data-zotero-missing="1" className="space-y-3">
            <div>
              <h3 className="text-sm font-semibold text-l1">未找到默认 Zotero 数据目录</h3>
              <p className="mt-1 text-xs leading-5 text-l3">
                {controller.zoteroMsg ?? "没找到 Zotero 数据目录（默认 ~/Zotero）。"}
                {" "}选含 <code>zotero.sqlite</code> 的那一层目录即可；也可以改用本地 PDF / 题录，或先跳过直接开始讨论。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={controller.busy}
                onClick={() => void controller.pickZoteroDir()}
                className={primaryActionClass}
              >
                选择 Zotero 数据目录
              </button>
              <button
                type="button"
                disabled={controller.busy}
                onClick={() => {
                  controller.dismissZoteroMsg();
                  setMode("local");
                }}
                className={secondaryActionClass}
              >
                改用本地资料
              </button>
              <button
                type="button"
                disabled={controller.busy}
                onClick={onSkip}
                className={secondaryActionClass}
              >
                跳过
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-2.5">
            <div>
              <h3 className="text-sm font-semibold text-l1">
                你已有 Zotero 文献，可以先选一个分类。
              </h3>
              <p className="mt-0.5 text-xs leading-5 text-l3">
                生成 references.bib；已有 PDF 按原路径只读引用，不复制、不改动你的 Zotero 库。
                {controller.zoteroDir ? `（当前目录：${controller.zoteroDir}）` : ""}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={controller.busy}
                aria-pressed={Boolean(controller.library) && showCollections && !controller.confirmingAll}
                onClick={() => {
                  setShowCollections(true);
                  controller.cancelWholeLibraryConfirm();
                  if (!controller.library) {
                    void controller.openZotero(undefined, { autoPickOnMissing: false });
                  }
                }}
                className={primaryActionClass}
              >
                {controller.busy && !controller.library ? "探测中…" : "选择分类"}
              </button>
              <button
                type="button"
                disabled={controller.busy}
                onClick={() => {
                  setShowCollections(true);
                  void controller.requestWholeLibrary();
                }}
                className={secondaryActionClass}
              >
                整库
              </button>
              <button
                type="button"
                disabled={controller.busy}
                onClick={() => {
                  setShowCollections(true);
                  void controller.pickZoteroDir();
                }}
                className={secondaryActionClass}
              >
                指定数据目录
              </button>
              <button
                type="button"
                disabled={controller.busy}
                onClick={onSkip}
                className={quietActionClass}
              >
                {skipLabel ?? "暂时跳过"}
              </button>
            </div>

            {showCollections && controller.library && (
              <ZoteroLibraryPickerBody controller={controller} />
            )}

            {controller.zoteroMsg && !controller.missingLibrary && (
              <NoticeBar tone="err" onDismiss={controller.dismissZoteroMsg}>
                {controller.zoteroMsg}
              </NoticeBar>
            )}
          </div>
        )
      ) : (
        <div data-local-materials-panel="1" className="space-y-2.5">
          <div>
            <h3 className="text-sm font-semibold text-l1">
              你已有本地 PDF 或题录，可以先登记目录或从文件导入。
            </h3>
            <p className="mt-0.5 text-xs leading-5 text-l3">
              选择目录只读登记原路径（不复制、不移动、不删除原文件）；从文件导入会将 RIS / BibTeX 等题录放入{" "}
              <code>papers/imports/</code> 供检索步自动解析合并。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={controller.busy}
              onClick={() => void controller.importLocalDirectory()}
              className={primaryActionClass}
            >
              {controller.busy ? "处理中…" : "选择目录"}
            </button>
            <button
              type="button"
              disabled={controller.busy}
              onClick={() =>
                void controller.importSearchResults({
                  updateLitSourceToFolder: true,
                  title: "选择题录文件（RIS / BibTeX / XML / CSV / TXT）",
                  filterName: "题录与检索结果（RIS / BibTeX / XML / CSV / TXT）",
                  extensions: ["ris", "bib", "xml", "enw", "csv", "txt"],
                })
              }
              className={secondaryActionClass}
            >
              从文件导入
            </button>
            <button
              type="button"
              disabled={controller.busy}
              onClick={onSkip}
              className={quietActionClass}
            >
              跳过
            </button>
          </div>

          {controller.localError && (
            <NoticeBar tone="err" onDismiss={controller.clearLocalError}>
              {controller.localError}
            </NoticeBar>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * 主对话「清单 → 导入文献资料」随时重入 S03 的弹窗封装（不跳项目档案页）。
 */
export function ResearchMaterialsImportModal({
  open,
  projectPath,
  initialMode = "zotero",
  onClose,
  onImported,
}: {
  open: boolean;
  projectPath: string;
  initialMode?: "zotero" | "local";
  onClose: () => void;
  onImported?: (summary: ZoteroCompletedSummary) => void;
}) {
  if (!open) return null;
  return (
    <Modal open size="lg" title="导入文献资料" onClose={onClose}>
      <ZoteroImportPanel
        projectPath={projectPath}
        initialMode={initialMode}
        allowModeSwitch
        skipLabel="关闭"
        onSkip={onClose}
        onImported={onImported}
      />
    </Modal>
  );
}
