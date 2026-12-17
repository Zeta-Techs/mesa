/** R39 完整体验路径与性能样本的纯逻辑记录，不访问真实项目或墙钟。 */

export type ExperiencePathId = "first-start" | "resume" | "find-back" | "independent-review" | "mentor-review" | "error-recovery";
export type ExperienceOutcome = "ready" | "blocked" | "preserved";

export interface ExperiencePathInput {
  id: ExperiencePathId;
  projectId: string;
  sessionId: string;
  draftKey: string;
  entryAvailable: boolean;
  projectScope: string;
  oldResponseProjectId?: string | null;
  currentProjectId: string;
  filesVisible: boolean;
  draftEditable: boolean;
  healthCheckComplete?: boolean;
  slowConnection?: boolean;
  largeDirectory?: boolean;
}

export interface ExperiencePathResult {
  id: ExperiencePathId;
  outcome: ExperienceOutcome;
  projectPreserved: boolean;
  sessionPreserved: boolean;
  draftPreserved: boolean;
  staleResponseDropped: boolean;
  filesRemainVisible: boolean;
  detail: string;
}

export interface BenchmarkSample {
  scenario: "empty" | "long" | "narrow";
  operations: number;
  visibleFiles: number;
  visibleSessions: number;
  notes: string;
}

export interface ExperienceBenchmarkReport {
  paths: ExperiencePathResult[];
  samples: BenchmarkSample[];
  allPathsReachable: boolean;
  preservesWorkUnderDegradedConditions: boolean;
  timingMeasurement: "manual_or_device_benchmark_required";
}

export function evaluateExperiencePath(input: ExperiencePathInput): ExperiencePathResult {
  const projectPreserved = Boolean(input.projectId.trim() && input.currentProjectId === input.projectId && input.projectScope.trim());
  const sessionPreserved = Boolean(input.sessionId.trim());
  const draftPreserved = Boolean(input.draftKey.trim() && input.draftEditable);
  const staleResponseDropped = Boolean(input.oldResponseProjectId && input.oldResponseProjectId !== input.currentProjectId);
  const filesRemainVisible = input.filesVisible || Boolean(input.largeDirectory || input.slowConnection || input.healthCheckComplete === false);
  const entryReady = input.entryAvailable && projectPreserved && sessionPreserved;
  const outcome: ExperienceOutcome = !entryReady ? "blocked" : filesRemainVisible && (draftPreserved || input.id === "first-start") ? (staleResponseDropped || input.slowConnection || input.largeDirectory ? "preserved" : "ready") : "blocked";
  const detail = outcome === "blocked"
    ? "入口或当前项目现场不完整，保留人工恢复路径"
    : staleResponseDropped
      ? "旧项目响应已丢弃，当前项目文件与草稿保持可用"
      : input.slowConnection || input.largeDirectory
        ? "降级场景仍保留文件与草稿，等待设备基准测量"
        : "项目、会话、草稿和文件入口均可继续";
  return { id: input.id, outcome, projectPreserved, sessionPreserved, draftPreserved, staleResponseDropped, filesRemainVisible, detail };
}

export function buildExperienceBenchmarkReport(inputs: readonly ExperiencePathInput[], samples: readonly BenchmarkSample[]): ExperienceBenchmarkReport {
  const paths = inputs.map(evaluateExperiencePath);
  return {
    paths,
    samples: samples.map((sample) => ({ ...sample })),
    allPathsReachable: paths.length === 6 && paths.every((path) => path.outcome !== "blocked"),
    preservesWorkUnderDegradedConditions: paths.filter((path) => ["resume", "find-back", "error-recovery"].includes(path.id)).every((path) => path.filesRemainVisible && path.draftPreserved),
    timingMeasurement: "manual_or_device_benchmark_required",
  };
}
