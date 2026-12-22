/**
 * 科研主对话（`project-main:`）换模型「带着项目进展接续」原地交接逐项勾选面板（T14b，验收 A31）。
 *
 * 交互与安全边界：
 * - 仅在已登记科研项目的 `project-main:` 主对话且选定了接力目标（`relay?.pick`）时原地展开；
 * - 非科研项目（编程/工作）或普通子会话/随手聊一律返回 `null`，维持既有单行接力提示；
 * - 交接条目由后端 `main_chat_handoff_items` 按 8 类枚举并脱敏，默认勾选第 1–7 类，不勾第 8 类「未确认推测」（标「不会写进长期知识」）；
 * - 确认时只将勾选的稳定 `includeIds` 传给后端 `relay_prepare`，不上传任何前端文本正文；
 * - 新会话启动失败或用户点「取消」时，保留原会话与主对话指向不变。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowLeftRight, AlertCircle, RefreshCw } from "lucide-react";
import { IS_WINDOWS } from "../hotkeys";
import {
  buildSelectedHandoffRequest,
  computeDefaultHandoffCheckedIds,
  groupHandoffItemsByCategory,
  HYPOTHESIS_BADGE_TEXT,
  isResearchMainChatForHandoff,
  setCategoryHandoffCheckedIds,
  toggleHandoffItemId,
  type MainChatHandoffItemDto,
  type ProjectHandoffRequestDto,
} from "../main-chat-handoff";
import { samePath } from "../path-utils";
import { useAppStore } from "../store";
import type { RelayPickState } from "../terminal-view-types";
import { AGENTS, type ChatSendResult, type ProjectDto } from "../types";

export interface HandoffLiveSelection {
  active: boolean;
  loading: boolean;
  request: ProjectHandoffRequestDto | null;
}

export interface MainChatHandoffPanelProps {
  cwd?: string | null;
  tabId?: string | null;
  reuseKey?: string | null;
  relay?: RelayPickState | null;
  onCancel: () => void;
  onConfirm: (projectHandoff: ProjectHandoffRequestDto) => Promise<ChatSendResult>;
  onSelectionChange?: (selection: HandoffLiveSelection) => void;
}

export default function MainChatHandoffPanel({
  cwd,
  tabId = null,
  reuseKey,
  relay,
  onCancel,
  onConfirm,
  onSelectionChange,
}: MainChatHandoffPanelProps) {
  const terminalRunInputs = useAppStore((s) => s.terminalRunInputs);
  const projectsVersion = useAppStore((s) => s.projectsVersion);
  const profiles = useAppStore((s) => s.profiles);
  const [fetchedProjects, setFetchedProjects] = useState<ProjectDto[]>([]);
  const [items, setItems] = useState<MainChatHandoffItemDto[]>([]);
  const [checkedIds, setCheckedIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const submittingRef = useRef(false);

  const storeReuseKey = useMemo(
    () => (tabId ? (terminalRunInputs.find((r) => r.tabId === tabId)?.reuseKey ?? null) : null),
    [tabId, terminalRunInputs],
  );
  const effectiveReuseKey = reuseKey ?? storeReuseKey;
  const pick = relay?.pick ?? null;

  useEffect(() => {
    const root = cwd?.trim() ?? "";
    if (!root || !effectiveReuseKey?.startsWith("project-main:")) {
      setFetchedProjects([]);
      return;
    }
    let cancelled = false;
    void invoke<ProjectDto[] | null>("list_projects")
      .then((list) => {
        if (!cancelled) setFetchedProjects(Array.isArray(list) ? list : []);
      })
      .catch(() => {
        if (!cancelled) setFetchedProjects([]);
      });
    return () => {
      cancelled = true;
    };
  }, [cwd, effectiveReuseKey, projectsVersion]);

  const matchedProject = useMemo(() => {
    const root = cwd?.trim() ?? "";
    if (!root) return null;
    return fetchedProjects.find((p: ProjectDto) => samePath(p.path, root, IS_WINDOWS)) ?? null;
  }, [cwd, fetchedProjects]);

  const isResearchMain = isResearchMainChatForHandoff({
    cwd,
    reuseKey: effectiveReuseKey,
    workMode: matchedProject?.workMode,
    hasRegisteredProject: Boolean(matchedProject),
    isWindows: IS_WINDOWS,
  });

  const panelActive = Boolean(isResearchMain && pick && cwd);
  const sourceSig = relay?.source
    ? `${relay.source.agent}:${relay.source.sessionId}:${relay.source.filePath}`
    : "";

  useEffect(() => {
    if (!panelActive || !cwd) {
      setItems([]);
      setCheckedIds([]);
      setLoading(false);
      setLoadError(null);
      setSubmitError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setSubmitError(null);
    void invoke<MainChatHandoffItemDto[]>("main_chat_handoff_items", {
      projectRoot: cwd,
      sourceSession: relay?.source ?? null,
    })
      .then((list) => {
        if (cancelled) return;
        const safeList = Array.isArray(list) ? list : [];
        setItems(safeList);
        setCheckedIds(computeDefaultHandoffCheckedIds(safeList));
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelActive, cwd, sourceSig, reloadSeq]);

  const selectedRequest = useMemo<ProjectHandoffRequestDto | null>(() => {
    if (!panelActive || !cwd) return null;
    return buildSelectedHandoffRequest(cwd, items, checkedIds);
  }, [panelActive, cwd, items, checkedIds]);

  useEffect(() => {
    onSelectionChange?.({
      active: panelActive,
      loading,
      request: panelActive && !loading && !loadError ? selectedRequest : null,
    });
  }, [panelActive, loading, loadError, selectedRequest, onSelectionChange]);

  if (!panelActive || !pick || !cwd) return null;

  const targetAgentLabel = AGENTS.find((a) => a.id === pick.agentId)?.label ?? pick.agentId;
  const targetProfileName = profiles.find((p) => p.id === pick.profileId)?.name ?? null;
  const targetSummary = [targetAgentLabel, targetProfileName, pick.model || null]
    .filter(Boolean)
    .join(" · ");

  const groups = groupHandoffItemsByCategory(items);
  const checkedSet = new Set(checkedIds);
  const totalCount = items.length;
  const selectedCount = items.filter((i) => checkedSet.has(i.id)).length;

  async function handleConfirmClick() {
    if (submittingRef.current || loading || Boolean(loadError) || !selectedRequest) return;
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await onConfirm(selectedRequest);
      if (res.error) {
        setSubmitError(res.error);
      }
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  return (
    <section
      data-testid="main-chat-handoff-panel"
      aria-label="带着项目进展接续预览面板"
      className="mx-auto mb-2 w-full max-w-[45rem] px-4"
    >
      <div className="rounded-xl border border-hairline bg-raised px-3.5 py-3 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-2 border-b border-hairline/80 pb-2.5">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-xs font-medium text-l1">
              <ArrowLeftRight size={14} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-cta-pill-text" />
              <span>带着项目进展接续</span>
              <span className="text-l4" aria-hidden="true">·</span>
              <span className="truncate text-cta-pill-text">{targetSummary}</span>
            </div>
            <p className="mt-0.5 text-micro leading-4 text-l3">
              请勾选允许带入新主会话的项目进展与资料。未勾选的内容不会写入交接简报；接续成功后才切换主对话指向，原对话仍可回看。
            </p>
          </div>
          <button
            type="button"
            onClick={() => setReloadSeq((n) => n + 1)}
            disabled={loading || submitting}
            title="重新读取本地项目进展"
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-micro text-l3 hover:bg-hover hover:text-l1 disabled:opacity-45"
          >
            <RefreshCw size={11} strokeWidth={1.8} aria-hidden="true" />
            <span>刷新清单</span>
          </button>
        </div>

        {loading ? (
          <div className="py-4 text-xs text-l3" data-testid="handoff-panel-loading">
            正在读取项目已确认知识、正式版本与资料清单…
          </div>
        ) : loadError ? (
          <div className="my-2.5 flex items-center justify-between gap-2 rounded-lg border border-err-text/30 bg-err/[0.06] px-3 py-2 text-xs text-err-text">
            <span className="flex items-center gap-1.5">
              <AlertCircle size={13} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
              <span>读取交接清单失败：{loadError}</span>
            </span>
            <button
              type="button"
              onClick={() => setReloadSeq((n) => n + 1)}
              className="shrink-0 rounded-md border border-hairline bg-inset px-2 py-0.5 text-micro text-l1 hover:bg-hover"
            >
              重试
            </button>
          </div>
        ) : (
          <div className="mt-2.5 max-h-64 space-y-2.5 overflow-y-auto pr-1">
            {groups.map(({ spec, items: groupItems }) => {
              const isHypothesisGroup = spec.id === "unconfirmed_hypotheses";
              const groupCheckedCount = groupItems.filter((i) => checkedSet.has(i.id)).length;
              const allChecked = groupItems.length > 0 && groupCheckedCount === groupItems.length;
              return (
                <div
                  key={spec.id}
                  data-testid={`handoff-group-${spec.id}`}
                  className={`rounded-lg border px-2.5 py-2 ${
                    isHypothesisGroup
                      ? "border-warn-text/30 bg-warn/[0.04]"
                      : "border-hairline/80 bg-inset/40"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="text-xs font-medium text-l1">
                        {spec.order}. {spec.label}
                      </span>
                      {isHypothesisGroup && (
                        <span
                          data-testid="handoff-hypothesis-note"
                          className="rounded border border-warn-text/30 bg-warn/[0.1] px-1.5 py-0.2 text-micro text-warn-text"
                        >
                          {HYPOTHESIS_BADGE_TEXT}
                        </span>
                      )}
                      {groupItems.length > 0 && (
                        <span className="text-micro text-l4">
                          （{groupCheckedCount}/{groupItems.length}）
                        </span>
                      )}
                    </div>
                    {groupItems.length > 1 && (
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={() =>
                          setCheckedIds((prev) =>
                            setCategoryHandoffCheckedIds(prev, groupItems, !allChecked),
                          )
                        }
                        className="shrink-0 rounded px-1.5 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1 disabled:opacity-45"
                      >
                        {allChecked ? "全不选" : "全选"}
                      </button>
                    )}
                  </div>

                  {groupItems.length === 0 ? (
                    <p className="mt-1 text-micro text-l4">
                      当前没有待筛选的未确认推测（模型推测默认不带入，且{HYPOTHESIS_BADGE_TEXT}）。
                    </p>
                  ) : (
                    <ul className="mt-1.5 space-y-1">
                      {groupItems.map((item) => {
                        const checked = checkedSet.has(item.id);
                        return (
                          <li key={item.id}>
                            <label
                              data-testid={`handoff-item-${item.id}`}
                              data-handoff-category={item.category}
                              className="flex cursor-pointer items-start gap-2 rounded-md px-1.5 py-1 transition-colors hover:bg-hover/60"
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={submitting}
                                data-handoff-id={item.id}
                                onChange={() =>
                                  setCheckedIds((prev) => toggleHandoffItemId(prev, item.id))
                                }
                                className="mt-0.5 h-3.5 w-3.5 shrink-0 cursor-pointer accent-cta"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="text-xs font-medium text-l1">{item.title}</span>
                                  {item.badge && (
                                    <span className="rounded border border-hairline bg-canvas px-1.5 py-0.2 text-micro text-l3">
                                      {item.badge}
                                    </span>
                                  )}
                                </div>
                                {item.summary && (
                                  <p className="mt-0.5 break-words text-micro leading-4 text-l3">
                                    {item.summary}
                                  </p>
                                )}
                                {item.sourceNote && (
                                  <p className="mt-0.5 text-micro leading-4 text-l4">
                                    {item.sourceNote}
                                  </p>
                                )}
                              </div>
                            </label>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {submitError && (
          <div
            role="alert"
            data-testid="handoff-submit-error"
            className="mt-2 rounded-lg border border-err-text/30 bg-err/[0.06] px-2.5 py-1.5 text-micro leading-4 text-err-text"
          >
            {submitError}
          </div>
        )}

        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-hairline/80 pt-2">
          <span className="text-micro text-l3" data-testid="handoff-selected-count">
            已勾选 {selectedCount} / {totalCount} 项（可直接在下方输入框附言，或直接确认接续）
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              data-testid="handoff-cancel-btn"
              disabled={submitting}
              onClick={onCancel}
              className="h-7 rounded-md px-2.5 text-xs text-l3 hover:bg-hover hover:text-l1 disabled:opacity-45"
            >
              取消
            </button>
            <button
              type="button"
              data-testid="handoff-confirm-btn"
              disabled={loading || Boolean(loadError) || submitting || Boolean(relay?.blocked)}
              onClick={() => void handleConfirmClick()}
              className="h-7 rounded-md bg-cta px-3 text-xs font-medium text-cta-text transition-opacity hover:opacity-90 disabled:opacity-45"
            >
              {submitting ? "正在接续…" : `确认并切换到 ${targetAgentLabel}`}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
