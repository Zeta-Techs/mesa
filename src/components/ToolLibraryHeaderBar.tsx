import { useEffect, useState } from "react";
import { ArrowLeft, Layers, PlugZap, Sparkles } from "lucide-react";
import {
  getToolFixReturnContext,
  getToolLibrarySharedFilter,
  resetToolLibrarySharedFilter,
  returnToChatFromToolLibrary,
  setToolFixReturnContext,
  subscribeToolFixReturnContext,
  subscribeToolLibraryFilter,
  updateToolLibrarySharedFilter,
  type ToolFixReturnContext,
  type ToolLibrarySharedFilter,
} from "../tool-library";
import { AGENTS, type ProjectDto } from "../types";

export default function ToolLibraryHeaderBar({
  activeTab,
  projects,
  onSwitchTab,
  onFilterChanged,
}: {
  activeTab: "skills" | "mcp";
  projects: readonly ProjectDto[];
  onSwitchTab: (tab: "skills" | "mcp") => void;
  onFilterChanged?: (filter: ToolLibrarySharedFilter) => void;
}) {
  const [filter, setFilter] = useState<ToolLibrarySharedFilter>(() =>
    getToolLibrarySharedFilter(),
  );
  const [returnCtx, setReturnCtx] = useState<ToolFixReturnContext | null>(() =>
    getToolFixReturnContext(),
  );

  useEffect(() => {
    const unsub1 = subscribeToolLibraryFilter((next) => {
      setFilter(next);
      onFilterChanged?.(next);
    });
    const unsub2 = subscribeToolFixReturnContext(setReturnCtx);
    return () => {
      unsub1();
      unsub2();
    };
  }, [onFilterChanged]);

  return (
    <div data-tool-library-bar="1" className="mb-3 space-y-2">
      {returnCtx && (
        <div
          data-tool-fix-return-banner="1"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-cta-bd bg-cta/10 px-3 py-2 text-xs"
        >
          <span className="text-l1">
            正在从对话检查或修复工具
            {returnCtx.toolName ? `「${returnCtx.toolName}」` : ""}
            （原输入框文字、光标位置与 {returnCtx.attachmentPaths.length} 个附件已完整保留）
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setToolFixReturnContext(null);
              }}
              className="rounded-md px-2 py-1 text-xs text-l3 hover:bg-hover hover:text-l1"
            >
              留在工具库
            </button>
            <button
              type="button"
              onClick={() => {
                returnToChatFromToolLibrary();
              }}
              className="inline-flex items-center gap-1 rounded-md bg-cta px-2.5 py-1 text-xs font-medium text-cta-text hover:brightness-105"
            >
              <ArrowLeft size={12} aria-hidden="true" />
              <span>返回刚才的对话</span>
            </button>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-hairline bg-inset/45 px-3 py-2 text-xs">
        <div className="flex items-center gap-1.5">
          <Layers size={13} className="text-l3" aria-hidden="true" />
          <span className="mr-1 font-medium text-l2">工具库</span>
          <button
            type="button"
            aria-pressed={activeTab === "skills"}
            onClick={() => onSwitchTab("skills")}
            className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs transition-colors ${
              activeTab === "skills"
                ? "bg-raised font-medium text-l1 shadow-xs"
                : "text-l3 hover:bg-hover hover:text-l1"
            }`}
          >
            <Sparkles size={12} aria-hidden="true" />
            <span>技能</span>
          </button>
          <button
            type="button"
            aria-pressed={activeTab === "mcp"}
            onClick={() => onSwitchTab("mcp")}
            className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs transition-colors ${
              activeTab === "mcp"
                ? "bg-raised font-medium text-l1 shadow-xs"
                : "text-l3 hover:bg-hover hover:text-l1"
            }`}
          >
            <PlugZap size={12} aria-hidden="true" />
            <span>MCP 服务</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="工具库目标 Agent 筛选"
            value={filter.targetAgent}
            onChange={(e) =>
              updateToolLibrarySharedFilter({ targetAgent: e.target.value })
            }
            className="rounded-md border border-field bg-canvas px-2 py-1 text-micro text-l2"
          >
            <option value="all">全部目标 Agent</option>
            {AGENTS.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label}
              </option>
            ))}
          </select>

          <select
            aria-label="工具库来源筛选"
            value={filter.sourceFilter}
            onChange={(e) =>
              updateToolLibrarySharedFilter({
                sourceFilter: e.target.value as ToolLibrarySharedFilter["sourceFilter"],
              })
            }
            className="rounded-md border border-field bg-canvas px-2 py-1 text-micro text-l2"
          >
            <option value="all">全部来源</option>
            <option value="builtin">内置</option>
            <option value="self_created">Mesa 自建</option>
            <option value="imported">外部导入</option>
            <option value="adopted">发现收编</option>
          </select>

          {activeTab === "skills" && projects.length > 0 && (
            <select
              aria-label="工具库当前项目筛选"
              value={filter.projectPath}
              onChange={(e) =>
                updateToolLibrarySharedFilter({ projectPath: e.target.value })
              }
              className="max-w-44 truncate rounded-md border border-field bg-canvas px-2 py-1 text-micro text-l2"
            >
              <option value="all">全部项目</option>
              {projects.map((p) => (
                <option key={p.path} value={p.path}>
                  {p.name}
                </option>
              ))}
            </select>
          )}

          {(filter.query.trim() !== "" ||
            filter.targetAgent !== "all" ||
            filter.sourceFilter !== "all" ||
            filter.projectPath !== "all" ||
            filter.attentionOnly) && (
            <button
              type="button"
              onClick={() => {
                resetToolLibrarySharedFilter();
              }}
              className="rounded-md px-2 py-1 text-micro text-l3 hover:bg-hover hover:text-l1"
            >
              重置筛选
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
