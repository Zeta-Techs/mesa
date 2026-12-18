/**
 * 研究记录面板纯逻辑（2026-11-02，docs/design-research-moat.md §3.2）：.ccode/record.jsonl 一条运行一行，
 * 导出三件（AI 使用声明草稿 / 复现包 / 研究过程报告）走 research_export。
 */
import { AGENTS } from "./types.ts";

export interface RunRecordDto {
  runId: string;
  taskKind: string;
  purpose: string;
  agent: string;
  profileId?: string | null;
  models: string[];
  createdAt: string;
  closedAt?: string | null;
  status: string;
  exitCode?: number | null;
  checks?: { passed: number; blocked: number; needsHuman: number } | null;
  /** 「问了什么」：任务书指纹与项目内存档（2026-11-02 起记） */
  task?: { source: string; sha256: string; archived: string } | null;
  sessionId?: string | null;
}

export interface CorruptRecordLineDto {
  lineNumber: number;
  reason: string;
}

export interface ResearchRecordReadDto {
  runs: RunRecordDto[];
  totalRuns: number;
  hasMore: boolean;
  isComplete: boolean;
  corruptLines: CorruptRecordLineDto[];
  ioError: string | null;
}

export function normalizeResearchRecordDto(
  raw: Partial<ResearchRecordReadDto> | null | undefined,
): ResearchRecordReadDto {
  const runs = Array.isArray(raw?.runs) ? raw.runs : [];
  const totalRuns =
    typeof raw?.totalRuns === "number" && Number.isFinite(raw.totalRuns)
      ? Math.max(runs.length, raw.totalRuns)
      : runs.length;
  const corruptLines = Array.isArray(raw?.corruptLines) ? raw.corruptLines : [];
  const ioError =
    typeof raw?.ioError === "string" && raw.ioError.trim().length > 0
      ? raw.ioError.trim()
      : null;
  const isComplete =
    typeof raw?.isComplete === "boolean"
      ? raw.isComplete
      : ioError === null && corruptLines.length === 0;
  const hasMore =
    typeof raw?.hasMore === "boolean" ? raw.hasMore : runs.length < totalRuns;
  return {
    runs,
    totalRuns,
    hasMore,
    isComplete,
    corruptLines,
    ioError,
  };
}

export function mergePaginatedRuns(
  existing: RunRecordDto[],
  incoming: RunRecordDto[],
): RunRecordDto[] {
  if (incoming.length === 0) return existing;
  const seen = new Set(existing.map((r) => r.runId));
  const out = existing.slice();
  for (const r of incoming) {
    if (!seen.has(r.runId)) {
      seen.add(r.runId);
      out.push(r);
    }
  }
  return out;
}

export function formatRecordIntegrityWarning(
  dto: Pick<ResearchRecordReadDto, "isComplete" | "corruptLines" | "ioError">,
): string | null {
  if (dto.isComplete) return null;
  const parts: string[] = [];
  if (dto.ioError) {
    parts.push(dto.ioError);
  }
  if (dto.corruptLines.length > 0) {
    const preview = dto.corruptLines
      .slice(0, 5)
      .map((c) => `第 ${c.lineNumber} 行（${c.reason}）`)
      .join("、");
    const extra =
      dto.corruptLines.length > 5 ? ` 等共 ${dto.corruptLines.length} 处` : "";
    parts.push(`.ccode/record.jsonl 检测到异常记录：${preview}${extra}`);
  }
  const detail = parts.join("；") || ".ccode/record.jsonl 读取不完整";
  return `研究记录不完整：${detail}。修复前将暂停导出且保留既有 .ccode/ai-usage.md，避免生成缺漏声明。`;
}

export type ResearchExportKind = "ai_statement" | "repro_pack" | "process_report";

export const RESEARCH_EXPORTS: { kind: ResearchExportKind; label: string; hint: string }[] = [
  {
    kind: "ai_statement",
    label: "AI 使用声明草稿",
    hint: "按运行记录与图表证据包汇总用过的 AI 工具、模型、逐图合规明细、方法段与代码/源数据可用性草稿；措辞与 Mesa 之外用过的工具由你核对补充",
  },
  {
    kind: "repro_pack",
    label: "复现包",
    hint: "代码、环境文件、登记文件、课题组风格卡、期刊源数据表、引文库、研究记录与核验存档打成 zip；原始大数据集不带本体，只记哈希",
  },
  {
    kind: "process_report",
    label: "研究过程报告",
    hint: "给导师、学位办或伦理审查看的网页：AI 运行时间线、人的决定、图表溯源明细、核验摘要与人机分工；不含对话原文",
  },
];

const STATUS: Record<string, string> = { completed: "完成", failed: "失败", stopped: "停止" };

export function runRecordLine(record: RunRecordDto): { title: string; meta: string; flag: string } {
  const agent = AGENTS.find((a) => a.id === record.agent)?.label ?? record.agent;
  const models = record.models.length ? record.models.join("、") : "模型未记录";
  const status = STATUS[record.status] ?? record.status;
  const c = record.checks;
  const flag = c ? [c.blocked ? `拦下 ${c.blocked}` : "", c.needsHuman ? `待判断 ${c.needsHuman}` : ""].filter(Boolean).join(" · ") : "";
  return { title: record.purpose, meta: `${agent} · ${models} · ${status}`, flag };
}
