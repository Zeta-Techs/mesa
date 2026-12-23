import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AlertTriangle, ListChecks } from "lucide-react";
import { IS_WINDOWS } from "../hotkeys";
import { pathKey, samePath } from "../path-utils";
import { useAppStore } from "../store";
import type { ProjectDto } from "../types";
import { requestResearchPaneTab, useResearchChecklist } from "../use-research-checklist";
import { resolveProjectEntryRoute } from "../workspace-flow";

/**
 * 科研项目主对话顶栏「清单 n」入口按钮（T03，对应 docs/design-research-main-chat.md §03、§06.C，验收 A04、A05）：
 * - 仅在已登记科研流程项目的对话中渲染，普通对话文件夹（chat）、编程项目、日常项目与随手聊一律不显示；
 * - 无待处理事项组且无已纳入正式文献（且未在查看该面板 / 无读取错误）时自动隐藏，绝不在顶栏常驻「清单 0」噪音；
 * - 数字只算文献事项组（待确认 / 缺全文，0..2）；待审成果由旁边的「待处理」计数，这里不重复计、也不高亮；
 * - 没有文献事项但已有正式纳入库则温和呈现「清单 · N 篇」；读取失败显式展示「清单 · 读取失败」；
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
  const projectKinds = useAppStore((s) => s.projectKinds);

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
        const kind = hit ? projectKinds[pathKey(hit.path, IS_WINDOWS)] : undefined;
        setResearchProject(
          hit && kind !== "chat" && resolveProjectEntryRoute(hit).workKind === "research" ? hit : null,
        );
      })
      .catch(() => {
        if (alive) setResearchProject(null);
      });
    return () => {
      alive = false;
    };
  }, [cwd, projectsVersion, projectKinds]);

  const { snapshot } = useResearchChecklist(researchProject?.path ?? null, {
    enabled: Boolean(researchProject),
  });

  if (!researchProject) return null;

  const isError = snapshot.status === "error";
  const isLoading = snapshot.status === "loading";
  const candDiff = snapshot.status === "ready" && snapshot.candidateDiff?.hasChanges ? snapshot.candidateDiff : null;

  // 零噪音：加载中不闪占位，且无待处理事项、无正式纳入文献、无候选差异、当前未激活该面板时不露「清单 0」
  if (isLoading && !active) return null;
  if (
    snapshot.status === "ready" &&
    snapshot.groupCount === 0 &&
    snapshot.includedCount === 0 &&
    !candDiff &&
    !active
  ) {
    return null;
  }

  const literatureTodoCount =
    (snapshot.pendingConfirmCount > 0 ? 1 : 0) + (snapshot.missingFulltextCount > 0 ? 1 : 0);
  const reviewHint =
    snapshot.reviewCandidateCount > 0
      ? `；另有 ${snapshot.reviewCandidateCount} 份成果待审，计在「待处理」里`
      : "";
  const diffSuffix = candDiff
    ? ` · 正式纳入 ${snapshot.includedCount} 篇（${candDiff.summaryText}）`
    : "";
  const title = isError
    ? `读取科研清单失败：${snapshot.error ?? "点击打开任务与清单重试"}`
    : isLoading
      ? "正在读取科研项目待处理清单…"
      : literatureTodoCount > 0
        ? `任务与清单：文献待确认 ${snapshot.pendingConfirmCount} 篇 · 缺全文 ${snapshot.missingFulltextCount} 篇${reviewHint}${diffSuffix}`
        : `任务与清单：正式纳入 ${snapshot.includedCount} 篇，没有要补的文献${reviewHint}${diffSuffix}`;
  const label = isError
    ? "清单 · 读取失败"
    : isLoading
      ? "清单 …"
      : literatureTodoCount > 0
        ? `清单 ${literatureTodoCount}`
        : snapshot.includedCount > 0
          ? `清单 · ${snapshot.includedCount} 篇`
          : "清单";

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
      aria-label={label}
      className={`inline-flex h-7 items-center gap-1 rounded-md px-2 text-micro transition-colors ${
        isError
          ? "bg-err/50 text-err-text hover:bg-err/80"
          : active
            ? "bg-seg-sel font-medium text-l1"
            : literatureTodoCount > 0
              ? "bg-cta-pill/80 font-medium text-cta-pill-text hover:bg-cta-pill"
              : "text-l2 hover:bg-hover hover:text-l1"
      }`}
    >
      {isError ? (
        <AlertTriangle size={13} strokeWidth={1.7} aria-hidden="true" />
      ) : (
        <ListChecks size={13.5} strokeWidth={1.6} aria-hidden="true" />
      )}
      <span className={isError ? undefined : "ccode-fit-checklist"}>{label}</span>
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
