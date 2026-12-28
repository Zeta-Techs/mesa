/**
 * 任务书草稿（`.ccode/drafts/<工作区名>.md`）只读预览、按需播种、右栏焦点步骤与阅读摘要纯逻辑（T08a）：
 * - `previewTaskDraft`：与 `TaskCardsSection` 原 `loadTaskMdForStep` 完全等价，只读不落盘（写盘命令调用恒为 0）；
 * - `seedTaskDraftIfEmpty`：与 `TaskCardsSection` 原 `seedDraftForChat` 完全等价，仅在空稿或桩稿时写入模板拼装 + `ensureDiscussSections`，已有正文绝不覆盖，并返回是否实际写入；
 * - 支持注入 `invoke`，便于脱离 WebView 直接做命令级单测。
 */
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { IS_WINDOWS } from "./hotkeys.ts";
import { samePath } from "./path-utils.ts";
import { openPeerCount } from "./peek.ts";
import { appendUpstreamAcceptance, type UpstreamAcceptance } from "./research-acceptance.ts";
import { resolveSearchStepWorkspace } from "./research-checklist.ts";
import { deriveStepAdoptionDisplay } from "./research-signoff.ts";
import {
  isTaskMdStub,
  orderedAnswers,
  parseDecisions,
  resolveTaskMdSource,
} from "./step-decisions.ts";
import { coveredByStart } from "./start-points.ts";
import { renderTaskMd, type UpstreamStepDecisions } from "./task-md.ts";
import { ensureDiscussSections, upsertPendingSettingsSection } from "./task-md-sections.ts";
import { lineDiff } from "./tool-activity.ts";
import type {
  ArtifactEntryDto,
  KnowledgeForAiDto,
  ProjectConfigDto,
  ProjectStepDto,
  RunDto,
  SkillDto,
  TaskDraftDto,
  WorkspaceDto,
} from "./types.ts";

export type TaskDraftInvoke = <T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<T>;

export interface TaskDraftOpsOptions {
  invoke?: TaskDraftInvoke;
  isWindows?: boolean;
  /** 可选回传后端解析出的草稿相对路径（避免调用方为拿 `relPath` 再多发一次 `read_task_draft`） */
  onResolvedRelPath?: (relPath: string) => void;
  /** 可选补充上游验收条目（如 T13 刚保存步骤的正式版本记录，当 `research_upstream_acceptances` 未覆盖同名步骤时合并带入 `appendUpstreamAcceptance`） */
  extraUpstream?: readonly UpstreamAcceptance[];
  /** 可选在模板拼装后附加固定说明段（如 T13 S11 讨论下一步任务书时附带正式版本、计数与仅摘要可用边界） */
  postAssemble?: (markdown: string) => string;
}

export interface PreviewTaskDraftResult {
  relPath: string;
  text: string;
  revision: string | null;
  /** true = 磁盘上已有非空且非桩稿的正文；false = 当前返回的是模板只读拼装稿 */
  hasBody: boolean;
}

export interface TaskDraftHistoryEntryDto {
  id: string;
  seq: number;
  createdAt: string;
  /** `seed` | `manual` | `override` | `adopt` | `withdraw` | `undo` | `external` | `review` */
  source: string;
  revision: string | null;
  proposalId?: string | null;
  proposalReason?: string | null;
  restoredFromSeq?: number | null;
  reviewId?: string | null;
  suggestionIds?: string[];
}

export interface TaskDraftHistoryDto {
  entries: TaskDraftHistoryEntryDto[];
  canUndo: boolean;
  currentRevision: string | null;
  previousText: string | null;
}

export interface TaskProposalDto {
  id: string;
  section: string;
  op: "add" | "replace" | "remove";
  before?: string | null;
  after?: string | null;
  reason: string;
  createdAt: string;
  status: "pending" | "adopted" | "ignored" | "withdrawn";
  updatedAt?: string | null;
}

export interface ResolveTaskProposalResultDto {
  draft: TaskDraftDto;
  proposals: TaskProposalDto[];
  history: TaskDraftHistoryDto;
}

export interface UndoTaskDraftResultDto {
  draft: TaskDraftDto;
  history: TaskDraftHistoryDto;
}

/** 兜底草稿相对路径（仅在测试桩未返回 `relPath` 时回退，正式后端一律以 `TaskDraftDto.relPath` 为准） */
export function fallbackDraftRelPath(
  step: Pick<ProjectStepDto, "name" | "workspaceName">,
): string {
  const raw = (step.workspaceName?.trim() || step.name.trim() || "draft")
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  return `.ccode/drafts/${raw || "draft"}.md`;
}

/** 进程内轻量通知：主对话播种或任意编辑器保存任务书后通知非编辑态的阅读区刷新 */
const draftListeners = new Set<(projectRoot: string, stepName: string) => void>();

export function notifyTaskDraftChanged(projectRoot: string, stepName: string): void {
  for (const listener of draftListeners) {
    listener(projectRoot, stepName);
  }
}

export function subscribeTaskDraftChanged(
  listener: (projectRoot: string, stepName: string) => void,
): () => void {
  draftListeners.add(listener);
  return () => {
    draftListeners.delete(listener);
  };
}

/** TASK.md 的提货单/技能元数据收集（best-effort，失败回落空）：预览、播种、开工确认弹层与实际开工同源 */
export async function gatherTaskMdExtras(
  projectPath: string,
  step: ProjectStepDto,
  allSteps?: readonly ProjectStepDto[],
  opts?: TaskDraftOpsOptions,
): Promise<{
  artifacts: ArtifactEntryDto[];
  skillMeta: Record<string, string> | undefined;
  providesByName: Record<string, string[]> | undefined;
  decisions: { q: string; answer: string }[];
  upstreamDecisions: UpstreamStepDecisions[];
  upstream: UpstreamAcceptance[];
  ledger: string[];
  /** 研究档案（跨项目，设置里关掉时为空） */
  profile: string;
  /** 同项目还开着的其他工作数 */
  peers: number;
}> {
  const invokeFn: TaskDraftInvoke = opts?.invoke ?? tauriInvoke;

  // 提货单：项目根已有上一步产物清单时带进 TASK.md（读取失败不阻断）
  let artifacts: ArtifactEntryDto[] = [];
  try {
    const raw = await invokeFn<ArtifactEntryDto[]>("read_artifacts_manifest", {
      repoPath: projectPath,
    });
    if (Array.isArray(raw)) artifacts = raw;
  } catch {
    /* 清单缺失或后端未就绪时跳过提货单段 */
  }

  // 步骤挂载技能（RX3b）：skills 非空时读库元数据渲染「本步骤推荐技能」段，
  // best-effort——库读取失败只列技能名，不阻断开步
  let skillMeta: Record<string, string> | undefined;
  let providesByName: Record<string, string[]> | undefined;
  if (step.skills.length > 0) {
    try {
      const lib = await invokeFn<SkillDto[]>("list_skills");
      if (Array.isArray(lib)) {
        skillMeta = Object.fromEntries(lib.map((skill) => [skill.name, skill.description]));
        providesByName = Object.fromEntries(
          lib.map((skill) => [skill.name, skill.provides ?? []]),
        );
      }
    } catch {
      /* 技能库不可读时只列技能名 */
    }
  }

  // 已定方向：答案存在任务书草稿里，拼装时读出来渲染成一段（读失败只是不带这段，不阻断开步）
  let decisions: { q: string; answer: string }[] = [];
  try {
    const d = await invokeFn<{ relPath: string; text: string | null }>("read_task_draft", {
      projectRoot: projectPath,
      stepName: step.name,
    });
    decisions = orderedAnswers(step.decisions ?? [], parseDecisions(d?.text ?? ""));
  } catch {
    /* 草稿不可读时跳过「已定方向」段 */
  }

  const upstreamDecisions: UpstreamStepDecisions[] = [];
  if (allSteps && allSteps.length > 0) {
    const idx = allSteps.findIndex((s) => s.name === step.name);
    const prior = idx > 0 ? allSteps.slice(0, idx) : [];
    for (const prev of prior) {
      try {
        const d = await invokeFn<{ relPath: string; text: string | null }>("read_task_draft", {
          projectRoot: projectPath,
          stepName: prev.name,
        });
        const items = orderedAnswers(prev.decisions ?? [], parseDecisions(d?.text ?? ""));
        if (items.length > 0) {
          upstreamDecisions.push({ stepName: prev.name, items });
        }
      } catch {
        /* 单步草稿读取失败跳过 */
      }
    }
  }

  const rawUpstream = await invokeFn<UpstreamAcceptance[]>("research_upstream_acceptances", {
    projectRoot: projectPath,
    stepName: step.name,
  });
  const baseUpstream = Array.isArray(rawUpstream) ? rawUpstream : [];
  const existingNames = new Set(baseUpstream.map((u) => u.stepName));
  const mergedUpstream: UpstreamAcceptance[] = [...baseUpstream];
  for (const extra of opts?.extraUpstream ?? []) {
    if (!existingNames.has(extra.stepName)) {
      existingNames.add(extra.stepName);
      mergedUpstream.push(extra);
    }
  }
  const upstream = mergedUpstream;

  // 项目知识：后端 project_memory_for_ai 算的那一份（已定 / 不做优先、按字数上限），与开对话、项目助手同一份（读失败只是不带这段）
  let ledger: string[] = [];
  try {
    const mem = await invokeFn<KnowledgeForAiDto | null>("project_memory_for_ai", {
      path: projectPath,
    });
    if (Array.isArray(mem?.lines)) ledger = mem.lines;
  } catch {
    /* 项目知识不可读时跳过 */
  }

  // 同项目还开着的其他工作（2026-11-03 看一眼）：有才在任务书里带「同项目的其他工作」一节，顺序推进的步骤不占篇幅
  let peers = 0;
  try {
    const runs = await invokeFn<RunDto[] | null>("run_list", { projectRoot: projectPath });
    if (Array.isArray(runs)) peers = openPeerCount(runs);
  } catch {
    /* 读不到运行记录时不带这一节 */
  }

  // 研究档案：和开对话附带的长期知识同一份（设置「研究档案」关掉时后端给空串）
  let profile = "";
  try {
    const p = await invokeFn<string | null>("research_profile_context");
    if (typeof p === "string") profile = p;
  } catch {
    /* 读不到就不带 */
  }

  return {
    artifacts,
    skillMeta,
    providesByName,
    decisions,
    upstreamDecisions,
    upstream,
    ledger,
    peers,
    profile,
  };
}

/** 只读预览与播种共用的模板拼装（gatherTaskMdExtras + renderTaskMd + appendUpstreamAcceptance） */
export async function buildTaskMdPreview(
  projectPath: string,
  step: ProjectStepDto,
  cfg: ProjectConfigDto,
  opts?: TaskDraftOpsOptions,
): Promise<string> {
  const isWin = opts?.isWindows ?? IS_WINDOWS;
  const {
    artifacts,
    skillMeta,
    providesByName,
    decisions,
    upstreamDecisions,
    upstream,
    ledger,
    peers,
    profile,
  } = await gatherTaskMdExtras(projectPath, step, cfg.steps, opts);
  const baseRendered = renderTaskMd(
    step,
    cfg,
    projectPath,
    artifacts,
    skillMeta,
    providesByName,
    decisions,
    isWin,
    ledger,
    peers,
    profile,
    upstreamDecisions,
  );
  const withPost = opts?.postAssemble ? opts.postAssemble(baseRendered) : baseRendered;
  return appendUpstreamAcceptance(withPost, upstream);
}

/**
 * 只读加载步骤任务书（等价于原 `TaskCardsSection.loadTaskMdForStep`）：
 * - 磁盘草稿已有可执行正文时读全文并同步待定全局设定段；
 * - 空稿或仅含桩小节时返回模板拼装稿，全程不调用任何写盘命令。
 */
export async function previewTaskDraft(
  projectPath: string,
  step: ProjectStepDto,
  cfg: ProjectConfigDto,
  opts?: TaskDraftOpsOptions,
): Promise<PreviewTaskDraftResult> {
  const invokeFn: TaskDraftInvoke = opts?.invoke ?? tauriInvoke;
  const cur = await invokeFn<TaskDraftDto | null>("read_task_draft", {
    projectRoot: projectPath,
    stepName: step.name,
  });
  const relPath = cur?.relPath || fallbackDraftRelPath(step);
  opts?.onResolvedRelPath?.(relPath);
  const raw = cur?.text?.trim() ?? "";
  const assembled = await buildTaskMdPreview(projectPath, step, cfg, opts);
  if (raw && !isTaskMdStub(raw)) {
    return {
      relPath,
      text: upsertPendingSettingsSection(
        resolveTaskMdSource(cur?.text ?? "", assembled),
        cfg.settings ?? [],
      ),
      revision: cur?.revision ?? null,
      hasBody: true,
    };
  }
  return {
    relPath,
    text: resolveTaskMdSource(raw, assembled),
    revision: cur?.revision ?? null,
    hasBody: false,
  };
}

/**
 * 开聊前按需播种任务书草稿（等价于原 `TaskCardsSection.seedDraftForChat`）：
 * - 仅在空稿或桩稿时写入模板拼装 + `ensureDiscussSections`，返回 `true`；
 * - 已有正文时不写盘、不覆盖，返回 `false`。
 */
export async function seedTaskDraftIfEmpty(
  projectPath: string,
  step: ProjectStepDto,
  cfg: ProjectConfigDto,
  opts?: TaskDraftOpsOptions,
): Promise<boolean> {
  const invokeFn: TaskDraftInvoke = opts?.invoke ?? tauriInvoke;
  const cur = await invokeFn<TaskDraftDto | null>("read_task_draft", {
    projectRoot: projectPath,
    stepName: step.name,
  });
  const initialRelPath = cur?.relPath || fallbackDraftRelPath(step);
  opts?.onResolvedRelPath?.(initialRelPath);
  const raw = cur?.text?.trim() ?? "";
  if (raw && !isTaskMdStub(raw)) {
    return false;
  }
  const assembled = await buildTaskMdPreview(projectPath, step, cfg, opts);
  const saved = await invokeFn<TaskDraftDto | null>("write_task_draft", {
    projectRoot: projectPath,
    stepName: step.name,
    content: ensureDiscussSections(resolveTaskMdSource(raw, assembled)),
    expectedRevision: cur?.revision ?? null,
    source: "seed",
  });
  if (saved?.relPath) {
    opts?.onResolvedRelPath?.(saved.relPath);
  }
  notifyTaskDraftChanged(projectPath, step.name);
  return true;
}

/**
 * 右栏「任务书」默认焦点步骤定位：
 * - 优先定位第一个尚未开工的步骤（空项目套完模板时即 S04 邀请卡所在的 `steps[0]`；已有步骤在跑或已保存时自动推进到下一个未开工步骤）；
 * - 全部步骤均已开工或完成时回落到 `steps[0]`。
 */
export function pickFocusTaskDraftStep(
  steps: readonly ProjectStepDto[],
  workspaces: readonly WorkspaceDto[],
  projectRoot: string,
  isWindows = false,
  settings: readonly string[] = [],
): ProjectStepDto | null {
  if (steps.length === 0) return null;
  const covered = coveredByStart(steps, settings);
  for (const [index, step] of steps.entries()) {
    if (covered.has(index)) continue;
    const ws = resolveSearchStepWorkspace(step, workspaces, projectRoot, isWindows);
    const adoption = deriveStepAdoptionDisplay({
      seedComplete: step.seedComplete,
      workspaceStatus: ws?.status ?? null,
      mergedAt: ws?.mergedAt ?? null,
    });
    if (adoption === "not_started") {
      return step;
    }
  }
  return steps[0] ?? null;
}

const CONCISE_PRIORITY_HEADINGS = new Set([
  "课题主题",
  "已定方向",
  "待拍板",
  "待确认的全局设定",
  "本步补充要求",
  "上游已定方向",
  "本步骤输入",
  "预期产物",
  "验收条件",
]);

/**
 * 提取右栏「任务书」默认展示的简洁阅读版 Markdown（可一键展开全文）：
 * - 优先摘出研究核心决定与边界小节（课题、已定/待定事项、补充要求、输入与预期产物、验收条件）；
 * - 若用户手写任务书未采用标准二级标题，则取前 12 行非空摘要并告知是否还有余文。
 */
export function summarizeTaskDraftForRead(markdown: string): {
  summaryMarkdown: string;
  truncated: boolean;
} {
  const normalized = markdown.replace(/\r\n?/g, "\n").trim();
  if (!normalized) {
    return { summaryMarkdown: "", truncated: false };
  }
  const lines = normalized.split("\n");
  const sections: { heading: string | null; rawLines: string[] }[] = [];
  let current: { heading: string | null; rawLines: string[] } = { heading: null, rawLines: [] };
  for (const line of lines) {
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    if (h2) {
      if (current.heading !== null || current.rawLines.length > 0) {
        sections.push(current);
      }
      current = { heading: h2[1]!.trim(), rawLines: [line] };
    } else {
      current.rawLines.push(line);
    }
  }
  sections.push(current);

  const picked: string[] = [];
  let skippedSections = 0;

  // 保留一级标题（去「项目根：…」脚手架行）
  const lead = sections[0];
  if (lead && lead.heading === null) {
    const h1 = lead.rawLines.find((l) => /^#\s+\S/.test(l.trim()));
    if (h1) picked.push(h1.trim());
    const nonTitleLead = lead.rawLines.filter(
      (l) => l.trim() && !/^#\s+/.test(l.trim()) && !/^项目根[:：]/.test(l.trim()),
    );
    if (sections.length === 1) {
      const limit = 12;
      const bodySlice = nonTitleLead.slice(0, limit);
      if (bodySlice.length > 0) picked.push("", ...bodySlice);
      return {
        summaryMarkdown: picked.join("\n").trim(),
        truncated: nonTitleLead.length > limit,
      };
    }
    if (nonTitleLead.length > 0) skippedSections += 1;
  }

  for (const sec of sections) {
    if (!sec.heading) continue;
    if (!CONCISE_PRIORITY_HEADINGS.has(sec.heading)) {
      skippedSections += 1;
      continue;
    }
    const bodyLines = sec.rawLines
      .slice(1)
      .filter((l) => !/^<!--/.test(l.trim()))
      .map((l) => l.trimEnd());
    const nonEmpty = bodyLines.filter((l) => l.trim().length > 0);
    if (nonEmpty.length === 0) {
      // 空的「已定方向 / 待拍板」占位小节不挤占简洁阅读版空间
      skippedSections += 1;
      continue;
    }
    const maxPerSection = 6;
    const clipped = nonEmpty.slice(0, maxPerSection);
    if (nonEmpty.length > maxPerSection) {
      skippedSections += 1;
      clipped.push(`- …（另有 ${nonEmpty.length - maxPerSection} 行，展开全文查看）`);
    }
    picked.push("", `## ${sec.heading}`, ...clipped);
  }

  if (picked.filter((l) => !/^#\s+/.test(l) && l.trim()).length === 0) {
    const fallback = lines.filter((l) => l.trim() && !/^项目根[:：]/.test(l.trim())).slice(0, 12);
    return {
      summaryMarkdown: fallback.join("\n").trim(),
      truncated: lines.filter((l) => l.trim()).length > fallback.length,
    };
  }

  return {
    summaryMarkdown: picked.join("\n").trim(),
    truncated: skippedSections > 0,
  };
}

/** 任务书历史记录来源的中文展示标签 */
export function formatTaskHistorySourceLabel(source: string): string {
  switch (source) {
    case "seed":
      return "初始化草稿";
    case "manual":
      return "手动保存";
    case "override":
      return "冲突覆盖";
    case "adopt":
      return "采用提议";
    case "withdraw":
      return "撤回提议";
    case "undo":
      return "撤销";
    case "external":
      return "对话直接写入";
    case "review":
      return "会审写回";
    default:
      return source;
  }
}

/** 定位步骤当前未合入的活跃工作区（存在且根下有 `TASK.md` 时，右栏区分「执行中的版本」与「下轮草稿」） */
export function findActiveExecutingWorkspace(
  step: Pick<ProjectStepDto, "name" | "workspaceName">,
  workspaces: readonly WorkspaceDto[],
  projectRoot: string,
  isWindows = false,
): WorkspaceDto | null {
  const targetWsName = (step.workspaceName?.trim() || step.name.trim());
  if (!targetWsName) return null;
  return (
    workspaces.find(
      (w) =>
        samePath(w.repoPath, projectRoot, isWindows) &&
        w.name === targetWsName &&
        w.status === "active" &&
        !w.mergedAt,
    ) ?? null
  );
}

/** 计算最近一次快照与上一份快照之间的行级差异（只高亮最近一次变化） */
export function computeRecentSnapshotChanges(
  previousText: string | null | undefined,
  currentText: string,
): {
  addedLines: string[];
  removedLines: string[];
} {
  if (previousText == null) {
    return { addedLines: [], removedLines: [] };
  }
  const normPrev = previousText.replace(/\r\n?/g, "\n");
  const normCurr = currentText.replace(/\r\n?/g, "\n");
  if (normPrev === normCurr) {
    return { addedLines: [], removedLines: [] };
  }
  const diff = lineDiff(normPrev, normCurr, { context: 0 });
  const addedLines: string[] = [];
  const removedLines: string[] = [];
  for (const item of diff) {
    if (item.op === "+" && item.text.trim().length > 0) {
      addedLines.push(item.text);
    } else if (item.op === "-" && item.text.trim().length > 0) {
      removedLines.push(item.text);
    }
  }
  return { addedLines, removedLines };
}
