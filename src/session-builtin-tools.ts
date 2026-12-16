/**
 * 会话内置工具（Mesa 内置只读与待确认提案动作）前端契约与同源防混淆辅助（R48 · V48A / V48B）。
 */

import { invoke } from "@tauri-apps/api/core";
import { classifyBuiltinVsExternalToolOrigin } from "./chat-channel";
import type { McpServerDto } from "./types";

export interface SessionBuiltinPermissionsDto {
  allowActionProposals: boolean;
  allowMemoryProposals: boolean;
  allowScheduleDrafts: boolean;
  allowCollabProposals: boolean;
  includeGuide: boolean;
}

export interface BuiltinToolDescriptorDto {
  name: string;
  label: string;
  source: string;
  category: "readonly" | "proposal" | "assistant_controlled";
  permissionKey: string;
  enabled: boolean;
  disabledReason: string | null;
  requiresUserApproval: boolean;
  manualFallbackEntry: string;
  description: string;
  hasExternalSameNameCollision: boolean;
}

export interface ExternalToolCollisionNoticeDto {
  externalServerName: string;
  collidedName: string;
  sourceBadge: string;
  resolutionNote: string;
}

export interface SessionBuiltinToolsReportDto {
  purpose: "assistant" | "main_chat" | "readonly_discuss" | "plaintext_compatible";
  agentId: string;
  nativeToolsMounted: boolean;
  channelMode: string;
  permissions: SessionBuiltinPermissionsDto;
  activeToolNames: string[];
  descriptors: BuiltinToolDescriptorDto[];
  externalCollisions: ExternalToolCollisionNoticeDto[];
  promptInstructionSection: string;
  manualFallbackEntries: string[];
}

export interface InspectSessionBuiltinToolsInputDto {
  projectRoot?: string | null;
  agentId?: string | null;
  nativeChannel?: boolean;
  purpose?: string | null;
  permissions?: SessionBuiltinPermissionsDto | null;
  externalToolNames?: string[] | null;
}

export interface SubmitSessionProposalInputDto {
  projectRoot: string;
  entryChannel: "native_mcp" | "direct_agent" | "plaintext_compatible";
  callerOrigin?: "host_builtin" | "external_mcp" | string | null;
  provenance?:
    | "user_turn"
    | "literature_read"
    | "file_excerpt"
    | "external_tool_output"
    | string
    | null;
  purpose?: string | null;
  permissions?: SessionBuiltinPermissionsDto | null;
  rawActionOrTool?: string | null;
  targetRef?: string | null;
  stepNumber?: number | null;
  sourceRevision?: string | null;
  round?: number | null;
  title?: string | null;
  proposedChanges?: string | null;
  payload?: Record<string, unknown> | null;
  plaintextReply?: string | null;
}

export interface SubmitSessionProposalResultDto {
  status: "preview_ready" | "blocked";
  blockCode: string | null;
  message: string;
  manualFallbackEntry: string;
  autoExecuted: boolean;
  card: {
    cardId: string;
    kind: string;
    kindLabel: string;
    title: string;
    proposedChanges: string;
    scopeSummary: string;
    requiresConfirmation: boolean;
    validationStatus: string;
    executionState: string;
  } | null;
}

export interface BuiltinToolMenuDisplayState {
  nativeToolsMounted: boolean;
  enabledReadonly: BuiltinToolDescriptorDto[];
  enabledProposals: BuiltinToolDescriptorDto[];
  disabledItems: BuiltinToolDescriptorDto[];
  collisionNotices: ExternalToolCollisionNoticeDto[];
  primaryManualFallback: string;
}

export function summarizeBuiltinToolMenuState(
  report: SessionBuiltinToolsReportDto,
  externalMcps: readonly McpServerDto[],
): BuiltinToolMenuDisplayState {
  const knownBuiltin = new Set(report.descriptors.map((d) => d.name));
  const extraCollisions: ExternalToolCollisionNoticeDto[] = [...report.externalCollisions];

  for (const srv of externalMcps) {
    const cls = classifyBuiltinVsExternalToolOrigin(`${srv.name}:${srv.name}`, knownBuiltin);
    if (
      cls.origin === "external_mcp" &&
      (knownBuiltin.has(srv.name) ||
        srv.name.toLowerCase() === "mesa" ||
        srv.name.toLowerCase() === "mesa-assistant") &&
      !extraCollisions.some(
        (c) => c.externalServerName === srv.name && c.collidedName === srv.name,
      )
    ) {
      extraCollisions.push({
        externalServerName: srv.name,
        collidedName: srv.name,
        sourceBadge: `外部 MCP（${srv.name}）`,
        resolutionNote: "外部服务与内置名称重叠，已显式区分来源且不接管内置操作",
      });
    }
  }

  return {
    nativeToolsMounted: report.nativeToolsMounted,
    enabledReadonly: report.descriptors.filter(
      (d) => d.enabled && d.category === "readonly",
    ),
    enabledProposals: report.descriptors.filter(
      (d) => d.enabled && d.category !== "readonly",
    ),
    disabledItems: report.descriptors.filter((d) => !d.enabled),
    collisionNotices: extraCollisions,
    primaryManualFallback:
      report.manualFallbackEntries[0] ??
      "对话顶栏「清单」与右侧「任务书 / 审阅 / 文件」",
  };
}

export async function inspectSessionBuiltinTools(
  input: InspectSessionBuiltinToolsInputDto,
): Promise<SessionBuiltinToolsReportDto> {
  return invoke<SessionBuiltinToolsReportDto>("inspect_session_builtin_tools", {
    input,
  });
}

export async function submitSessionProposalPreview(
  input: SubmitSessionProposalInputDto,
): Promise<SubmitSessionProposalResultDto> {
  return invoke<SubmitSessionProposalResultDto>(
    "submit_session_proposal_preview",
    { input },
  );
}
