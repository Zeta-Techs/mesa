import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AlertTriangle, ListChecks } from "lucide-react";
import { IS_WINDOWS } from "../hotkeys";
import { samePath } from "../path-utils";
import { useAppStore } from "../store";
import type { ProjectDto } from "../types";
import { requestResearchPaneTab, useResearchChecklist } from "../use-research-checklist";
import { resolveProjectEntryRoute } from "../workspace-flow";

/**
 * 科研项目主对话顶栏「清单 n」入口按钮（T03，对应 docs/design-research-main-chat.md §03、§06.C，验收 A04、A05）：
 * - 仅在已登记科研项目的对话中渲染，编程项目、日常项目与随手聊一律不显示；
 * - 数字按事项组计（0..3），与右栏「科研签字 → 任务与清单」同源消费 `useResearchChecklist`；
 * - 读取失败显式展示「清单 · 读取失败」，绝不静默伪装成 0；
 * - 点击展开右栏「科研签字」并强制落到「任务与清单」子页签。
 */
export default function ResearchChecklistButton({
  cwd,
  active = false,
  onOpen,
}: {
  cwd: string | null;
  active?: boolean;
  onOpen: () => void;
}) {
  const [researchProject, setResearchProject] = useState<ProjectDto | null>(null);
  const projectsVersion = useAppStore((s) => s.projectsVersion);

  useEffect(() => {
    let alive = true;
    if (!cwd) {
      setResearchProject(null);
      return;
    }
    void invoke<ProjectDto[]>("list_projects")
      .then((list) => {
        if (!alive) return;
        const safe = Array.isArray(list) ? list : [];
        const hit = safe.find((p) => samePath(p.path, cwd, IS_WINDOWS)) ?? null;
        setResearchProject(
          hit && resolveProjectEntryRoute(hit).workKind === "research" ? hit : null,
        );
      })
      .catch(() => {
        if (alive) setResearchProject(null);
      });
    return () => {
      alive = false;
    };
  }, [cwd, projectsVersion]);

  const { snapshot } = useResearchChecklist(researchProject?.path ?? null, {
    enabled: Boolean(researchProject),
  });

  if (!researchProject) return null;

  const isError = snapshot.status === "error";
  const isLoading = snapshot.status === "loading";
  const candDiff = snapshot.status === "ready" && snapshot.candidateDiff?.hasChanges ? snapshot.candidateDiff : null;
  const diffSuffix = candDiff
    ? ` · 正式纳入 ${snapshot.includedCount} 篇（${candDiff.summaryText}）`
    : "";
  const title = isError
    ? `读取科研清单失败：${snapshot.error ?? "点击打开任务与清单重试"}`
    : isLoading
      ? "正在读取科研项目待处理清单…"
      : snapshot.groupCount > 0
        ? `待处理清单共 ${snapshot.groupCount} 组（待确认 ${snapshot.pendingConfirmCount} 篇 · 缺全文 ${snapshot.missingFulltextCount} 篇 · 待审 ${snapshot.reviewCandidateCount} 份）${diffSuffix}`
        : `科研任务与清单（当前无待处理事项组）${diffSuffix}`;

  return (
    <button
      type="button"
      data-checklist-formal-count={snapshot.status === "ready" ? String(snapshot.includedCount) : undefined}
      data-checklist-candidate-diff={candDiff ? candDiff.summaryText : undefined}
      onClick={() => {
        requestResearchPaneTab("tasks");
        onOpen();
      }}
      aria-pressed={active}
      title={title}
      className={`inline-flex h-7 items-center gap-1 rounded-md px-2 text-micro transition-colors ${
        isError
          ? "bg-err-bg/50 text-err-text hover:bg-err-bg/80"
          : active
            ? "bg-seg-sel font-medium text-l1"
            : snapshot.groupCount > 0
              ? "bg-cta-pill/80 font-medium text-cta-pill-text hover:bg-cta-pill"
              : "text-l2 hover:bg-hover hover:text-l1"
      }`}
    >
      {isError ? (
        <AlertTriangle size={13} strokeWidth={1.7} aria-hidden="true" />
      ) : (
        <ListChecks size={13.5} strokeWidth={1.6} aria-hidden="true" />
      )}
      <span>
        {isError ? "清单 · 读取失败" : isLoading ? "清单 …" : `清单 ${snapshot.groupCount}`}
      </span>
      {candDiff && (
        <span data-checklist-btn-diff="1" className="tabular-nums opacity-85">
          · 正式 {snapshot.includedCount}
          {candDiff.addedCount > 0 && candDiff.completedCount === 0 && candDiff.removedCount === 0
            ? `（+${candDiff.addedCount} 待审）`
            : "（候选待审）"}
        </span>
      )}
    </button>
  );
}
