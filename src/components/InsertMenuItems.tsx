import { useEffect, useState } from "react";
import type { McpServerDto, SkillDto } from "../types";
import { shortenCommand } from "../mcp-display";
import {
  buildLoadedToolSnapshot,
  classifySessionTools,
  fetchSessionToolRawCatalog,
  openToolLibraryFromChat,
  type LoadedSessionToolSnapshot,
  type SessionToolsClassification,
} from "../tool-library";
import {
  inspectSessionBuiltinTools,
  submitSessionProposalPreview,
  summarizeBuiltinToolMenuState,
  type BuiltinToolMenuDisplayState,
} from "../session-builtin-tools";

const sessionLoadedToolMap = new Map<string, LoadedSessionToolSnapshot>();

export interface InsertMenuLiveContext {
  agentId?: string | null;
  cwd?: string | null;
  running?: boolean;
  isReadOnly?: boolean;
  draftKey?: string | null;
  getSnapshot?: () => {
    text: string;
    selectionStart: number;
    selectionEnd: number;
    attachmentPaths: string[];
  };
}

/**
 * 「插入技能 / MCP」菜单的条目（R18 · V18A / V18B）：
 * - 首先列出当前会话确实可用的技能与 MCP（显示配置层级、重载时机与检测新鲜度）；
 * - 其次区分展示「待重载后生效（提供确认已重新加载按钮）」与「缺项 / 仅项目推荐 / 已关闭」及修复直达；
 * - 对目标 CLI 不支持会话级强制屏蔽的全局 MCP 诚实展示提示，绝不误示可用或已隔离；
 * - 即使没有任何可用工具，底部也始终保留「打开工具库管理 →」入口。
 */
export default function InsertMenuItems({
  skills,
  mcps,
  classification: externalClassification,
  liveContext,
  onSkill,
  onMcp,
  onManageMcp,
  onManageSkills,
  onFixTool,
  onConfirmReloaded,
}: {
  skills: readonly SkillDto[];
  mcps: readonly McpServerDto[];
  classification?: SessionToolsClassification | null;
  liveContext?: InsertMenuLiveContext | null;
  onSkill: (name: string) => void;
  onMcp: (name: string) => void;
  onManageMcp?: () => void;
  onManageSkills?: () => void;
  onFixTool?: (kind: "skill" | "mcp", name: string) => void;
  onConfirmReloaded?: () => void;
}) {
  const [liveClass, setLiveClass] = useState<SessionToolsClassification | null>(null);
  const [builtinMenu, setBuiltinMenu] = useState<BuiltinToolMenuDisplayState | null>(null);
  const [builtinPreviewMsg, setBuiltinPreviewMsg] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const sessionKey =
    liveContext?.draftKey || (liveContext?.agentId ? `agent:${liveContext.agentId}` : null);

  useEffect(() => {
    if (externalClassification || !liveContext?.agentId) return;
    let stale = false;
    const agentId = liveContext.agentId;
    const running = Boolean(liveContext.running);
    void fetchSessionToolRawCatalog(liveContext.cwd).then((raw) => {
      if (stale) return;
      const existingSnap = sessionKey ? sessionLoadedToolMap.get(sessionKey) ?? null : null;
      const firstPass = classifySessionTools({
        agentId,
        sessionRunning: running,
        isReadOnlySession: Boolean(liveContext.isReadOnly),
        skills: raw.skills,
        mcps: raw.mcps,
        loadedAtSessionStart: running ? existingSnap : null,
        mcpDistStatus: raw.mcpDistStatus,
        mcpCmdPathStatus: raw.mcpCmdPathStatus,
        projectRecommendedSkills: raw.projectRecommendedSkills,
      });
      if (sessionKey && (!existingSnap || !running)) {
        sessionLoadedToolMap.set(sessionKey, buildLoadedToolSnapshot(firstPass));
      }
      setLiveClass(firstPass);
      void inspectSessionBuiltinTools({
        projectRoot: liveContext.cwd,
        agentId,
        nativeChannel: false,
        purpose: liveContext.isReadOnly ? "readonly_discuss" : "main_chat",
      })
        .then((rep) => {
          if (!stale) setBuiltinMenu(summarizeBuiltinToolMenuState(rep, raw.mcps));
        })
        .catch(() => {});
    });
    return () => {
      stale = true;
    };
  }, [
    externalClassification,
    liveContext?.agentId,
    liveContext?.cwd,
    liveContext?.running,
    liveContext?.isReadOnly,
    sessionKey,
    reloadTick,
  ]);

  const classification = externalClassification ?? liveClass;

  function jumpWithReturn(targetPage: "skills" | "mcp", toolKind: "skill" | "mcp", toolName?: string) {
    const snap = liveContext?.getSnapshot?.();
    openToolLibraryFromChat(targetPage, {
      draftKey: liveContext?.draftKey ?? null,
      textSnapshot: snap?.text ?? "",
      selectionStart: snap?.selectionStart ?? 0,
      selectionEnd: snap?.selectionEnd ?? 0,
      attachmentPaths: snap?.attachmentPaths ?? [],
      toolKind,
      toolName: toolName ?? null,
      createdAt: Date.now(),
    });
  }

  const effectiveOnFixTool =
    onFixTool ??
    (liveContext
      ? (kind: "skill" | "mcp", name: string) =>
          jumpWithReturn(kind === "skill" ? "skills" : "mcp", kind, name)
      : undefined);

  const effectiveOnManageSkills =
    onManageSkills ??
    (liveContext ? () => jumpWithReturn("skills", "skill") : undefined);

  const effectiveOnManageMcp =
    onManageMcp ??
    (liveContext ? () => jumpWithReturn("mcp", "mcp") : undefined);

  const effectiveOnConfirmReloaded =
    onConfirmReloaded ??
    (classification && sessionKey
      ? () => {
          sessionLoadedToolMap.set(
            sessionKey,
            buildLoadedToolSnapshot(classification, true),
          );
          setReloadTick((t) => t + 1);
        }
      : undefined);
  const callableSkills = classification
    ? classification.callableSkills
    : skills.map((skill) => ({
        skill,
        configLayerLabel: "Agent 技能目录",
        reloadTimingLabel: "当前可用",
        copyStaleWarning: null,
      }));
  const callableMcps = classification
    ? classification.callableMcps
    : mcps
        .filter((m) => m.enabled !== false)
        .map((mcp) => ({
          mcp,
          configLayerLabel: "用户级 CLI 配置",
          reloadTimingLabel: "当前可用",
          healthFreshness: "verified" as const,
          healthBadge: null,
        }));
  const pendingReload = classification?.pendingReloadItems ?? [];
  const unavailable = classification?.unavailableItems ?? [];
  const isolationNotices = classification?.unisolatableGlobalNotices ?? [];

  const hasAnyCallable = callableSkills.length > 0 || callableMcps.length > 0;

  return (
    <>
      {!hasAnyCallable && pendingReload.length === 0 && unavailable.length === 0 && (
        <li className="px-2 py-2.5 text-xs text-l4">
          当前会话没有可调用的技能或 MCP 服务
        </li>
      )}

      {callableSkills.length > 0 && (
        <li className="px-2 pb-0.5 pt-1.5 text-micro text-l4">
          当前可用技能（插入仅生成要求草稿，不代表已自动执行）
        </li>
      )}
      {callableSkills.map(({ skill, configLayerLabel, copyStaleWarning }) => (
        <li key={skill.id} data-callable-skill={skill.name}>
          <button
            type="button"
            onClick={() => onSkill(skill.name)}
            className="flex w-full flex-col gap-0.5 rounded-sm px-2 py-1.5 text-left hover:bg-hover"
          >
            <div className="flex items-center justify-between gap-1.5">
              <span className="text-xs text-l1">{skill.name}</span>
              <span className="shrink-0 text-micro text-l4">
                {copyStaleWarning ?? configLayerLabel}
              </span>
            </div>
            {skill.description && (
              <span className="truncate text-micro text-l4">{skill.description}</span>
            )}
          </button>
        </li>
      ))}

      {callableMcps.length > 0 && (
        <li
          className={`px-2 pb-0.5 pt-1.5 text-micro text-l4 ${
            callableSkills.length > 0 ? "mt-1 border-t border-hairline" : ""
          }`}
        >
          当前可用 MCP 服务
        </li>
      )}
      {callableMcps.map(({ mcp, configLayerLabel, healthBadge }) => (
        <li key={mcp.id} data-callable-mcp={mcp.name}>
          <button
            type="button"
            onClick={() => onMcp(mcp.name)}
            className="flex w-full flex-col gap-0.5 rounded-sm px-2 py-1.5 text-left hover:bg-hover"
          >
            <div className="flex items-center justify-between gap-1.5">
              <span className="text-xs text-l1">{mcp.name}</span>
              <span className="flex shrink-0 items-center gap-1 text-micro">
                {healthBadge && (
                  <span className="rounded bg-warn/20 px-1 py-px text-warn-text">
                    {healthBadge}
                  </span>
                )}
                <span className="text-l4">{configLayerLabel}</span>
              </span>
            </div>
            <span className="truncate font-mono text-micro text-l4">
              {mcp.kind === "stdio" ? shortenCommand(mcp.command, mcp.args) : mcp.url}
            </span>
          </button>
        </li>
      ))}

      {pendingReload.length > 0 && (
        <li
          data-pending-reload-tools="1"
          className="mt-1 space-y-1 border-t border-hairline px-2 py-1.5 text-micro"
        >
          <div className="flex items-center justify-between gap-1.5">
            <span className="font-medium text-warn-text">
              待重新加载会话后生效（{pendingReload.length}）
            </span>
            {effectiveOnConfirmReloaded && (
              <button
                type="button"
                onClick={effectiveOnConfirmReloaded}
                className="rounded border border-field bg-canvas px-1.5 py-0.5 text-micro text-l1 hover:bg-hover"
              >
                确认重新加载
              </button>
            )}
          </div>
          {pendingReload.map((item) => (
            <p key={`${item.kind}:${item.id}`} className="text-l3">
              <span className="font-medium text-l2">{item.name}</span>
              <span>（{item.configLayerLabel}）：{item.reason}</span>
            </p>
          ))}
        </li>
      )}

      {unavailable.length > 0 && (
        <li
          data-unavailable-tools="1"
          className="mt-1 space-y-1 border-t border-hairline px-2 py-1.5 text-micro"
        >
          <span className="block font-medium text-l4">
            当前未启用或缺项（未列入可调用项）
          </span>
          {unavailable.slice(0, 6).map((item) => (
            <div
              key={`${item.kind}:${item.id}`}
              className="flex items-center justify-between gap-1.5 text-l3"
            >
              <span className="min-w-0 truncate">
                <strong className="font-medium text-l2">{item.name}</strong>
                <span className="text-l4"> · {item.reasonLabel}</span>
              </span>
              {item.canJumpToFix && effectiveOnFixTool && (
                <button
                  type="button"
                  onClick={() => effectiveOnFixTool(item.kind, item.name)}
                  className="shrink-0 rounded border border-field bg-canvas px-1.5 py-0.5 text-micro text-l2 hover:bg-hover hover:text-l1"
                >
                  去修复
                </button>
              )}
            </div>
          ))}
        </li>
      )}

      {isolationNotices.length > 0 && (
        <li
          data-isolation-notices="1"
          className="mt-1 space-y-0.5 border-t border-hairline px-2 py-1.5 text-micro text-warn-text"
        >
          {isolationNotices.map((n) => (
            <p key={n.mcpId}>{n.notice}</p>
          ))}
        </li>
      )}

      {builtinMenu && (
        <li
          data-builtin-session-tools="1"
          className="mt-1 space-y-1 border-t border-hairline px-2 py-1.5 text-micro"
        >
          <div className="flex items-center justify-between gap-1.5">
            <span className="font-medium text-l3">
              Mesa 内置动作（独立于外部 MCP，提案无自动批准权）
            </span>
            <span className="rounded bg-inset px-1 py-px text-l4">
              {builtinMenu.nativeToolsMounted ? "来源：Mesa 内置" : "兼容预览 / 人工入口"}
            </span>
          </div>
          {builtinMenu.nativeToolsMounted ? (
            <div className="flex flex-wrap gap-1">
              {[...builtinMenu.enabledReadonly.slice(0, 3), ...builtinMenu.enabledProposals.slice(0, 3)].map(
                (tool) => (
                  <button
                    key={tool.name}
                    type="button"
                    onClick={() => {
                      if (tool.requiresUserApproval && liveContext?.cwd) {
                        void submitSessionProposalPreview({
                          projectRoot: liveContext.cwd,
                          entryChannel: "native_mcp",
                          callerOrigin: "host_builtin",
                          provenance: "user_turn",
                          rawActionOrTool: tool.name,
                          title: tool.label,
                          proposedChanges: `准备发起「${tool.label}」待确认提案预览`,
                        }).then((res) => setBuiltinPreviewMsg(res.message)).catch(() => {});
                      } else {
                        onSkill(tool.label);
                      }
                    }}
                    className="rounded border border-hairline bg-canvas px-1.5 py-0.5 text-l2 hover:bg-hover"
                    title={`${tool.description}（${
                      tool.requiresUserApproval ? "仅生成待确认提案卡" : "纯只读查询"
                    }）`}
                  >
                    {tool.label}
                  </button>
                ),
              )}
            </div>
          ) : (
            <p className="text-l4">
              当前通道未直接挂载原生临时工具；可由纯文本草案转入同一提案预览，或直接使用
              {builtinMenu.primaryManualFallback}。
            </p>
          )}
          {builtinMenu.collisionNotices.map((c) => (
            <p key={`${c.externalServerName}:${c.collidedName}`} className="text-warn-text">
              {c.sourceBadge}：{c.resolutionNote}
            </p>
          ))}
          {builtinPreviewMsg && <p className="text-ok-text">{builtinPreviewMsg}</p>}
        </li>
      )}

      {(effectiveOnManageMcp || effectiveOnManageSkills) && (
        <li className="mt-1 flex flex-wrap items-center gap-1 border-t border-hairline px-1 pt-1">
          {effectiveOnManageSkills && (
            <button
              type="button"
              onClick={effectiveOnManageSkills}
              className="flex-1 rounded-sm px-2 py-1.5 text-left text-micro text-l4 hover:bg-hover hover:text-l2"
            >
              打开工具库（技能）→
            </button>
          )}
          {effectiveOnManageMcp && (
            <button
              type="button"
              onClick={effectiveOnManageMcp}
              className="flex-1 rounded-sm px-2 py-1.5 text-left text-micro text-l4 hover:bg-hover hover:text-l2"
            >
              管理 MCP 分发 →（变更对重载或新会话生效）
            </button>
          )}
        </li>
      )}
    </>
  );
}
