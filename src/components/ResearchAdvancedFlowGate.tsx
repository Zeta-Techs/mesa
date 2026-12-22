/**
 * 科研项目日常步进器退场引导与「高级流程编辑」按需展开门控（T19b / R5，验收 A42、A43）：
 * - 日常研究对话、任务书讨论、文献清单确认、资料导入、独立会审、审阅采纳与项目概览均在主对话工作空间就地完成；
 * - 项目管理页默认展示清晰的主对话工作空间直达卡，将步骤增删重排、流程模板更换、交付合同配置与历史副本恢复收纳在「高级流程编辑」折叠区；
 * - 从主对话「更多（⋯）→ 高级流程与项目设置」或「项目设置」进入时自动展开高级流程编辑器。
 */

import { useEffect, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, FolderTree, LayoutList, ListChecks, MessageSquare, Settings2 } from "lucide-react";
import { consumeAdvancedFlowOpen, requestAdvancedFlowOpen, subscribeAdvancedFlowOpen } from "../advanced-flow-gate";
import { IS_WINDOWS } from "../hotkeys";
import { navigateToProjectDestination } from "../project-route";
import { useAppStore } from "../store";
import { primaryActionClass, secondaryActionClass } from "./PageFrame";

/** 从主对话顶栏「更多（⋯）」直接打开悬浮项目设置大窗并切到高级流程分区（普通项目自动回落基本信息）。 */
export function openAdvancedProjectFlowSettings(projectRoot: string): void {
  requestAdvancedFlowOpen(projectRoot, IS_WINDOWS);
  useAppStore.getState().setProjectSettingsReq({
    path: projectRoot,
    tab: "flow",
    nonce: Date.now(),
  });
}

export default function ResearchAdvancedFlowGate({
  projectPath,
  projectName,
  forceOpen = false,
  children,
}: {
  projectPath: string;
  projectName: string;
  forceOpen?: boolean;
  children: ReactNode;
}) {
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(() =>
    Boolean(forceOpen || consumeAdvancedFlowOpen(projectPath, IS_WINDOWS)),
  );

  useEffect(() => {
    if (forceOpen || consumeAdvancedFlowOpen(projectPath, IS_WINDOWS)) {
      setAdvancedOpen(true);
    }
    return subscribeAdvancedFlowOpen(() => {
      if (consumeAdvancedFlowOpen(projectPath, IS_WINDOWS)) {
        setAdvancedOpen(true);
      }
    });
  }, [projectPath, forceOpen]);

  return (
    <div data-testid="research-advanced-flow-gate" className="space-y-4">
      <section
        aria-label="主对话研究工作空间入口"
        className="rounded-lg border border-hairline bg-strip p-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <h3 className="text-sm font-medium text-l1">
              「{projectName}」的日常研究工作已集中到主对话工作空间
            </h3>
            <p className="text-xs leading-relaxed text-l3">
              讨论与编辑任务书、导入 Zotero 或本地资料、核对待确认文献与待获取全文、发起独立会审、审阅采纳成果以及查看带时区定时巡检，均可在主对话与右侧工作栏原地完成，无需切换项目页。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="gate-open-main-chat"
              onClick={() =>
                void navigateToProjectDestination({ projectRoot: projectPath, focus: "main" })
              }
              className={primaryActionClass}
            >
              <MessageSquare size={13} aria-hidden="true" />
              进入主对话
            </button>
            <button
              type="button"
              data-testid="gate-open-overview"
              onClick={() =>
                void navigateToProjectDestination({ projectRoot: projectPath, focus: "overview" })
              }
              className={secondaryActionClass}
            >
              <LayoutList size={13} aria-hidden="true" />
              项目概览
            </button>
            <button
              type="button"
              data-testid="gate-open-checklist"
              onClick={() =>
                void navigateToProjectDestination({ projectRoot: projectPath, focus: "checklist" })
              }
              className={secondaryActionClass}
            >
              <ListChecks size={13} aria-hidden="true" />
              清单与任务书
            </button>
            <button
              type="button"
              data-testid="gate-open-files"
              onClick={() =>
                void navigateToProjectDestination({ projectRoot: projectPath, focus: "files" })
              }
              className={secondaryActionClass}
            >
              <FolderTree size={13} aria-hidden="true" />
              右侧文件栏
            </button>
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-hairline pt-2.5">
          <span className="text-micro text-l3">
            高级流程编辑：增删或重排研究步骤、更换流程模板、调整交付合同与核验脚本、恢复归档工作副本
          </span>
          <button
            type="button"
            data-testid="toggle-advanced-pipeline-editor"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((v) => !v)}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-field bg-canvas px-2.5 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
          >
            <Settings2 size={12.5} aria-hidden="true" />
            {advancedOpen ? "收起高级流程编辑" : "展开高级流程编辑"}
            {advancedOpen ? (
              <ChevronDown size={13} aria-hidden="true" />
            ) : (
              <ChevronRight size={13} aria-hidden="true" />
            )}
          </button>
        </div>
      </section>

      {advancedOpen && (
        <div data-testid="advanced-pipeline-editor-body">{children}</div>
      )}
    </div>
  );
}
