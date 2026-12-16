// 解绑连接与移除网关前的消费者清点、迁移选项与依赖扫描失败保护（profiles.md §9 & R15 · V15A / V15B，关闭 M11）。
// - 依赖扫描失败绝不当作 0 引用：一旦任一扫描源失败，显式呈现「未知（无法核实影响范围）」并保留原连接；
// - 移除网关前统一枚举 Agent 绑定、内置 AI 直连（gw:*）、出图默认网关、项目默认/岗位绑定、目标任务与定时计划。

import { invoke } from "@tauri-apps/api/core";

export interface UnbindRefs {
  projects: number;
  goals: number;
}

export function scheduleWarnText(affected: { name: string }[]): string {
  if (affected.length === 0) return "";
  const names = affected
    .slice(0, 3)
    .map((s) => `「${s.name}」`)
    .join("、");
  return (
    `\n\n注意：有 ${affected.length} 条定时任务正在用这个配置` +
    `（${names}${affected.length > 3 ? " 等" : ""}）。` +
    `解绑后它们不会自动改用别的配置，会在下次运行时停下并提示重选连接。`
  );
}

export function usageWarnText(refs: UnbindRefs | null): string {
  if (!refs) {
    return "\n\n依赖扫描结果：未知（无法核实项目与目标引用范围，建议修复后再解绑）。";
  }
  if (refs.projects + refs.goals === 0) return "";
  return (
    `\n\n另有 ${refs.projects} 个项目的默认/专属绑定引用它（删除后自动清理），` +
    `${refs.goals} 条目标钉着它（删除后跟随项目默认）。`
  );
}

export interface GatewayConsumerItemDto {
  category:
    | "agent_binding"
    | "builtin_ai"
    | "image_gen"
    | "project_binding"
    | "task_goal"
    | "schedule"
    | string;
  label: string;
  refId: string;
  migratable: boolean;
}

export interface GatewayMigrationCandidateDto {
  gatewayId: string;
  name: string;
}

export interface GatewayConsumerReportDto {
  gatewayId: string;
  gatewayName: string;
  scanStatus: "complete" | "unknown" | string;
  failedScopes: string[];
  canDelete: boolean;
  consumers: GatewayConsumerItemDto[];
  boundProfileIds: string[];
  migrationCandidates: GatewayMigrationCandidateDto[];
}

export function gatewayConsumerCategoryLabel(category: string): string {
  switch (category) {
    case "agent_binding":
      return "Agent 连接";
    case "builtin_ai":
      return "内置 AI 功能";
    case "image_gen":
      return "出图默认网关";
    case "project_binding":
      return "项目与岗位绑定";
    case "task_goal":
      return "目标任务";
    case "schedule":
      return "定时计划";
    default:
      return "其他引用";
  }
}

export function buildUnknownGatewayConsumerReport(
  gatewayId: string,
  gatewayName: string,
  errorReason: string,
): GatewayConsumerReportDto {
  return {
    gatewayId,
    gatewayName,
    scanStatus: "unknown",
    failedScopes: [errorReason.trim() || "无法读取消费者依赖源"],
    canDelete: false,
    consumers: [],
    boundProfileIds: [],
    migrationCandidates: [],
  };
}

export async function inspectGatewayConsumers(
  gatewayId: string,
  gatewayNameFallback = "",
): Promise<GatewayConsumerReportDto> {
  try {
    return await invoke<GatewayConsumerReportDto>("inspect_gateway_consumers", {
      gatewayId,
    });
  } catch (err) {
    return buildUnknownGatewayConsumerReport(
      gatewayId,
      gatewayNameFallback || gatewayId,
      String(err),
    );
  }
}

export async function removeGatewayWithOptions(input: {
  gatewayId: string;
  migrateToGatewayId?: string | null;
  unbindProfiles: boolean;
}): Promise<void> {
  await invoke("remove_gateway_with_options", {
    gatewayId: input.gatewayId,
    migrateToGatewayId: input.migrateToGatewayId ?? null,
    unbindProfiles: input.unbindProfiles,
  });
}
