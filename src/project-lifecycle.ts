/**
 * 项目创建、仅打开（零写盘）、登记为项目与重新定位纯逻辑（R06 / V06A / V06B，对应 docs/design-mesa-next.md §03）：
 * - 严格拆清「新建项目」「仅打开（零写盘）」「登记为项目」「重新定位」四种动作；
 * - 预览最终规范目录、已识别的目录元数据（Mesa 配置 / Git / 子工作区 / 文献与数据资源 / 只读状态）与所选模板将按需创建的内容；
 * - 识别路径别名（复用既有项目身份与主对话，绝不重复登记）及复制的旧项目身份冲突（提示作为独立新副本登记或仅打开）。
 */
import { pathKey } from "./path-utils.ts";
import type { TeamChoice } from "./project-kind.ts";
import type { ProjectDto } from "./types.ts";

export interface ProjectDirInspectionDto {
  inputPath: string;
  canonicalPath: string;
  exists: boolean;
  isDir: boolean;
  accessible: boolean;
  writable: boolean;
  isEmpty: boolean;
  accessError: string | null;
  hasMesaConfig: boolean;
  tomlProjectId: string | null;
  detectedWorkMode: string | null;
  stepCount: number;
  isGitRepo: boolean;
  childWorkspaceCount: number;
  discoveredResourceCount: number;
  matchedRegistered: ProjectDto | null;
  copiedFromProject: ProjectDto | null;
}

export interface ProjectLifecyclePreview {
  targetPath: string;
  metadataBadges: string[];
  templateImpact: string;
  researchConversionNotice: string | null;
  registrationBlockedReason: string | null;
  canOpenReadOnly: boolean;
}

export function normalizeProjectDirInspection(raw: unknown): ProjectDirInspectionDto | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.exists !== "boolean" || typeof r.canonicalPath !== "string") return null;
  return {
    inputPath: typeof r.inputPath === "string" ? r.inputPath : r.canonicalPath,
    canonicalPath: r.canonicalPath,
    exists: r.exists,
    isDir: Boolean(r.isDir),
    accessible: Boolean(r.accessible),
    writable: Boolean(r.writable),
    isEmpty: Boolean(r.isEmpty),
    accessError: typeof r.accessError === "string" ? r.accessError : null,
    hasMesaConfig: Boolean(r.hasMesaConfig),
    tomlProjectId: typeof r.tomlProjectId === "string" ? r.tomlProjectId : null,
    detectedWorkMode: typeof r.detectedWorkMode === "string" ? r.detectedWorkMode : null,
    stepCount: typeof r.stepCount === "number" ? r.stepCount : 0,
    isGitRepo: Boolean(r.isGitRepo),
    childWorkspaceCount: typeof r.childWorkspaceCount === "number" ? r.childWorkspaceCount : 0,
    discoveredResourceCount:
      typeof r.discoveredResourceCount === "number" ? r.discoveredResourceCount : 0,
    matchedRegistered:
      r.matchedRegistered && typeof r.matchedRegistered === "object"
        ? (r.matchedRegistered as ProjectDto)
        : null,
    copiedFromProject:
      r.copiedFromProject && typeof r.copiedFromProject === "object"
        ? (r.copiedFromProject as ProjectDto)
        : null,
  };
}

export function joinPreviewTargetPath(
  parent: string,
  name: string,
  isWindows: boolean,
): string {
  const cleanParent = parent.trim().replace(/[\\/]+$/, "");
  const cleanName = name.trim();
  if (!cleanParent) return cleanName;
  const sep = isWindows ? "\\" : "/";
  return cleanName ? `${cleanParent}${sep}${cleanName}` : `${cleanParent}${sep}`;
}

export function buildProjectLifecyclePreview(input: {
  creating: boolean;
  parent: string;
  name: string;
  pickedPath: string | null;
  createdPath: string | null;
  mode: TeamChoice;
  modeLocked: boolean;
  teamSummary: { name: string; stepNames: readonly string[]; source?: string } | null;
  inspection: ProjectDirInspectionDto | null;
  isWindows: boolean;
}): ProjectLifecyclePreview {
  const targetPath = input.creating
    ? input.createdPath ?? joinPreviewTargetPath(input.parent, input.name, input.isWindows)
    : input.inspection?.canonicalPath || input.pickedPath || "";

  const badges: string[] = [];
  const ins = input.inspection;
  if (ins && !input.creating) {
    if (ins.matchedRegistered) {
      badges.push(`已是项目「${ins.matchedRegistered.name}」`);
    } else if (ins.hasMesaConfig) {
      badges.push(ins.stepCount > 0 ? `已有 Mesa 配置（${ins.stepCount} 步）` : "已有 Mesa 配置");
    }
    if (ins.isGitRepo) badges.push("Git 仓库");
    if (ins.childWorkspaceCount > 0) badges.push(`含 ${ins.childWorkspaceCount} 个活跃工作副本`);
    if (ins.discoveredResourceCount > 0) {
      badges.push(`识别到 ${ins.discoveredResourceCount} 项文献或数据`);
    }
    if (ins.exists && ins.accessible && !ins.writable) {
      badges.push("只读目录");
    }
  }

  let templateImpact: string;
  const hasResearchSteps =
    !input.modeLocked &&
    input.teamSummary &&
    input.teamSummary.stepNames.length > 0 &&
    (input.mode === "research" || input.teamSummary.source === "role");

  if (ins?.matchedRegistered) {
    templateImpact = `这个文件夹已经是项目「${ins.matchedRegistered.name}」，确认后直接回到它的主对话，不会重复添加，也不改设置。`;
  } else if (hasResearchSteps && input.teamSummary) {
    // 步骤链选模板那一栏已经写了，这里只说会发生什么
    const name = input.teamSummary.name;
    templateImpact = input.creating
      ? `会新建一个文件夹，并套好「${name}」。`
      : `会给这个文件夹套上「${name}」，里面已有的文件不动。`;
  } else if (input.creating) {
    templateImpact =
      "会新建一个空文件夹，建好直接进入主对话。";
  } else {
    templateImpact =
      "会在文件夹里新增一份项目设置，已有的文件不动；只想先看看，可以点「仅打开」。";
  }

  const researchConversionNotice =
    !input.creating &&
    !input.modeLocked &&
    input.mode === "research" &&
    (!ins?.hasMesaConfig || (ins.detectedWorkMode && ins.detectedWorkMode !== "research"))
      ? "会把这个文件夹添加为科研项目：只新增一份项目设置，不移动、不改动你的文件。"
      : null;

  let registrationBlockedReason: string | null = null;
  if (!input.creating && ins) {
    if (!ins.exists || !ins.isDir || !ins.accessible) {
      registrationBlockedReason = ins.accessError || "目标文件夹不可访问或磁盘已离线";
    } else if (!ins.writable && !ins.matchedRegistered) {
      registrationBlockedReason =
        "这个文件夹是只读的或没有写入权限，没法保存项目设置；可以点「仅打开」只浏览和对话";
    }
  } else if (input.creating && !input.createdPath && ins && ins.exists) {
    registrationBlockedReason = ins.matchedRegistered
      ? `同名文件夹已经是项目「${ins.matchedRegistered.name}」，请换一个项目名或直接打开已有文件夹`
      : "该位置已存在同名文件夹，请换一个项目名，或点左下角「添加已有文件夹…」打开它";
  }

  const canOpenReadOnly = Boolean(
    !input.creating && ins && ins.exists && ins.isDir && ins.accessible,
  );

  return {
    targetPath,
    metadataBadges: badges,
    templateImpact,
    researchConversionNotice,
    registrationBlockedReason,
    canOpenReadOnly,
  };
}

export function buildReadOnlyFolderOpenRequest(input: {
  dirPath: string;
  folderName: string;
  agentId: string;
  profileId?: string;
  model?: string;
  effort?: string | null;
  isWindows: boolean;
}) {
  const cleanPath = input.dirPath.trim();
  return {
    cwd: cleanPath,
    extraEnv: {} as Record<string, string>,
    title: input.folderName.trim() || cleanPath,
    agentId: input.agentId,
    ...(input.profileId ? { profileId: input.profileId } : {}),
    ...(input.model ? { model: input.model } : {}),
    effort: input.effort ?? null,
    autoStart: false,
    clean: true,
    reuseKey: `folder-open:${pathKey(cleanPath, input.isWindows)}`,
  };
}
